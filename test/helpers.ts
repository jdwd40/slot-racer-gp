// Shared helpers for the regression suite: deterministic randomness, a
// localStorage double, and scripted race setups that bypass the countdown.
import { vi } from 'vitest';
import * as T from '../src/track';
import { Race, Car, RaceEvent, Input, Controls, type RaceOpts } from '../src/race';
import { raceLength } from '../src/raceLength';

/** Standard's lap target (#132: no race-core constant any more; each Race has its own `targetLaps`). Default races are Standard. */
export const LAPS = raceLength('standard').laps;

export const NONE: Input = { up: false, down: false };
export const UP: Input = { up: true, down: false };
export const DT = 1 / 60;

/** The legacy single driver the solo-era tests script: the one human car, or slot 0 when none is human. */
export const me = (r: Race): Car => r.cars.find((c) => c.human) ?? r.cars[0];
/** The same held input for every human car (single-human tests: just that driver). AI entries never read inputs. */
export function all(r: Race, input: Input): Controls {
  const out: Record<string, Input> = {};
  for (const c of r.cars) if (c.human) out[c.id] = input;
  return out;
}

/** Replace Math.random with a seeded generator (mulberry32). Restore with vi.restoreAllMocks(). */
export function seedRandom(seed = 1): void {
  let a = seed >>> 0;
  vi.spyOn(Math, 'random').mockImplementation(() => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  });
}

/** In-memory Storage implementation; install with vi.stubGlobal('localStorage', memStorage()). */
export function memStorage(initial: Record<string, string> = {}): Storage {
  const m = new Map<string, string>(Object.entries(initial));
  return {
    get length() { return m.size; },
    clear: () => m.clear(),
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    key: (i: number) => [...m.keys()][i] ?? null,
    removeItem: (k: string) => { m.delete(k); },
    setItem: (k: string, v: string) => { m.set(k, String(v)); },
  } as Storage;
}

/** A race already under way on the given circuit, every car AI-driven and out of its start grace. */
export function fresh(track = 'circuit-1', opts: Pick<RaceOpts, 'practice' | 'length' | 'rules'> = {}): Race {
  T.setTrack(track);
  const r = new Race(opts);
  r.phase = 'racing'; r.t = 10; r.raceTime = 5;
  for (const c of r.cars) { c.mode = 'race'; c.graceT = 0; c.human = false; c.pitPlan = false; }
  return r;
}

/** Put a car somewhere by script. Its furthest-reached mark moves with it, so approaches count from the new place. */
export function place(c: Car, u: number, side: number, v: number): void {
  c.u = u; c.hiU = u; c.laneSide = side; c.d = side * T.LANE_HALF; c.v = v; c.change = null; c.mode = 'race'; c.throttle = 0;
}

/** Park every car far apart, step twice so per-pair contact state clears, drop the events. */
export function park(r: Race): void {
  for (const c of r.cars) place(c, 100 + c.idx * 8, 1, 0);
  r.update(DT, all(r, NONE)); r.update(DT, all(r, NONE));
  r.events.length = 0;
  for (const c of r.cars) c.v = 0;
}

export function stepEvents(r: Race, n = 1, input: Input = NONE): RaceEvent[] {
  const ev: RaceEvent[] = [];
  for (let i = 0; i < n; i++) { r.update(DT, all(r, input)); ev.push(...r.events); r.events.length = 0; }
  return ev;
}

export const offences = (ev: RaceEvent[]): Extract<RaceEvent, { type: 'offence' }>[] =>
  ev.filter((e): e is Extract<RaceEvent, { type: 'offence' }> => e.type === 'offence');

export const msgs = (ev: RaceEvent[]): string[] =>
  ev.filter((e): e is Extract<RaceEvent, { type: 'msg' }> => e.type === 'msg').map((e) => e.text);

/** Drive a car across the timing line that ends lap `lap` (so `crossed` becomes lap + 1) and return what happened. */
export function crossLine(r: Race, c: Car, lap: number, side = -1, input: Input = NONE): RaceEvent[] {
  c.crossed = lap; c.lapsDone = lap - 1; c.sectors = 7; c.revMark = null;
  place(c, T.FINISH_S + lap * T.L - 0.3, side, 10);
  const ev = stepEvents(r, 4, input);
  return ev;
}

/** Give one race a private copy of its circuit with an extra lane switch at s0. Shared track contexts are deep-frozen, so a test can no longer leak an edit into every later race on that circuit. */
export function addSwitch(r: Race, s0: number): void {
  const t = new T.Track(r.T.DEF.id);
  t.SWITCHES.push({ s0, s1: s0 + T.SWITCH_LEN });
  (r as unknown as { T: T.Track }).T = t;
}
