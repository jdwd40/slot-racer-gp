// #202: the online page's prediction of its own car. A real Race stands in for the room server (practice, one human car on
// circuit-1, stepped by wall time); this page's pedals reach it `ow` ms after they change, and its snapshots arrive `ow` ms
// after their tick. The page runs the real SnapBuffer and OwnPredictor at 60 Hz, as src/main.ts does.
import { describe, expect, it } from 'vitest';
import { SnapBuffer } from '../src/net/mirror';
import { BACK_SPEED, LEAD_MAX_M, OwnPredictor } from '../src/net/predict';
import { Race, type RaceSnapshot } from '../src/race';
import { STEP } from '../src/timing';

const TICK_MS = STEP * 1000;
const FRAME = 1000 / 60;

interface Pedals { up: boolean; down: boolean; }
interface Opts {
  /** one-way delay (ms) each way, and the RTT the page is told (default 2·ow); `rtt` may change over the run */
  ow?: number; rtt?: (now: number) => number | null;
  /** false: the page draws without prediction (the interpolated place only) */
  predict?: boolean;
  /** start before the green light (the countdown) instead of racing */
  grid?: boolean;
  /** change a snapshot before it is sent; drop it (a stalled link) by returning null */
  mutate?: (s: RaceSnapshot, sentAt: number) => RaceSnapshot | null;
  /** change the server's car before a step (an event the prediction cannot know about) */
  server?: (r: Race, wall: number) => void;
}
interface Frame { now: number; drawn: number; place: number; v: number; throttle: number; active: boolean; offset: number; truthV: number; }

/** Run `ms` of local time with the pedals `pedals(now)` and return every drawn frame of the own car. */
function loop(pedals: (now: number, server: Race) => Pedals, ms: number, o: Opts = {}) {
  const ow = o.ow ?? 50;
  const r = new Race({ practice: true, track: 'circuit-1', roster: [{ id: 'a', control: 'human' }] });
  if (!o.grid) while (r.phase !== 'racing') r.update(STEP, {});
  const A = r.car('a')!;
  const buf = new SnapBuffer(), pred = new OwnPredictor();
  const ctl: { at: number; p: Pedals }[] = [];
  const inbox: { at: number; tick: number; snap: RaceSnapshot }[] = [];
  let held: Pedals = { up: false, down: false }, last: Pedals = held, steps = 0;
  const frames: Frame[] = [];
  for (let now = 0; now < ms; now += FRAME) {
    // the server: every step owed by now, with the pedals that had arrived by its start; a snapshot every 3 steps
    while ((steps + 1) * TICK_MS <= now) {
      const wall = steps * TICK_MS;
      while (ctl.length && ctl[0].at <= wall) held = ctl.shift()!.p;
      o.server?.(r, wall);
      r.update(STEP, { a: held }); r.events.length = 0; steps++;
      if (steps % 3 === 0) {
        const s = o.mutate ? o.mutate(JSON.parse(JSON.stringify(r.snapshot())), steps * TICK_MS) : JSON.parse(JSON.stringify(r.snapshot()));
        if (s) inbox.push({ at: steps * TICK_MS + ow, tick: steps, snap: s });
      }
    }
    while (inbox.length && inbox[0].at <= now) { const m = inbox.shift()!; buf.push(m.tick, m.at, m.snap); }
    const p = pedals(now, r);
    if (p.up !== last.up || p.down !== last.down) { last = p; ctl.push({ at: now + ow, p }); pred.held(now, p.up, p.down); }
    if (!buf.sample(now, 'a')) continue;
    if (o.predict !== false) pred.frame(now, buf, 'a', A.setup, o.rtt ? o.rtt(now) : 2 * ow);
    const pl = buf.place('a')!, m = buf.motion.get('a')!;
    frames.push({ now, drawn: pl.u + (o.predict !== false ? pred.offset : 0), place: pl.u, v: m.v, throttle: m.throttle, active: pred.active, offset: pred.offset, truthV: A.v });
  }
  return { frames, stats: pred.stats, race: r };
}

/** Throttle in 600 ms pulses with 500 ms off between them, from `from` ms. */
const pulses = (from = 0) => (now: number): Pedals => ({ up: now >= from && (now - from) % 1100 < 600, down: false });

/** The largest backward step of the drawn car between frames (m, positive), and the largest forward step past its speed. */
function steps(f: Frame[]) {
  let back = 0, over = 0;
  for (let i = 1; i < f.length; i++) {
    const d = f[i].drawn - f[i - 1].drawn;
    back = Math.max(back, -d);
    over = Math.max(over, d - (Math.max(f[i].v, f[i - 1].v, f[i].truthV) * FRAME) / 1000);
  }
  return { back, over };
}

describe('own-car prediction (#202)', () => {
  it('replays the server car\'s own physics from each snapshot: re-seeds land where the prediction already was', () => {
    const { frames, stats } = loop(pulses(), 8000);
    expect(stats.reseeds).toBeGreaterThan(100);
    // the same step function, the same pedals at the same server times: only sub-step timing of a pedal change differs
    expect(stats.errMax).toBeLessThan(0.05);
    expect(frames.filter((f) => f.active).length / frames.length).toBeGreaterThan(0.9);
  });

  it('shows a Throttle press and release on the next frame at 100 ms RTT, where the interpolated car takes over 150 ms', () => {
    for (const predict of [true, false]) {
      const { frames } = loop(pulses(1000), 4000, { predict });
      for (const [at, rise] of [[1000, true], [1600, false], [2100, true], [2700, false]] as const) {
        const k0 = frames.findIndex((f) => f.now >= at);
        // pressed during frame k0: the prediction steps with it from the next frame
        const k = frames.findIndex((f, i) => i >= k0 && (rise ? f.throttle > frames[k0 - 1].throttle + 0.01 : f.throttle < frames[k0 - 1].throttle - 0.01));
        if (predict) expect(k).toBe(k0 + 1);
        else expect(frames[k].now - at).toBeGreaterThan(150);
      }
    }
    // and the drawn car speeds up from the next frames on, not a round trip later
    const { frames } = loop(pulses(1000), 1400);
    const k0 = frames.findIndex((f) => f.now >= 1000);
    const sp = (i: number) => (frames[i].drawn - frames[i - 1].drawn) / FRAME;
    const lowest = Math.min(...[1, 2, 3].map((j) => sp(k0 + j)));
    expect(sp(k0 + 6)).toBeGreaterThan(lowest);
  });

  it('draws the car on the same clock as the others: the offset from its server place stays small and closes', () => {
    const { frames, stats } = loop(pulses(), 8000);
    expect(stats.leadMax).toBeLessThan(2);
    // cruising (the pedal worked around 12 m/s from 1.5 s on), it settles back onto the server place as it runs
    const { frames: f2 } = loop((now, r) => ({ up: now < 1500 || r.car('a')!.v < 12, down: false }), 7000);
    expect(Math.max(...f2.filter((f) => f.now < 2500).map((f) => Math.abs(f.offset)))).toBeGreaterThan(0.6);
    expect(Math.max(...f2.filter((f) => f.now > 6000).map((f) => Math.abs(f.offset)))).toBeLessThan(0.25);
    expect(steps(frames).back).toBeLessThan(1e-6);
  });

  it('a server event the prediction cannot know (the car slowed hard) is corrected without a jump or a step back', () => {
    const { frames, stats } = loop((now) => ({ up: now < 5000, down: false }), 6000, { server: (r, wall) => { if (Math.abs(wall - 2500) < TICK_MS / 2) r.car('a')!.v *= 0.4; } });
    const s = steps(frames);
    expect(s.back).toBeLessThanOrEqual(BACK_SPEED * FRAME + 1e-6);
    expect(s.over).toBeLessThan(0.3);
    expect(stats.errMax).toBeGreaterThan(0.5);   // the re-seed did disagree
    expect(stats.leadMax).toBeLessThan(LEAD_MAX_M);
    expect(stats.snaps).toBe(0);
  });

  it('falls back to the interpolated place in a state it does not cover (a queue hold), easing the offset away', () => {
    const { frames } = loop((now) => ({ up: now < 3000, down: now >= 3000 && now < 3300 }), 6000, {
      mutate: (s, at) => { if (at >= 3200) s.cars[0].pitHold = true; return s; },
    });
    expect(frames.some((f) => f.now > 2500 && f.now < 3000 && f.active)).toBe(true);
    const after = frames.filter((f) => f.now > 3500);
    expect(after.every((f) => !f.active)).toBe(true);
    expect(Math.abs(after.find((f) => f.now > 4500)!.offset)).toBeLessThan(0.01);
    // its speed and pedal are the interpolated ones again
    expect(after.every((f) => f.throttle <= 1)).toBe(true);
    expect(steps(frames).back).toBeLessThanOrEqual(BACK_SPEED * FRAME + 1e-6);
  });

  it('a stalled link stops the prediction (the plain buffer takes over) and it starts again smoothly', () => {
    const { frames } = loop(pulses(), 6000, { mutate: (s, at) => (at >= 2500 && at < 3200 ? null : s) });
    expect(frames.some((f) => f.now > 2900 && f.now < 3200 && !f.active)).toBe(true);
    expect(frames.some((f) => f.now > 4000 && f.active)).toBe(true);
    const s = steps(frames);
    expect(s.back).toBeLessThanOrEqual(BACK_SPEED * FRAME + 1e-6);
  });

  it('a new ping reading is eased in: the car is not moved by the prediction horizon changing', () => {
    const base = loop(pulses(), 5000);
    const moved = loop(pulses(), 5000, { rtt: (now) => (now < 2500 ? 100 : 160) });
    expect(steps(moved.frames).over).toBeLessThanOrEqual(steps(base.frames).over + 0.02);
    expect(steps(moved.frames).back).toBeLessThan(1e-6);
  });

  it('no prediction when the server runs other numbers for the car\'s setup (a retune on one side only)', () => {
    // the server names this page's preset at another tuning revision: the interpolated car, as before #202
    const other = loop(pulses(), 3000, { mutate: (s) => { s.cars[0].tuning = (s.cars[0].tuning ?? 0) + 1; return s; } });
    expect(other.frames.every((f) => !f.active && f.offset === 0)).toBe(true);
    // or another preset
    const preset = loop(pulses(), 3000, { mutate: (s) => { s.cars[0].setup = 'speed'; return s; } });
    expect(preset.frames.every((f) => !f.active)).toBe(true);
    // a server older than setups names neither: Balanced at tuning 0, which this page predicts
    const older = loop(pulses(), 3000, { mutate: (s) => { delete s.cars[0].setup; delete s.cars[0].tuning; return s; } });
    expect(older.frames.some((f) => f.active)).toBe(true);
  });

  it('no prediction without a ping reading', () => {
    const { frames } = loop(pulses(), 2000, { rtt: () => null });
    expect(frames.every((f) => !f.active && f.offset === 0)).toBe(true);
  });

  it('in the countdown only the pedal moves: the car stays on the grid, and leaves it at the green light', () => {
    const { frames, race } = loop((now) => ({ up: now >= 500, down: false }), race0().goT * 1000 + 1500, { grid: true });
    const k0 = frames.findIndex((f) => f.now >= 500);
    expect(frames[k0 + 1].throttle).toBeGreaterThan(0);
    const before = frames.filter((f) => f.now < race.goT * 1000 - 200);
    expect(before.every((f) => f.drawn === before[0].drawn)).toBe(true);
    expect(frames[frames.length - 1].drawn).toBeGreaterThan(before[0].drawn + 1);
    expect(steps(frames).back).toBeLessThan(1e-6);
  });
});

/** the practice race's green light (the same for every new practice race) */
function race0(): Race { return new Race({ practice: true, track: 'circuit-1', roster: [{ id: 'a', control: 'human' }] }); }
