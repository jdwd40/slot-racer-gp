// Rear-end rebound (#216): the striking car of a fresh rear-end contact on the racing lanes bounces backwards by more the harder
// it closed, de-slots on an extreme hit, and de-slots sooner near its grip limit in a corner. One impact gives one rebound; a
// car behind stops it; rolling back and driving on again never re-awards a lap or checkpoint; pit-lane queues and reversing
// contact are unchanged. docs/rebound.md.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as T from '../src/track';
import { Race, type Car, type RaceEvent } from '../src/race';
import { REBOUND, deslotRel, reboundSpeed } from '../src/rebound';
import { UP, fresh, park, place, seedRandom, stepEvents } from './helpers';

beforeEach(() => seedRandom(23));
afterEach(() => vi.restoreAllMocks());

/** An arena: a race with every car parked apart; B (the striker, a human coasting on NONE) and A (struck, AI) are cars 3 and 2. */
function arena(stopGo = true): { r: Race; A: Car; B: Car; C: Car } {
  const r = fresh('circuit-1', { rules: { stopGo } }); park(r);
  const [C, A, B] = [r.cars[1], r.cars[2], r.cars[3]];
  B.human = true;
  return { r, A, B, C };
}
const STRAIGHT = 40;
/** B runs into the back of A at `u` (lane `side`): A at `va`, B at `va + rel`, overlapping by 0.1. One step. */
function rearEnd(r: Race, A: Car, B: Car, va: number, rel: number, u = STRAIGHT, side = 1): RaceEvent[] {
  place(A, u, side, va); place(B, u - T.CAR_LEN + 0.1, side, va + rel);
  return stepEvents(r, 1);
}
/** How far B rolls back from where the contact left it, over `sec` seconds of coasting. */
function rollBack(r: Race, B: Car, sec = 1.5): number {
  const u0 = B.u; let lo = u0;
  for (let i = 0; i < sec * 60; i++) { stepEvents(r, 1); lo = Math.min(lo, B.u); }
  return u0 - lo;
}
const deslotted = (ev: RaceEvent[], c: Car): boolean => ev.some((e) => e.type === 'deslot' && e.car === c);

/** The middle of the longest single-radius bend on the outside lane, and the speed that loads it to `load` of the car's grip. */
function bend(c: Car, load: number): { u: number; v: number } {
  let best = { u: 0, len: 0 };
  for (let s = 0, run = 0; s < T.L; s += 0.25) {
    const k = T.curvature(s);
    run = k !== 0 && k === T.curvature(s - 0.25) && T.gripScale(s) === T.gripScale(s - 0.25) ? run + 0.25 : 0;
    if (run > best.len) best = { u: s - run / 2, len: run };
  }
  expect(best.len).toBeGreaterThan(8);
  const k = T.curvature(best.u), kl = Math.abs(k / (1 - k * T.LANE_HALF));
  return { u: best.u, v: Math.sqrt((load * c.setup.grip * T.gripScale(best.u)) / kl) };
}

describe('the rebound model', () => {
  it('kicks back by more the harder the closing speed, up to a cap; a shuffle gets none', () => {
    expect(reboundSpeed(REBOUND.minRel - 0.01)).toBe(0);
    expect(reboundSpeed(2)).toBeLessThan(reboundSpeed(6));
    expect(reboundSpeed(6)).toBeLessThan(reboundSpeed(12));
    expect(reboundSpeed(100)).toBe(REBOUND.cap);
  });
  it('the de-slot threshold falls only as the cornering load nears the grip limit', () => {
    const c = { latRatio: 0 } as Car;
    expect(deslotRel(c)).toBe(REBOUND.deslotRel);
    c.latRatio = REBOUND.cornerFrom; expect(deslotRel(c)).toBe(REBOUND.deslotRel);
    c.latRatio = 0.8; const mid = deslotRel(c);
    c.latRatio = 1; const lim = deslotRel(c);
    expect(mid).toBeLessThan(REBOUND.deslotRel); expect(lim).toBeLessThan(mid);
    c.latRatio = 3; expect(deslotRel(c)).toBe(lim);
  });
});

describe('a rear-end on a straight (#216)', () => {
  it('a light tap kicks the striker back a little, a hard hit much further; the struck car goes on forwards', () => {
    expect(T.curvature(STRAIGHT)).toBe(0); expect(T.curvature(STRAIGHT - T.CAR_LEN)).toBe(0);
    const back = (rel: number): number => {
      const { r, A, B } = arena();
      rearEnd(r, A, B, 4, rel);
      expect(B.mode).toBe('race');
      expect(B.v).toBeLessThan(-reboundSpeed(rel) * 0.85);          // less one sub-step's coasting
      expect(A.v).toBeGreaterThan(0);
      return rollBack(r, B);
    };
    const tap = back(2), hard = back(12);
    expect(tap).toBeGreaterThan(0);
    expect(hard).toBeGreaterThan(tap * 10);
    expect(hard).toBeGreaterThan(1);
  });
  it('an extreme hit de-slots the striker, even on a straight; the struck car stays on', () => {
    const { r, A, B } = arena();
    const ev = rearEnd(r, A, B, 2, REBOUND.deslotRel + 2);
    expect(deslotted(ev, B)).toBe(true);
    expect(B.mode).toBe('off'); expect(A.mode).toBe('race');
  });
  it('applies with stop-and-go penalties off', () => {
    const { r, A, B } = arena(false);
    const ev = rearEnd(r, A, B, 4, 8);
    expect(ev.some((e) => e.type === 'offence')).toBe(false);
    expect(B.v).toBeLessThan(-reboundSpeed(8) * 0.85);
  });
});

describe('a rear-end in a bend (#216)', () => {
  const REL = 10;
  it(`a ${REL} m/s hit the striker survives on a straight de-slots it in a fast bend near its grip limit`, () => {
    expect(REL).toBeLessThan(REBOUND.deslotRel);
    const s = arena(); rearEnd(s.r, s.A, s.B, 6, REL);
    expect(s.B.mode).toBe('race');
    const { r, A, B } = arena();
    const { u, v } = bend(B, 0.95);
    expect(v).toBeGreaterThan(REL + 2);
    const ev = rearEnd(r, A, B, v - REL, REL, u);
    expect(B.latRatio).toBeGreaterThan(0.85);
    expect(deslotted(ev, B)).toBe(true);
  });
  it('the same hit at low speed in that bend is only a rebound (slow corner contact)', () => {
    const { r, A, B } = arena();
    const { u } = bend(B, 0.95);
    rearEnd(r, A, B, 1, REL, u);
    expect(B.latRatio).toBeLessThan(REBOUND.cornerFrom);
    expect(B.mode).toBe('race');
    expect(B.v).toBeLessThan(0);
  });
});

describe('one impact, one rebound (#216)', () => {
  it('the striker is sent back once and then rolls to rest; it is not bounced again by the same contact', () => {
    const { r, A, B } = arena();
    rearEnd(r, A, B, 4, 10);
    let flips = 1, prev = B.v;
    for (let i = 0; i < 120; i++) { stepEvents(r, 1); if (prev >= 0 && B.v < 0) flips++; prev = B.v; }
    expect(flips).toBe(1);
    expect(B.v).toBe(0);
  });
  it('a car close behind stops the rebounding car: no overlap, no passing through, and it is not blamed', () => {
    const { r, A, B, C } = arena();
    place(C, STRAIGHT - T.CAR_LEN + 0.1 - T.CAR_LEN - 0.3, 1, 0);
    C.human = true;
    const ev = rearEnd(r, A, B, 2, 13);
    expect(B.v).toBeLessThan(-4);
    for (let i = 0; i < 90; i++) {
      ev.push(...stepEvents(r, 1));
      const gap = T.gapS(r.s(C), r.s(B));
      expect(gap).toBeGreaterThan(T.CAR_LEN - 1e-6);
      expect(B.u).toBeGreaterThan(C.u);
    }
    expect(C.v).toBeGreaterThanOrEqual(0);
    expect(ev.filter((e) => e.type === 'offence' && e.car === C)).toHaveLength(0);
  });
});

describe('a rebound never awards progress (#216)', () => {
  it('knocked back over the timing line and driving over it again counts the lap once', () => {
    const { r, A, B } = arena();
    const lap = 3;
    B.crossed = lap; B.lapsDone = lap - 1; B.sectors = 7; B.revMark = null;
    const u = T.FINISH_S + lap * T.L + T.CAR_LEN - 0.2;
    const ev = rearEnd(r, A, B, 4, 12, u);
    expect(B.crossed).toBe(lap + 1);
    expect(B.u).toBeLessThan(u - T.CAR_LEN + 0.1 + 0.5);
    ev.push(...stepEvents(r, 60));
    expect(B.u).toBeLessThan(T.FINISH_S + lap * T.L);           // rolled back behind the line
    ev.push(...stepEvents(r, 120, UP));
    expect(B.u).toBeGreaterThan(T.FINISH_S + lap * T.L + 3);     // and drove over it again
    expect(ev.filter((e) => e.type === 'lap' && e.car === B)).toHaveLength(1);
    expect(B.crossed).toBe(lap + 1);
  });
  it('knocked back over a sector checkpoint and driving over it again does not mark it again', () => {
    const { r, A, B } = arena();
    const lap = 3, cp = T.wrapS(T.FINISH_S + T.L / 4) + lap * T.L;
    B.crossed = lap + 1; B.lapsDone = lap; B.sectors = 0; B.revMark = null; B.lapValid = true;
    rearEnd(r, A, B, 4, 12, cp + T.CAR_LEN - 0.2);
    expect(B.sectors).toBe(1);
    stepEvents(r, 60);
    expect(B.u).toBeLessThan(cp);
    B.sectors = 0;                                                  // were the checkpoint decided again, it would be set
    stepEvents(r, 120, UP);
    expect(B.u).toBeGreaterThan(cp + 3);
    expect(B.sectors).toBe(0);
  });
  it('knocked back over the pit entrance and driving on again does not enter the pit lane', () => {
    const { r, A, B } = arena();
    B.pitReq = true;
    const u = T.PIT_IN0 + 3 * T.L + T.CAR_LEN - 0.2;
    rearEnd(r, A, B, 4, 12, u, 1);                                  // outside lane: the entrance is missed, as without a rebound
    stepEvents(r, 60);
    expect(B.u).toBeLessThan(T.PIT_IN0 + 3 * T.L);
    stepEvents(r, 120, UP);
    expect(B.mode).toBe('race');
  });
});

describe('contact that keeps its old behaviour (#216)', () => {
  it('a pit-lane queue contact sends nobody backwards', () => {
    const { r, A, B } = arena();
    place(A, T.PIT_IN1 + 4, -1, 1); place(B, T.PIT_IN1 + 4 - T.CAR_LEN + 0.1, -1, 3);
    for (const c of [A, B]) { c.mode = 'pitlane'; c.d = T.PIT_D; }
    stepEvents(r, 1);
    expect(B.v).toBeGreaterThanOrEqual(0); expect(A.v).toBeGreaterThanOrEqual(0);
  });
  it('a car reversing into the one behind stops against it, and neither is sent backwards by the contact', () => {
    const { r, A, B } = arena();
    place(A, STRAIGHT, 1, -2); place(B, STRAIGHT - T.CAR_LEN + 0.1, 1, 3);
    stepEvents(r, 1);
    expect(B.v).toBeGreaterThanOrEqual(0); expect(A.v).toBeGreaterThanOrEqual(0);
  });
});

describe('review fixes (#216)', () => {
  it('after a stall recovery or tow left its furthest point a lap ahead, a rebound does not stop the car changing lanes', () => {
    const { r, A, B } = arena();
    const sw = T.SWITCHES[0], u = sw.s0 + 3 * T.L - 3;
    place(A, u, 1, 4); place(B, u - T.CAR_LEN + 0.1, 1, 7);
    B.hiU = B.u + 150;                      // as a stall recovery to the bay or a tow leaves it
    stepEvents(r, 1);
    expect(B.v).toBeLessThan(0);
    expect(B.revMark).toBeLessThan(u + 1);  // about where it touched, not a lap on
    B.laneReq = true;
    place(A, u + 40, 1, 20);                // out of the way
    stepEvents(r, 120, UP);
    expect(B.u).toBeGreaterThan(sw.s0 + 3 * T.L + 1);
    expect(B.change !== null || B.laneSide < 0).toBe(true);
  });
  it('a fresh hit on a car that is itself rebounding this step is judged whichever order the pairs are taken in', () => {
    for (const order of [[1, 2, 3], [3, 2, 1]]) {
      const r = fresh('circuit-1'); park(r);
      const [A, B, C] = order.map((i) => r.cars[i]);
      place(A, STRAIGHT, 1, 4); place(B, STRAIGHT - T.CAR_LEN + 0.1, 1, 12); place(C, B.u - T.CAR_LEN + 0.1, 1, 20);
      const ev = stepEvents(r, 1);
      // C ran into B: judged even when B's own rebound off A came first in the pass
      expect(ev.some((e) => e.type === 'offence' && e.car === C)).toBe(true);
    }
  });
});
