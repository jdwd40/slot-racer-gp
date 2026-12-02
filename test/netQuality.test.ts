// Online connection quality (#199): the RTT / jitter estimator over ping ids the server echoes, recent snapshot starvation,
// the indicator's level and the bug-report summary line.
import { describe, it, expect } from 'vitest';
import { PingMeter, StarveMeter, netLevel, netSummary, PING_LOST_MS, RTT_FAIR_MS, RTT_POOR_MS } from '../src/net/quality';
import { FEEDBACK_LIMITS } from '../server/feedback';

/** Feed `rtts` as one ping every 2 s, each answered after its RTT. */
function feed(p: PingMeter, rtts: number[], id0 = 1, t0 = 0): void {
  rtts.forEach((r, i) => { const at = t0 + i * 2000; p.sent(id0 + i, at); p.pong(id0 + i, at + r); });
}

describe('PingMeter', () => {
  it('times each pong against the send time of the ping with the same id', () => {
    const p = new PingMeter();
    p.sent(1, 1000); p.sent(2, 3000);
    expect(p.pong(2, 3040)).toBe(40);
    expect(p.pong(1, 3100)).toBe(2100);
    expect(p.last).toBe(2100);
    expect(p.samples).toBe(2);
  });

  it('a steady link has the smoothed RTT of its samples and no jitter', () => {
    const p = new PingMeter();
    feed(p, Array(10).fill(50));
    expect(p.srtt).toBe(50);
    expect(p.jitter).toBe(0);
    expect(p.range()).toEqual({ min: 50, max: 50 });
  });

  it('smooths RTT (gain 1/4) and jitter as the mean change between consecutive samples', () => {
    const p = new PingMeter();
    feed(p, [100, 60]);
    expect(p.srtt).toBe(90);            // 100 + (60 - 100) / 4
    expect(p.jitter).toBe(10);          // 0 + (|60 - 100| - 0) / 4
    // alternating 40 / 120: the RTT settles near the middle, the jitter towards the 80 ms swing
    const q = new PingMeter();
    feed(q, Array.from({ length: 40 }, (_, i) => (i % 2 ? 120 : 40)));
    expect(q.srtt!).toBeGreaterThan(60);
    expect(q.srtt!).toBeLessThan(100);
    expect(q.jitter).toBeGreaterThan(75);
    expect(q.range()).toEqual({ min: 40, max: 120 });
  });

  it('ignores unknown, repeated and malformed pong ids', () => {
    const p = new PingMeter();
    p.sent(5, 0);
    expect(p.pong(4, 10)).toBeNull();
    expect(p.pong('5', 10)).toBeNull();
    expect(p.pong(undefined, 10)).toBeNull();
    expect(p.pong(5, 30)).toBe(30);
    expect(p.pong(5, 40)).toBeNull();
    expect(p.samples).toBe(1);
  });

  it('counts a ping unanswered past the lost limit as lost, and keeps at most a few in flight', () => {
    const p = new PingMeter();
    p.sent(1, 0);
    p.sent(2, PING_LOST_MS + 1);
    expect(p.lost).toBe(1);
    expect(p.pong(1, PING_LOST_MS + 2)).toBeNull();
    const q = new PingMeter();
    for (let i = 1; i <= 20; i++) q.sent(i, i);
    expect(q.lost).toBe(12);
    expect(q.pong(20, 30)).toBe(10);
  });

  it('a pong slower than the lost limit or before its ping (clock step) is not a sample', () => {
    const p = new PingMeter();
    p.sent(1, 1000);
    expect(p.pong(1, 500)).toBeNull();
    p.sent(2, 1000);
    expect(p.pong(2, 1000 + PING_LOST_MS + 1)).toBeNull();
    expect(p.samples).toBe(0);
    expect(p.srtt).toBeNull();
  });

  it('forget() drops pings in flight (a suspended page) without counting them lost', () => {
    const p = new PingMeter();
    p.sent(1, 0);
    p.forget();
    expect(p.pong(1, 60000)).toBeNull();
    expect(p.lost).toBe(0);
    expect(p.samples).toBe(0);
  });
});

describe('StarveMeter', () => {
  it('measures the share of frames since the last look that found the buffer dry, smoothed', () => {
    const s = new StarveMeter();
    s.reset({ frames: 1000, starved: 900 });   // an earlier race's counts are not this race's
    expect(s.update({ frames: 1030, starved: 900 })).toBe(0);
    expect(s.update({ frames: 1060, starved: 930 })).toBe(0.5);
    expect(s.update({ frames: 1090, starved: 960 })).toBe(0.75);
    // no frames drawn (a hidden tab): unchanged
    expect(s.update({ frames: 1090, starved: 960 })).toBe(0.75);
  });
});

describe('netLevel', () => {
  it('none before any sample; good / fair / poor at the RTT thresholds', () => {
    expect(netLevel(null, 0)).toBe('none');
    expect(netLevel(RTT_FAIR_MS - 1, 0)).toBe('good');
    expect(netLevel(RTT_FAIR_MS, 0)).toBe('fair');
    expect(netLevel(RTT_POOR_MS - 1, 0)).toBe('fair');
    expect(netLevel(RTT_POOR_MS, 0)).toBe('poor');
  });
  it('jitter counts double, and starved frames raise the level whatever the RTT', () => {
    expect(netLevel(30, 39)).toBe('good');
    expect(netLevel(30, 40)).toBe('fair');
    expect(netLevel(30, 80)).toBe('poor');
    expect(netLevel(30, 0, 0.04)).toBe('good');
    expect(netLevel(30, 0, 0.05)).toBe('fair');
    expect(netLevel(30, 0, 0.2)).toBe('poor');
    expect(netLevel(200, 0, 0)).toBe('poor');
  });
});

describe('netSummary (the feedback report context)', () => {
  it('names RTT with its range, jitter, lost pings, starved frames, the longest gap and reconnects', () => {
    const p = new PingMeter();
    feed(p, [40, 48, 44]);
    const s = netSummary(p, { frames: 2400, starved: 12, maxGapMs: 181.4 }, 1);
    expect(s).toBe(`rtt ${Math.round(p.srtt!)}ms (40-48, n3), jitter ${Math.round(p.jitter)}ms, lost 0, starved 12/2400 (0.5%), maxgap 181ms, reconnects 1`);
    // #200: with the buffer's interpolation delay
    expect(netSummary(p, { frames: 2400, starved: 12, maxGapMs: 181.4, delayMs: 117.6 }, 1)).toContain('maxgap 181ms, delay 118ms, reconnects 1');
  });
  it('says so before any sample or race, and fits the server\'s context value limit with the online state in front', () => {
    expect(netSummary(new PingMeter(), { frames: 0, starved: 0, maxGapMs: 0 })).toBe('rtt -ms, jitter -ms, lost 0, reconnects 0');
    const p = new PingMeter();
    feed(p, [9999, 1, 9999]);
    for (let i = 0; i < 99; i++) p.sent(1000 + i, 1e9 + i * PING_LOST_MS * 2);
    const line = `available; ${netSummary(p, { frames: 999999999, starved: 999999999, maxGapMs: 99999999, delayMs: 250 }, 99999)}`;
    expect(line.length).toBeLessThanOrEqual(FEEDBACK_LIMITS.contextValueMax);
  });
});
