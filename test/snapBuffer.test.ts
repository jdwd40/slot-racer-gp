// #200: the online snapshot buffer's adaptive interpolation delay, the slewed drawn clock, the local car's lead and the
// motion (speed, pedal) drawn with the picture. Synthetic 20 Hz arrivals sampled on a 60 Hz frame grid, seeded.
import { describe, expect, it } from 'vitest';
import { DELAY_MAX_MS, DELAY_MIN_MS, DELAY_START_MS, LEAD_MIN_MS, SLEW_MAX, SnapBuffer, applyMotion } from '../src/net/mirror';
import type { RaceSnapshot } from '../src/race';
import { STEP } from '../src/timing';

const FRAME = 1000 / 60;
const TICK_MS = STEP * 1000;
/** a snapshot whose cars sit at x = tick / 10 (under the 2-unit snap distance per snapshot), speed = tick, pedal = tick / 1000 */
const snapAt = (tick: number, ids = ['me', 'other']): RaceSnapshot =>
  ({ cars: ids.map((id) => ({ id, x: tick / 10, y: 0, z: 0, h: 0, roll: 0, pitch: 0, v: tick, throttle: tick / 1000 })) }) as unknown as RaceSnapshot;

function rng(seed: number): () => number {
  return () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
}

/**
 * Feed the buffer server snapshots every 50 ms (the server timer up to 10 ms late) arriving `base` + jitter(ms) later, in
 * order, and sample it every frame from `from` to `to` (local ms). Returns what each frame drew.
 */
function drive(b: SnapBuffer, jitter: (t: number) => number, from: number, to: number, base = 40, lead: string | null = 'me', hidden: (now: number) => boolean = () => false) {
  const r = rng(7);
  const arrivals: { tick: number; at: number }[] = [];
  let last = 0;
  for (let wall = 50; wall < to + 1000; wall += 50) {
    const sent = wall + r() * 10;
    const at = Math.max(sent + base + jitter(sent), last);
    last = at;
    arrivals.push({ tick: Math.floor(sent / TICK_MS), at });
  }
  const frames: { now: number; rt: number; starved: boolean; me: number; other: number; delay: number }[] = [];
  let i = 0;
  for (let now = from; now < to; now += FRAME) {
    while (i < arrivals.length && arrivals[i].at <= now) { const a = arrivals[i++]; b.push(a.tick, a.at, snapAt(a.tick)); }
    if (hidden(now)) continue;   // a hidden tab draws no frames (messages still arrive)
    const s0 = b.stats.starved;
    const at = b.sample(now, lead);
    if (!at) continue;
    frames.push({ now, rt: b.renderTime(now), starved: b.stats.starved > s0, me: at.get('me')!.x, other: at.get('other')!.x, delay: b.stats.delayMs });
  }
  return frames;
}

const starvedShare = (fs: { starved: boolean }[]): number => fs.filter((f) => f.starved).length / fs.length;

describe('SnapBuffer adaptive delay (#200)', () => {
  it('a clean link settles at the floor, below the old fixed 100 ms, and never runs dry', () => {
    const b = new SnapBuffer();
    expect(b.stats.targetMs).toBe(0);
    const fs = drive(b, () => 0, 0, 20000);
    expect(b.stats.targetMs).toBe(DELAY_MIN_MS);
    expect(b.stats.delayMs).toBeCloseTo(DELAY_MIN_MS, 0);
    expect(starvedShare(fs)).toBe(0);
  });

  it('starts at the old delay until enough arrivals are measured', () => {
    const b = new SnapBuffer();
    drive(b, () => 0, 0, 600);
    expect(b.stats.targetMs).toBe(DELAY_START_MS);
  });

  it('a jittery link (exponential, 30 ms mean) raises the delay so frames almost never find the buffer dry', () => {
    const r = rng(99);
    const jit = (): number => -Math.log(1 - r()) * 30;
    const fixed = drive(new SnapBuffer(100), jit, 0, 60000).slice(600);
    const r2 = rng(99);
    const adaptive = new SnapBuffer();
    const fs = drive(adaptive, () => -Math.log(1 - r2()) * 30, 0, 60000).slice(600);
    expect(starvedShare(fixed)).toBeGreaterThan(0.05);
    expect(starvedShare(fs)).toBeLessThan(0.01);
    expect(adaptive.stats.targetMs).toBeGreaterThan(150);
    expect(adaptive.stats.targetMs).toBeLessThanOrEqual(DELAY_MAX_MS);
  });

  it('a hopeless link is capped at the maximum delay', () => {
    const r = rng(3);
    const b = new SnapBuffer();
    drive(b, () => r() * 400, 0, 15000);
    expect(b.stats.targetMs).toBe(DELAY_MAX_MS);
  });

  it('a fixed delay (tests, tools) is kept whatever the link', () => {
    const r = rng(5);
    const b = new SnapBuffer(100);
    drive(b, () => r() * 80, 0, 10000);
    expect(b.stats.targetMs).toBe(100);
  });

  it('moves to a new delay smoothly: the drawn clock never steps back and runs at most a few % fast or slow', () => {
    const r = rng(11);
    // clean for 10 s, then 0-120 ms of jitter for 15 s, then clean again: the delay goes up and comes back down
    const jit = (t: number): number => (t > 10000 && t < 25000 ? r() * 120 : 0);
    const b = new SnapBuffer();
    const fs = drive(b, jit, 0, 50000);
    const mid = fs.filter((f) => f.now > 20000 && f.now < 25000);
    expect(Math.max(...mid.map((f) => f.delay))).toBeGreaterThan(150);
    expect(b.stats.delayMs).toBeLessThan(DELAY_MIN_MS + 5);
    for (let k = 1; k < fs.length; k++) {
      if (fs[k].now < 2000) continue;   // the first second settles from the starting delay
      const adv = fs[k].rt - fs[k - 1].rt;
      expect(adv).toBeGreaterThanOrEqual(FRAME * (1 - SLEW_MAX) - 1e-6);
      expect(adv).toBeLessThanOrEqual(FRAME * (1 + SLEW_MAX) + 1e-6);
    }
  });

  it('after a stall it re-anchors without drawing anything earlier than already shown', () => {
    const b = new SnapBuffer();
    // a 1.5 s stall at 10 s: everything sent meanwhile arrives together after it
    const fs = drive(b, (t) => (t > 10000 && t < 11500 ? 11500 - t : 0), 0, 20000);
    expect(b.stats.reanchors).toBe(1);
    for (let k = 1; k < fs.length; k++) expect(fs[k].other).toBeGreaterThanOrEqual(fs[k - 1].other);
  });

  it('after a long frame gap (a tab resumed mid-slew) it jumps straight to the target: no overshoot, never under the floor, no dry frames', () => {
    const r = rng(13);
    // jitter raises the delay, then the link turns clean and the clock is slewing back down when the tab is hidden for 10 s
    const b = new SnapBuffer();
    const fs = drive(b, (t) => (t > 5000 && t < 15000 ? r() * 120 : 0), 0, 30000, 40, 'me', (now) => now > 15500 && now < 25500);
    const after = fs.filter((f) => f.now > 25500);
    expect(after.length).toBeGreaterThan(200);
    for (const f of after) {
      expect(f.delay).toBeGreaterThanOrEqual(DELAY_MIN_MS - 1);
      expect(f.delay).toBeLessThanOrEqual(DELAY_MAX_MS);
    }
    expect(after.filter((f) => f.starved)).toHaveLength(0);
    for (let k = 1; k < fs.length; k++) expect(fs[k].other).toBeGreaterThanOrEqual(fs[k - 1].other);
  });

  it('a lone main-thread stall (a 300 ms frame, messages read late) does not raise the delay for the next 10 s', () => {
    const b = new SnapBuffer();
    // the page is busy from 10.0 to 10.3 s: no frame is drawn and every snapshot that arrived meanwhile is read at 10.3 s
    const fs = drive(b, (sent) => (sent >= 9960 ? Math.max(0, 10300 - (sent + 40)) : 0), 0, 12000, 40, 'me', (now) => now > 10000 && now < 10300);
    expect(b.stats.targetMs).toBe(DELAY_MIN_MS);
    expect(fs.filter((f) => f.now > 10300 && f.starved).length).toBeLessThanOrEqual(1);
  });

  it('reports the delay within 0 and the cap, even while the drawn clock is far off (feedback line, online-check pattern)', () => {
    // the server clock running at twice local time (the test-only time x2): the drawn clock lags and snaps
    const b = new SnapBuffer();
    const seen: number[] = [];
    let tick = 0;
    for (let now = 0, next = 0; now < 20000; now += FRAME) {
      while (next <= now) { tick += 6; b.push(tick, next + 30, snapAt(tick)); next += 50; }
      b.sample(now, 'me');
      seen.push(b.stats.delayMs);
    }
    expect(Math.min(...seen)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...seen)).toBeLessThanOrEqual(DELAY_MAX_MS);
  });

  it('draws the local car (the lead) sooner on a clean link, never holding it more than the others', () => {
    const b = new SnapBuffer();
    const fs = drive(b, () => 0, 0, 20000).slice(600);
    // x is tick / 10: the lead in ms of server time
    const lead = fs.at(-1)!.me - fs.at(-1)!.other;
    expect(lead * 10 * TICK_MS).toBeGreaterThan(5);
    expect(lead * 10 * TICK_MS).toBeLessThanOrEqual(DELAY_MIN_MS - LEAD_MIN_MS + 1e-6);
    const held = (sel: (f: (typeof fs)[number]) => number): number => fs.filter((f, k) => k > 0 && sel(f) === sel(fs[k - 1])).length;
    expect(held((f) => f.me)).toBeLessThanOrEqual(held((f) => f.other) + 1);
    // no lead named: every car at the same time
    const c = new SnapBuffer();
    const gs = drive(c, () => 0, 0, 5000, 40, null);
    expect(gs.at(-1)!.me).toBe(gs.at(-1)!.other);
  });

  it('a jittery link gives the local car no lead (it would hold)', () => {
    const r = rng(21);
    const b = new SnapBuffer();
    const fs = drive(b, () => r() * 80, 0, 20000);
    expect(fs.at(-1)!.me).toBeCloseTo(fs.at(-1)!.other, 6);
  });

  it('speed and pedal are interpolated with the placement, and applyMotion gives them to the mirror cars', () => {
    const b = new SnapBuffer(100);
    for (let k = 0; k < 6; k++) b.push(k * 3, k * 3 * TICK_MS + 30, snapAt(k * 3));
    // at local 230 ms the drawn server time is 100 ms (tick 6); half a step later, tick 6.5
    const at = b.sample(230 + TICK_MS / 2)!;
    expect(at.get('other')!.x).toBeCloseTo(0.65, 5);
    expect(b.motion.get('other')!.v).toBeCloseTo(6.5, 5);
    expect(b.motion.get('other')!.throttle).toBeCloseTo(0.0065, 6);
    const cars = [{ id: 'me', v: 99, throttle: 1 }, { id: 'other', v: 99, throttle: 1 }, { id: 'gone', v: 3, throttle: 0.5 }];
    applyMotion({ cars } as never, b);
    expect(cars[1]).toMatchObject({ v: expect.closeTo(6.5, 6), throttle: expect.closeTo(0.0065, 6) });
    expect(cars[2]).toMatchObject({ v: 3, throttle: 0.5 });   // a car the buffer has not drawn keeps its own state
  });
});
