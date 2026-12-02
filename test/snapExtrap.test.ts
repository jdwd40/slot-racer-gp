// #201: dead reckoning along the slot when the snapshot buffer runs dry, the places a car is held instead, and the blend
// back onto the server's car when snapshots resume. Synthetic snapshots of cars placed on circuit-1 by the track's own
// geometry, every 50 ms, arriving 40 ms later; a stall delivers the snapshots it held back in one burst at its end.
import { describe, expect, it } from 'vitest';
import { BLEND_MS, EXTRAP_MS, SnapBuffer } from '../src/net/mirror';
import type { RaceSnapshot } from '../src/race';
import { STEP } from '../src/timing';
import { trackFor } from '../src/track';

const T = trackFor('circuit-1');
const TICK_MS = STEP * 1000;
const FRAME = 1000 / 60;

/** what a car does over the run: its speed at server time t (ms), and the snapshot fields it carries */
interface Plan { u0: number; v: (t: number) => number; d?: number; fields?: Record<string, unknown>; }
interface Opts { phase?: string; laps?: number; practice?: boolean; track?: boolean; }

/** each car's u at every tick, run as the simulation runs it (a lane's radius changes its arc) */
function trajectory(p: Plan, ticks: number): number[] {
  const u = [p.u0];
  for (let k = 0; k < ticks; k++) {
    const h = TICK_MS / 1000, d = p.d ?? 0;
    u.push(u[k] + (p.v(k * TICK_MS) * h) / Math.max(0.3, 1 - T.curvature(u[k]) * d));
  }
  return u;
}

function snapshot(tick: number, plans: Record<string, Plan>, us: Record<string, number[]>, o: Opts): RaceSnapshot {
  const cars = Object.entries(plans).map(([id, p]) => {
    const u = us[id][tick], d = p.d ?? 0, pt = T.point3(u, d);
    return {
      id, x: pt.x, y: pt.y, z: pt.z, h: pt.h, roll: T.rollAt(u), pitch: Math.atan(T.slopeZ(u)), v: p.v(tick * TICK_MS), throttle: 1,
      ...(o.track === false ? {} : { u, d, mode: 'race', status: 'running', finished: false, off: null, revOn: false, crossed: 1, pitReq: false }),
      ...p.fields,
    };
  });
  const race = o.track === false ? {} : { track: 'circuit-1', phase: o.phase ?? 'racing', laps: o.laps ?? 13, practice: o.practice ?? false };
  return { ...race, cars } as unknown as RaceSnapshot;
}

interface Frame { now: number; rt: number; x: number; y: number; ex: number; ey: number; u: number; }

/**
 * Server snapshots every 50 ms from 0 to `to` (local = server time + 40 ms), except those sent in [stall[0], stall[1]) arrive
 * together at stall[1] + 40. Sampled every frame with a fixed 100 ms delay. Each frame: car `id`'s drawn x, y and where the
 * server had it at the drawn time (ex, ey, u).
 */
function run(plans: Record<string, Plan>, to: number, stall: [number, number] | null, o: Opts = {}, id = 'a', lead: string | null = null) {
  const ticks = Math.ceil((to + 1000) / TICK_MS);
  const us = Object.fromEntries(Object.entries(plans).map(([k, p]) => [k, trajectory(p, ticks)]));
  const b = new SnapBuffer(100);
  const arr: { tick: number; at: number }[] = [];
  for (let t = 0; t < to; t += 50) {
    const tick = Math.round(t / TICK_MS);
    const at = stall && t >= stall[0] && t < stall[1] ? stall[1] + 40 : tick * TICK_MS + 40;
    arr.push({ tick, at });
  }
  const frames: Frame[] = [];
  let i = 0;
  for (let now = 0; now < to; now += FRAME) {
    while (i < arr.length && arr[i].at <= now) { const a = arr[i++]; b.push(a.tick, a.at, snapshot(a.tick, plans, us, o)); }
    const at = b.sample(now, lead);
    if (!at) continue;
    const rt = b.renderTime(now), p = at.get(id)!;
    if (rt < 100) continue;   // the first snapshots: nothing to interpolate yet
    const k = Math.floor(rt / TICK_MS), f = rt / TICK_MS - k, u = us[id][k] + (us[id][k + 1] - us[id][k]) * f;
    const e = T.point3(u, plans[id].d ?? 0);
    frames.push({ now, rt, x: p.x, y: p.y, ex: e.x, ey: e.y, u });
  }
  return { b, frames, us };
}

const err = (f: Frame): number => Math.hypot(f.x - f.ex, f.y - f.ey);
const step = (a: Frame, b: Frame): number => Math.hypot(b.x - a.x, b.y - a.y);
/** the drawn car's movement along the track's heading at the earlier frame (negative: drawn backwards) */
function forward(a: Frame, b: Frame): number {
  const h = T.point3(a.u, 0).h;
  return (b.x - a.x) * Math.cos(h) + (b.y - a.y) * Math.sin(h);
}
const pairs = <X>(xs: X[]): [X, X][] => xs.slice(1).map((x, k) => [xs[k], x]);

// a long straight (61-110 m on circuit-1) for the moving cases; the finish line (23 m) and pit entrance (3 m) are on another
const STRAIGHT = 64;
const steady = (v: number) => (): number => v;

describe('SnapBuffer dead reckoning (#201)', () => {
  it('a racing car carries on along its slot at its speed through a stall shorter than EXTRAP_MS: no frozen frame, no correction', () => {
    const { b, frames } = run({ a: { u0: STRAIGHT, v: steady(10), d: -0.5 }, b: { u0: STRAIGHT + 5, v: steady(10), d: 0.5 } }, 3000, [1000, 1250]);
    const dry = frames.filter((f) => f.rt > 1000 && f.rt < 1250);
    expect(dry.length).toBeGreaterThan(5);
    for (const f of frames) expect(err(f)).toBeLessThan(0.01);
    for (const [p, q] of pairs(frames)) expect(step(p, q)).toBeGreaterThan(0.1);   // 10 m/s: 0.17 m a frame, never held
    expect(b.stats.extrapolated).toBeGreaterThan(0);
    expect(b.stats.held).toBe(0);
    expect(b.stats.blends).toBe(0);
    expect(b.stats.snaps).toBe(0);
  });

  it('the dead reckoning follows a bend at the lane\'s own radius, keeping the lane', () => {
    // 43.8-61.1 m is a bend; the inside and outside lanes run different arcs for the same speed
    const plans = { a: { u0: 40, v: steady(8), d: 0.5 }, b: { u0: 40, v: steady(8), d: -0.5 } };
    for (const id of ['a', 'b']) {
      const { frames } = run(plans, 2000, [800, 1100], {}, id);
      for (const f of frames) expect(err(f)).toBeLessThan(0.02);
    }
  });

  it('holds after EXTRAP_MS, then catches up with the server without a jump or a backward step', () => {
    const { b, frames, us } = run({ a: { u0: STRAIGHT, v: steady(10) } }, 3000, [1000, 1700]);
    const last = 950;   // newest snapshot before the stall
    const held = frames.filter((f) => f.rt > last + EXTRAP_MS + 20 && f.now < 1740);
    expect(held.length).toBeGreaterThan(3);
    for (const [p, q] of pairs(held)) expect(step(p, q)).toBe(0);
    // drawn EXTRAP_MS ahead of the newest snapshot: 3 m at 10 m/s
    const there = T.point3(us.a[Math.round((last + EXTRAP_MS) / TICK_MS)], 0);
    expect(Math.hypot(held[0].x - there.x, held[0].y - there.y)).toBeLessThan(0.01);
    const behind = err(held[held.length - 1]);
    expect(behind).toBeGreaterThan(1);
    // no frame moves more than the car's own 10 m/s plus the blend's catch-up speed (12 m/s), and none backwards
    for (const [p, q] of pairs(frames)) {
      expect(step(p, q)).toBeLessThan((10 + 12) * FRAME / 1000 + 0.01);
      expect(forward(p, q)).toBeGreaterThan(-1e-6);
    }
    // on the server's car again shortly after the resume
    const settled = frames.filter((f) => f.now > 1740 + behind / 0.012 + 2 * FRAME);
    expect(settled.length).toBeGreaterThan(10);
    for (const f of settled) expect(err(f)).toBeLessThan(0.01);
    expect(b.stats.held).toBeGreaterThan(0);
    expect(b.stats.blends).toBeGreaterThan(0);
    expect(b.stats.snaps).toBe(0);
  });

  it('negative control: the same stall without lane data (an older snapshot shape) holds at the newest pose and then jumps', () => {
    const { frames } = run({ a: { u0: STRAIGHT, v: steady(10) } }, 3000, [1000, 1700], { track: false });
    const held = frames.filter((f) => f.rt > 960 && f.now < 1740);
    for (const [p, q] of pairs(held)) expect(step(p, q)).toBe(0);
    expect(Math.max(...pairs(frames).map(([p, q]) => step(p, q)))).toBeGreaterThan(3);
  });

  it('a car that braked during the stall is eased back onto the server\'s place: never drawn backwards, settled within the blend', () => {
    // 20 m/s, then braking at 40 m/s² to 4 m/s from 1000 ms: the dead reckoning at 20 m/s overshoots
    const v = (t: number): number => (t < 1000 ? 20 : Math.max(4, 20 - 0.04 * (t - 1000)));
    const { b, frames } = run({ a: { u0: STRAIGHT - 20, v } }, 3000, [1000, 1250]);
    expect(b.stats.blends).toBeGreaterThan(0);
    // dead reckoned 200 ms at 20 m/s while the car braked for 150 of them: ~0.45 m ahead
    expect(b.stats.maxBlendM).toBeGreaterThan(0.3);
    expect(b.stats.maxBlendM).toBeLessThan(1);
    for (const [p, q] of pairs(frames)) expect(forward(p, q)).toBeGreaterThan(-1e-6);
    const resumed = frames.find((f) => f.now >= 1290)!;
    // the step the resume found is not drawn: the frame moves no more than the dead reckoned speed
    const k = frames.indexOf(resumed);
    expect(step(frames[k - 1], resumed)).toBeLessThan(20 * FRAME / 1000 + 0.01);
    // closed within BLEND_MS of local time (a car ahead waits for the server's to come by, which only shortens it)
    // (0.02: a braking car between two snapshots is drawn on their straight line, up to ~1 cm off its curve)
    for (const f of frames.filter((x) => x.now > resumed.now + BLEND_MS + FRAME)) expect(err(f)).toBeLessThan(0.02);
  });

  it('a car that stopped during the stall is not drawn backing up: it waits ahead, then eases back slowly if the server\'s stays put', () => {
    // 10 m/s, braking at 80 m/s² to a standstill at 1125 ms: dead reckoned at 10 m/s to 1150 ms, ~0.9 m past where it stopped
    const v = (t: number): number => (t < 1000 ? 10 : Math.max(0, 10 - 0.08 * (t - 1000)));
    const { b, frames } = run({ a: { u0: STRAIGHT, v } }, 5000, [1000, 1250]);
    expect(b.stats.maxBlendM).toBeGreaterThan(0.8);
    const resumed = frames.findIndex((f) => f.now >= 1290);
    // for a second after the resume nothing moves backwards: the car stands where it was drawn
    const wait = frames.slice(0, resumed).concat(frames.slice(resumed).filter((f) => f.now < frames[resumed].now + 1000));
    for (const [p, q] of pairs(wait)) expect(forward(p, q)).toBeGreaterThan(-1e-6);
    // then it creeps back at no more than 0.5 m/s and ends on the server's car
    for (const [p, q] of pairs(frames)) expect(forward(p, q)).toBeGreaterThan(-0.5 * FRAME / 1000 - 1e-6);
    for (const f of frames.filter((x) => x.now > 4500)) expect(err(f)).toBeLessThan(0.01);
  });

  it('the local car (drawn with the lead) is dead reckoned the same way', () => {
    const { b, frames } = run({ a: { u0: STRAIGHT, v: steady(10) }, b: { u0: STRAIGHT + 8, v: steady(10) } }, 3000, [1000, 1250], {}, 'b', 'a');
    for (const [p, q] of pairs(frames)) expect(step(p, q)).toBeGreaterThan(0.1);
    expect(b.stats.held).toBe(0);
  });

  describe('held, not dead reckoned', () => {
    const stalled = (plans: Record<string, Plan>, o: Opts = {}) => {
      const { frames } = run(plans, 2500, [1000, 1500], o);
      return frames.filter((f) => f.rt > 951 && f.now < 1540);
    };
    const still = (fs: Frame[]): void => { expect(fs.length).toBeGreaterThan(5); for (const [p, q] of pairs(fs)) expect(step(p, q)).toBe(0); };

    it('in the pit lane, a bay, de-slotted, towed', () => {
      for (const mode of ['pitlane', 'bayIn', 'off', 'tow']) still(stalled({ a: { u0: STRAIGHT, v: steady(5), fields: { mode } } }));
      still(stalled({ a: { u0: STRAIGHT, v: steady(5), fields: { off: { x: 0, y: 0, yaw: 0, z: 0 } } } }));
    });

    it('retired, disqualified, reversing or stopped', () => {
      still(stalled({ a: { u0: STRAIGHT, v: steady(5), fields: { status: 'dnf' } } }));
      still(stalled({ a: { u0: STRAIGHT, v: steady(5), fields: { status: 'dq' } } }));
      still(stalled({ a: { u0: STRAIGHT, v: steady(-2), fields: { revOn: true } } }));
      still(stalled({ a: { u0: STRAIGHT, v: steady(0.01) } }));
    });

    it('during the start countdown and after the race', () => {
      still(stalled({ a: { u0: STRAIGHT, v: steady(5) } }, { phase: 'countdown' }));
      still(stalled({ a: { u0: STRAIGHT, v: steady(5) } }, { phase: 'done' }));
    });

    it('never past the pit entrance it is routed into, nor across the line that finishes its race', () => {
      // 1.5 m short at the stall at 10 m/s: the dead reckoning would run 3 m
      const cases: [Plan, number][] = [
        [{ u0: T.L + T.PIT_IN0 - 11, v: steady(10), fields: { pitReq: true } }, T.L + T.PIT_IN0],
        [{ u0: 3 * T.L + T.FINISH_S - 11, v: steady(10), fields: { crossed: 13 } }, 3 * T.L + T.FINISH_S],
      ];
      for (const [plan, line] of cases) {
        const { frames } = run({ a: plan }, 2500, [1000, 1500]);
        const dry = frames.filter((f) => f.rt > 951 && f.now < 1540);
        const atStall = T.point3(line - 1.5, 0);
        const lineAt = T.point3(line, 0);
        // it moved up to the line (the 1.5 m to it) and stopped short of it
        const end = dry[dry.length - 1];
        expect(Math.hypot(end.x - atStall.x, end.y - atStall.y)).toBeGreaterThan(1.4);
        for (const f of dry) expect((f.x - lineAt.x) * Math.cos(lineAt.h) + (f.y - lineAt.y) * Math.sin(lineAt.h)).toBeLessThan(0);
      }
      // the same car not on its last lap, or not asking to pit, runs on through
      for (const plan of [{ u0: T.L + T.PIT_IN0 - 11, v: steady(10) }, { u0: 3 * T.L + T.FINISH_S - 11, v: steady(10), fields: { crossed: 12 } }]) {
        const { b } = run({ a: plan }, 2500, [1000, 1250]);
        expect(b.stats.held).toBe(0);
      }
      // practice has no last lap
      const { b } = run({ a: { u0: 3 * T.L + T.FINISH_S - 11, v: steady(10), fields: { crossed: 13 } } }, 2500, [1000, 1250], { practice: true });
      expect(b.stats.held).toBe(0);
    });
  });

  it('drawn speed and pedal stay the newest snapshot\'s while dead reckoning (the motor sound matches the motion)', () => {
    const b = new SnapBuffer(100);
    const plans = { a: { u0: STRAIGHT, v: steady(12) } };
    const us = { a: trajectory(plans.a, 100) };
    for (let t = 0; t <= 500; t += 50) b.push(Math.round(t / TICK_MS), t + 40, snapshot(Math.round(t / TICK_MS), plans, us, {}));
    b.sample(700);
    expect(b.stats.extrapolated).toBe(1);
    expect(b.motion.get('a')).toEqual({ v: 12, throttle: 1 });
  });
});
