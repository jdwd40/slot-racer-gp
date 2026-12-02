// Online connection quality (#199): round-trip time and jitter from the protocol's existing ping/pong, and snapshot-buffer
// starvation from the mirror's SnapBuffer counters. Client-only: a pong already echoes its ping's `id`, so the send time of
// each ping is kept here, keyed by that id, and no server or protocol change is needed (any server since protocol 1 answers).
// The RTT includes the page's own event-loop delay before the pong is read (a busy main thread on a slow phone), which is
// the lag the player actually feels; it never includes a suspended page (outstanding pings are forgotten on a wake).
import { t } from '../i18n';
import type { BufferStats } from './mirror';

/** Indicator thresholds (ms): smoothed RTT under FAIR is good, under POOR fair, else poor. Jitter counts double. */
export const RTT_FAIR_MS = 80;
export const RTT_POOR_MS = 160;
/** Share of recently drawn frames that found the snapshot buffer empty: at or above these, at least fair / poor. */
export const STARVE_FAIR = 0.05;
export const STARVE_POOR = 0.2;
/** A ping unanswered this long is counted lost and forgotten (the watchdog deals with a dead socket). */
export const PING_LOST_MS = 10000;
/** Smoothing gain of the RTT and jitter averages (one sample every few seconds, so faster than TCP's 1/8 and 1/16). */
const GAIN = 0.25;
/** Outstanding pings kept at most (bounded memory whatever the server does) and RTT samples kept for min/max. */
const MAX_OUT = 8;
const WINDOW = 30;

export type NetLevel = 'good' | 'fair' | 'poor' | 'none';

/** RTT and jitter from ping send times and the pongs that echo their ids. */
export class PingMeter {
  private out = new Map<number, number>();
  private recent: number[] = [];
  /** newest RTT, smoothed RTT and smoothed jitter (mean absolute change between consecutive RTTs), ms; null before a sample */
  last: number | null = null;
  srtt: number | null = null;
  jitter = 0;
  samples = 0;
  lost = 0;

  /** A ping with this id went out at local time `at` (ms). */
  sent(id: number, at: number): void {
    for (const [k, t0] of this.out) if (at - t0 > PING_LOST_MS || this.out.size >= MAX_OUT) { this.out.delete(k); this.lost++; }
    this.out.set(id, at);
  }

  /** A pong for `id` arrived at local time `at`: the RTT sample, or null for an id not waited on (late, unknown or repeated). */
  pong(id: unknown, at: number): number | null {
    if (typeof id !== 'number') return null;
    const t0 = this.out.get(id);
    if (t0 === undefined) return null;
    this.out.delete(id);
    const rtt = at - t0;
    // a clock step backwards, or an answer slower than the lost limit: not a round trip worth averaging
    if (!(rtt >= 0) || rtt > PING_LOST_MS) { this.lost++; return null; }
    if (this.last !== null) this.jitter += (Math.abs(rtt - this.last) - this.jitter) * GAIN;
    this.srtt = this.srtt === null ? rtt : this.srtt + (rtt - this.srtt) * GAIN;
    this.last = rtt;
    this.samples++;
    this.recent.push(rtt);
    if (this.recent.length > WINDOW) this.recent.shift();
    return rtt;
  }

  /** Forget pings in flight without counting them lost (this page was suspended, or the socket was replaced). */
  forget(): void { this.out.clear(); }

  /** Lowest and highest of the recent samples (null before any). */
  range(): { min: number; max: number } | null {
    return this.recent.length ? { min: Math.min(...this.recent), max: Math.max(...this.recent) } : null;
  }
}

/** Recent starvation from the cumulative SnapBuffer counters: the share of frames drawn since the previous look. */
export class StarveMeter {
  private frames = 0;
  private starved = 0;
  /** smoothed share of recent frames that found the buffer dry (0..1) */
  recent = 0;
  update(s: Pick<BufferStats, 'frames' | 'starved'>): number {
    const df = s.frames - this.frames, ds = s.starved - this.starved;
    this.frames = s.frames; this.starved = s.starved;
    if (df > 0 && ds >= 0) this.recent += (ds / df - this.recent) * 0.5;
    return this.recent;
  }
  /** a new race: the next look starts a fresh window */
  reset(s: Pick<BufferStats, 'frames' | 'starved'>): void { this.frames = s.frames; this.starved = s.starved; this.recent = 0; }
}

const rank: Record<NetLevel, number> = { none: -1, good: 0, fair: 1, poor: 2 };
const byMs = (ms: number): NetLevel => (ms < RTT_FAIR_MS ? 'good' : ms < RTT_POOR_MS ? 'fair' : 'poor');

/** The indicator's colour: the worst of the smoothed RTT, twice the jitter and recent starvation; `none` before any sample. */
export function netLevel(srtt: number | null, jitter: number, starved = 0): NetLevel {
  if (srtt === null) return 'none';
  const levels: NetLevel[] = [byMs(srtt), byMs(2 * jitter), starved >= STARVE_POOR ? 'poor' : starved >= STARVE_FAIR ? 'fair' : 'good'];
  return levels.reduce((a, b) => (rank[b] > rank[a] ? b : a));
}

const ms = (v: number | null): string => (v === null ? '-' : String(Math.round(v)));

/**
 * One line for a bug report's context (the feedback form's `online` field, max 300 characters on the server): RTT and its
 * range, jitter, lost pings, starved frames over all drawn frames, the longest snapshot gap, the interpolation delay (#200)
 * and the reconnects.
 */
export function netSummary(p: PingMeter, b: (Pick<BufferStats, 'frames' | 'starved' | 'maxGapMs'> & Partial<Pick<BufferStats, 'delayMs'>>) | null, reconnects = 0): string {
  const r = p.range();
  const parts = [`rtt ${ms(p.srtt)}ms${r ? ` (${Math.round(r.min)}-${Math.round(r.max)}, n${p.samples})` : ''}`, `jitter ${ms(p.srtt === null ? null : p.jitter)}ms`, `lost ${p.lost}`];
  if (b && b.frames > 0) parts.push(`starved ${b.starved}/${b.frames} (${(100 * b.starved / b.frames).toFixed(1)}%)`, `maxgap ${Math.round(b.maxGapMs)}ms`);
  // #200: the adaptive interpolation delay cars were being drawn at
  if (b && b.frames > 0 && b.delayMs !== undefined) parts.push(`delay ${Math.round(b.delayMs)}ms`);
  parts.push(`reconnects ${reconnects}`);
  return parts.join(', ');
}

/** What the indicator reads from the hub each look (null: no online session). */
export interface NetSource { pings: PingMeter; connected: boolean; racing: boolean; buf: BufferStats; }

/**
 * The visible indicator: the race HUD's `#h-net` (shown only in an online race) and any `[data-netq]` element (the online
 * lobby's). Looked at a few times a second, not every frame; the DOM is touched only when the text or level changes.
 */
export class NetIndicator {
  private nextAt = 0;
  private racing = false;
  readonly starve = new StarveMeter();
  level: NetLevel = 'none';

  update(now: number, src: NetSource | null): void {
    if (now < this.nextAt) return;
    this.nextAt = now + 500;
    if (src?.racing && !this.racing) this.starve.reset(src.buf);
    this.racing = !!src?.racing;
    const starved = src?.racing ? this.starve.update(src.buf) : 0;
    const p = src?.pings;
    this.level = src?.connected && p ? netLevel(p.srtt, p.jitter, starved) : 'none';
    const text = p && src?.connected && p.srtt !== null ? t('net.pingMs', { ms: Math.round(p.srtt) }) : t('net.pingNone');
    const tip = t('net.pingTip', { ms: ms(p?.srtt ?? null), j: ms(p && p.srtt !== null ? p.jitter : null), s: Math.round(starved * 100) });
    const hud = document.getElementById('h-net');
    if (hud && hud.hidden === this.racing) hud.hidden = !this.racing;
    // a lobby redrawn whole (innerHTML) has a fresh empty element: each is written only where it differs
    for (const e of document.querySelectorAll<HTMLElement>('#h-net, [data-netq]')) {
      if (e.dataset.level !== this.level) e.dataset.level = this.level;
      if (e.title !== tip) { e.title = tip; e.setAttribute('aria-label', tip); }
      const span = e.querySelector('span');
      if (span && span.textContent !== text) span.textContent = text;
    }
  }
}
