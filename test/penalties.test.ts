// Rear-end judging, warnings, stop-and-go service, deadlines and AI compliance.
// Ported from the scripted checks used to verify the penalty system when it was built.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as T from '../src/track';
import { Race, Car, PEN, type RaceEvent } from '../src/race';
import { LAPS } from './helpers';
import { fresh, place, park, stepEvents, offences, msgs, seedRandom, crossLine, UP, DT, NONE, all, me } from './helpers';

beforeEach(() => seedRandom(7));
afterEach(() => { vi.restoreAllMocks(); });
import { vi } from 'vitest';

/** rear-end A at 10 m/s with B closing at 16 m/s, one step */
function hit(r: Race, A: Car, B: Car, u = 40) {
  place(A, u, 1, 10); place(B, u - T.CAR_LEN + 0.1, 1, 16);
  return offences(stepEvents(r, 1));
}
function separate(r: Race, A: Car, B: Car) { place(B, A.u - 6, 1, 10); stepEvents(r, 2); }

describe('offence escalation', () => {
  it('warns twice per stop-and-go, and a fresh count after service awards the next stop', () => {
    const r = fresh(); park(r);
    const A = r.cars[2], B = r.cars[3];
    let o = hit(r, A, B);
    expect(o).toHaveLength(1);
    expect(o[0]).toMatchObject({ car: B, other: A, n: 1, cause: 'rear', stop: false });
    expect(A.lapValid).toBe(false); expect(B.lapValid).toBe(false);

    separate(r, A, B); o = hit(r, A, B);
    expect(o[0]).toMatchObject({ n: 2, stop: false });

    separate(r, A, B); o = hit(r, A, B);
    expect(o[0]).toMatchObject({ n: 3, stop: true });
    expect(B.sgOwed).toBe(PEN.stopSeconds);
    const due = B.sgDue;
    expect(due).toBe(r.apprLap(B));
    expect(B.sgDeferred).toBe(false);

    expect(B.offences).toBe(0);
    expect(o[0]).not.toHaveProperty('owed');
    expect(A.offences).toBe(0);

    place(B, T.PEN_S, -1, 0);
    B.mode = 'pitlane'; B.d = T.pitD(T.PEN_S);
    r.pit.grant('box', B);
    r.servePenalty(B, T.PEN_S, PEN.stopSeconds);
    expect(B.sgOwed).toBe(0);
    for (const n of [1, 2, 3]) {
      separate(r, A, B); o = hit(r, A, B);
      expect(o[0]).toMatchObject({ n, stop: n === 3 });
      expect(o[0]).not.toHaveProperty('owed');
    }
    expect(B.offences).toBe(0);
    expect(B.sgOwed).toBe(PEN.stopSeconds);
    expect(B.timePen).toBe(0);
  });

  it('while a stop is owed contacts still count: warnings 1 and 2, then +10 s instead of a second stop (#185)', () => {
    const r = fresh(); park(r);
    const A = r.cars[2], B = r.cars[3];
    for (let i = 0; i < 3; i++) { separate(r, A, B); hit(r, A, B); }
    expect(B.sgOwed).toBe(PEN.stopSeconds);
    const due = B.sgDue;
    let o: ReturnType<typeof hit>;
    for (const n of [1, 2]) {
      separate(r, A, B); o = hit(r, A, B);
      expect(o).toEqual([expect.objectContaining({ car: B, other: A, n, cause: 'rear', stop: false, owed: true })]);
      expect(B).toMatchObject({ offences: n, sgOwed: PEN.stopSeconds, timePen: 0 });
    }
    separate(r, A, B);
    place(A, 40, 1, 10); place(B, 40 - T.CAR_LEN + 0.1, 1, 16);
    const ev = stepEvents(r, 1);
    o = offences(ev);
    expect(o).toEqual([expect.objectContaining({ car: B, n: 3, stop: false, owed: true })]);
    // the owed stop is untouched (no second stop, same deadline), the result takes the fixed time, and the count clears
    expect(B).toMatchObject({ offences: 0, sgOwed: PEN.stopSeconds, sgDue: due, sgDeferred: false, timePen: PEN.timeSeconds, status: 'running' });
    expect(msgs(ev)).not.toContain('msg.sgTimeLate');
    expect(A).toMatchObject({ offences: 0, timePen: 0 });
    // a fourth contact while still owed starts the next count with a warning
    separate(r, A, B); o = hit(r, A, B);
    expect(o).toEqual([expect.objectContaining({ n: 1, stop: false, owed: true })]);
    // the debrief keeps it apart from stops: 3 + 3 + 1 offences, one stop awarded, one owed-stop time penalty
    expect(r.debrief(B.id)).toMatchObject({ offences: 7, stopGos: 1, served: 0, owedTime: 1 });
    expect(r.debrief(A.id)).toMatchObject({ hitBy: 7 });
    expect(r.debrief(A.id)).not.toHaveProperty('owedTime');

    // once the stop is served, the count carries on normally: the strike from while it was owed counts, and the third awards a stop
    place(B, T.PEN_S, -1, 0);
    B.mode = 'pitlane'; B.d = T.pitD(T.PEN_S);
    r.pit.grant('box', B);
    r.servePenalty(B, T.PEN_S, PEN.stopSeconds);
    expect(B).toMatchObject({ sgOwed: 0, offences: 1 });
    for (const n of [2, 3]) {
      separate(r, A, B); o = hit(r, A, B);
      expect(o[0]).toMatchObject({ n, stop: n === 3 });
      expect(o[0]).not.toHaveProperty('owed');
    }
    expect(B).toMatchObject({ offences: 0, sgOwed: PEN.stopSeconds, timePen: PEN.timeSeconds });
  });

  it('counts continuous contact as a single incident', () => {
    const r = fresh(); park(r);
    const A = r.cars[2], B = r.cars[3];
    hit(r, A, B);
    let more = 0;
    for (let i = 0; i < 60; i++) { A.v = 10; B.v = 14; B.u = A.u - T.CAR_LEN + 0.05; more += offences(stepEvents(r, 1)).length; }
    expect(more).toBe(0);
    expect(B.offences).toBe(1);
  });

  it('starts every race with a clean sheet', () => {
    const r = fresh();
    for (const c of r.cars) {
      expect(c).toMatchObject({ offences: 0, sgOwed: 0, timePen: 0, sgDue: 0, sgDeferred: false, fuelReq: false, fuelDue: 0, routeHold: -1, svcBreach: null, status: 'running', dqReason: null });
    }
  });
});

describe('contacts that are not offences', () => {
  it('ignores light contact and keeps the lap valid', () => {
    const r = fresh(); park(r);
    const A = r.cars[1], B = r.cars[2];
    place(A, 40, 1, 10); place(B, 40 - T.CAR_LEN + 0.1, 1, 12);
    expect(offences(stepEvents(r))).toHaveLength(0);
    expect(B.lapValid).toBe(true);
  });
  it('ignores crawling contact', () => {
    const r = fresh(); park(r);
    place(r.cars[1], 40, 1, 1); place(r.cars[2], 40 - T.CAR_LEN + 0.1, 1, 3.5);
    expect(offences(stepEvents(r))).toHaveLength(0);
  });
  it('ignores contact during respawn, pit-exit or start grace', () => {
    const r = fresh(); park(r);
    place(r.cars[1], 40, 1, 10); place(r.cars[2], 40 - T.CAR_LEN + 0.1, 1, 16); r.cars[2].graceT = 1;
    expect(offences(stepEvents(r))).toHaveLength(0);
  });
  it('ignores contact with a car still being re-slotted', () => {
    const r = fresh(); park(r);
    place(r.cars[1], 40, 1, 10); place(r.cars[2], 40 - T.CAR_LEN + 0.1, 1, 16); r.cars[1].recoverT = 0.5;
    expect(offences(stepEvents(r))).toHaveLength(0);
  });
  it('ignores pit-lane shuffles', () => {
    const r = fresh(); park(r);
    const A = r.cars[1], B = r.cars[2];
    place(A, 12, -1, 5); place(B, 12 - T.CAR_LEN + 0.1, -1, 8);
    A.mode = 'pitlane'; B.mode = 'pitlane'; A.d = T.pitD(12); B.d = T.pitD(B.u);
    expect(offences(stepEvents(r))).toHaveLength(0);
  });
  it('never collides cars in different lanes', () => {
    const r = fresh(); park(r);
    place(r.cars[1], 40, 1, 10); place(r.cars[2], 40 - T.CAR_LEN + 0.1, -1, 16);
    expect(offences(stepEvents(r))).toHaveLength(0);
  });
});

describe('attribution', () => {
  it('blames the lane changer for an unsafe cut-in just completed', () => {
    const r = fresh(); park(r);
    const A = r.cars[1], B = r.cars[2];
    place(A, 40, 1, 10); place(B, 40 - T.CAR_LEN + 0.1, 1, 16); A.cutT = PEN.cutInWindow;
    const o = offences(stepEvents(r));
    expect(o).toHaveLength(1);
    expect(o[0]).toMatchObject({ car: A, cause: 'cut' });
    expect(B.offences).toBe(0);
  });
  it('blames the lane changer while the change is still in progress', () => {
    const r = fresh(); park(r);
    const A = r.cars[1], B = r.cars[2];
    place(A, 40, 1, 10); place(B, 40 - T.CAR_LEN + 0.1, 1, 16);
    A.cutT = 0; A.change = { from: -1, to: 1, s0: 30, s1: 37 }; A.laneSide = 0.9;
    const o = offences(stepEvents(r));
    expect(o).toHaveLength(1);
    expect(o[0]).toMatchObject({ car: A, cause: 'cut' });
  });
  it('blames only the rearmost car in a chain collision', () => {
    const r = fresh(); park(r);
    const A = r.cars[1], B = r.cars[2], C = r.cars[3];
    place(A, 40, 1, 10); place(B, 40 - T.CAR_LEN - 0.3, 1, 10); place(C, B.u - T.CAR_LEN + 0.1, 1, 20);
    const blamed: number[] = [];
    for (let i = 0; i < 12; i++) { A.v = Math.min(A.v, 10); blamed.push(...offences(stepEvents(r)).map((e) => e.car.idx)); }
    expect(blamed).toContain(3);
    expect(blamed).not.toContain(2);
    expect(blamed).not.toContain(1);
  });
});

describe('brake-checks (#182)', () => {
  /** One braking contact on Clubman Park's back straight; pass a previous run to repeat it with the same race and cars. */
  function brakingContact(kind: 'straight' | 'corner' | 'traffic' | 'closing', reuse?: { r: Race; front: Car; rear: Car }) {
    const r = reuse?.r ?? fresh();
    const [front, rear, traffic] = reuse ? [reuse.front, reuse.rear, r.cars[2]] : r.cars;
    if (!reuse) { r.cars.length = kind === 'traffic' ? 3 : 2; front.human = true; rear.human = true; }
    const straight = r.T.SEGS[6];
    const position = (kind === 'corner' ? straight.s0 + straight.len - 4 : straight.s0 + 5);
    place(front, position, 1, 14);
    place(rear, position - r.T.CAR_LEN - 0.7, 1, kind === 'closing' ? 18 : 14);
    if (kind === 'traffic') { place(traffic, position + 6, 1, 7); traffic.human = true; }
    r.events.length = 0;
    for (let i = 0; i < 36 && !r.events.some((e) => e.type === 'bump'); i++) {
      r.update(DT, { [front.id]: { up: false, down: true }, [rear.id]: UP });
    }
    const events = [...r.events];
    // pull the cars apart so the next contact is a fresh incident
    // (#216: long enough for the bump cue to re-arm, now that the follower bounces straight off instead of pushing on)
    place(rear, front.u - 12, 1, 0); front.v = 0; stepEvents(r, 20, NONE);
    return { r, front, rear, events };
  }

  it('gives the brake-checker a strike, never the follower', () => {
    const first = brakingContact('straight');
    first.rear.offences = 2;
    const { front, rear, events } = brakingContact('straight', first);
    expect(events.some((e) => e.type === 'bump')).toBe(true);
    expect(offences(events)).toEqual([expect.objectContaining({ car: front, other: rear, cause: 'brake', n: 2, stop: false })]);
    expect(rear).toMatchObject({ offences: 2, sgOwed: 0 });
  });

  it('warns on the first two brake checks and awards a stop-and-go on the third', () => {
    const run = brakingContact('straight');
    const o = [offences(run.events)];
    for (let i = 0; i < 2; i++) o.push(offences(brakingContact('straight', run).events));
    const { front, rear } = run;
    expect(o).toEqual([1, 2, 3].map((n) => [expect.objectContaining({ car: front, other: rear, cause: 'brake', n, stop: n === 3 })]));
    expect(front.sgOwed).toBe(PEN.stopSeconds);
    expect(front.offences).toBe(0);
    expect(rear).toMatchObject({ offences: 0, sgOwed: 0, timePen: 0 });
  });

  it('brake checks while the stop is owed still count: two warnings, then +10 s, never the follower (#185)', () => {
    const run = brakingContact('straight');
    for (let i = 0; i < 2; i++) brakingContact('straight', run);
    expect(run.front.sgOwed).toBe(PEN.stopSeconds);
    const o = [1, 2, 3].map(() => {
      const { events } = brakingContact('straight', run);
      expect(events.some((e) => e.type === 'bump')).toBe(true);
      return offences(events);
    });
    expect(o).toEqual([1, 2, 3].map((n) => [expect.objectContaining({ car: run.front, other: run.rear, cause: 'brake', n, stop: false, owed: true })]));
    expect(run.front).toMatchObject({ sgOwed: PEN.stopSeconds, offences: 0, timePen: PEN.timeSeconds });
    expect(run.rear).toMatchObject({ offences: 0, sgOwed: 0, timePen: 0 });
    expect(run.r.debrief(run.rear.id)).toMatchObject({ offences: 0, hitBy: 0, brakeChecked: 6 });
    expect(run.r.debrief(run.front.id)).toMatchObject({ offences: 6, stopGos: 1, owedTime: 1 });
  });

  it('a third brake check after the last usable entrance becomes the time penalty', () => {
    // a real late-race position, no stubs (#184): on circuit-3 the inside lane has no switch left after its last one before
    // the line, so a car there on the final lap can no longer reach any entrance before the flag, and the straight after
    // that switch is clear enough for a brake check
    const r = fresh('circuit-3');
    r.cars.length = 2;
    const [front, rear] = r.cars;
    front.human = true; rear.human = true;
    const position = 212 + (r.targetLaps - 1) * r.T.L;
    let events: RaceEvent[] = [];
    for (let k = 0; k < 3; k++) {
      for (const c of [front, rear]) { c.crossed = r.targetLaps; c.lapsDone = r.targetLaps - 1; c.sectors = 7; }
      place(front, position, 1, 14);
      place(rear, position - r.T.CAR_LEN - 0.7, 1, 14);
      if (k === 2) expect(r.firstReachableAppr(front)).toBe(r.targetLaps + 1);
      r.events.length = 0;
      for (let i = 0; i < 36 && !r.events.some((e) => e.type === 'bump'); i++) {
        r.update(DT, { [front.id]: { up: false, down: true }, [rear.id]: UP });
      }
      events = [...r.events];
      // (#216: long enough for the bump cue to re-arm, now that the follower bounces straight off instead of pushing on)
    place(rear, front.u - 12, 1, 0); front.v = 0; stepEvents(r, 20, NONE);
    }
    expect(offences(events)).toEqual([expect.objectContaining({ car: front, other: rear, cause: 'brake', n: 3, stop: true })]);
    expect(front).toMatchObject({ sgOwed: 0, timePen: PEN.timeSeconds, offences: 0, status: 'running' });
    expect(msgs(events)).toContain('msg.sgTimeLate');
    expect(rear).toMatchObject({ offences: 0, timePen: 0 });
    // the debriefs (#184): the follower was brake-checked, not hit; the brake-checker's stop was awarded and converted
    expect(r.debrief(rear.id)).toMatchObject({ offences: 0, hitBy: 0, brakeChecked: 3 });
    expect(r.debrief(front.id)).toMatchObject({ offences: 3, stopGos: 1, served: 0, hitBy: 0 });
    expect(r.debrief(front.id)).not.toHaveProperty('brakeChecked');
  });

  it.each(['corner', 'traffic', 'closing'] as const)('uses ordinary rear-end judging with %s', (kind) => {
    const first = brakingContact(kind);
    first.rear.offences = 2;
    const { rear, front, events } = brakingContact(kind, first);
    expect(offences(events)).toEqual([expect.objectContaining({ car: rear, cause: 'rear', n: 3, stop: true })]);
    expect(front.offences).toBe(0);
  });
});

describe('pit entrance reachability', () => {
  it('judges whether the upcoming entrance can still be made', () => {
    const r = fresh(); park(r);
    const B = r.cars[2];
    place(B, T.PIT_IN0 - 3, -1, 15); expect(r.reachablePitEntry(B)).toBe(false);
    place(B, T.PIT_IN0 - 20, -1, 15); expect(r.reachablePitEntry(B)).toBe(true);
    place(B, T.PIT_IN0 - 10, 1, 15); expect(r.reachablePitEntry(B)).toBe(false);
    place(B, T.SWITCHES[0].s0 - 5, 1, 15);
    const expected = T.ahead(B.u, T.SWITCHES[0].s0) + T.SWITCH_LEN + 3 < T.ahead(B.u, T.PIT_IN0);
    expect(r.reachablePitEntry(B)).toBe(expected);
  });
  it('does not count an entrance that was already beyond reach when the penalty was issued', () => {
    const r = fresh(); park(r);
    const A = r.cars[1], B = r.cars[2];
    B.offences = 2; place(A, T.PIT_IN0 - 2, 1, 10); place(B, A.u - T.CAR_LEN + 0.1, 1, 16);
    stepEvents(r);
    // the entrance just ahead is out of reach: the stop is due on the next one, with its deferral still unused
    const k = r.apprLap(B);
    expect(B.sgOwed).toBe(PEN.stopSeconds); expect(B.sgDue).toBe(k + 1); expect(B.sgDeferred).toBe(false);
    B.pitReq = false; B.pitPlan = false; B.sgOwed = 3;
    place(B, T.PIT_IN0 - 0.5, 1, 10); stepEvents(r, 6);
    expect(B.sgDue).toBe(k + 1); expect(B.sgDeferred).toBe(false); expect(B.sgOwed).toBe(3);
  });
  it('after reversing back short of a passed entrance, the stop is due on the next entrance it can physically make', () => {
    const r = fresh(); park(r);
    const A = r.cars[1], B = r.cars[2];
    const e3 = T.PIT_IN0 + 3 * T.L;                                        // the entrance on lap 3
    // B has been past it (now heading for approach 4), then reversed to just short of it: lap 4's entrance is a lap away
    B.offences = 2; place(A, e3 - 2, 1, 10); place(B, A.u - T.CAR_LEN + 0.1, 1, 16); B.hiU = e3 + 5;
    expect(r.apprLap(B)).toBe(4); expect(r.reachablePitEntry(B)).toBe(false);
    stepEvents(r);
    expect(B.sgOwed).toBe(PEN.stopSeconds); expect([B.sgDue, B.sgDeferred]).toEqual([4, false]);
  });
  it('reversing far enough back to reach a passed entrance again never brings that approach back', () => {
    const r = fresh(); park(r);
    const A = r.cars[1], B = r.cars[2];
    const e3 = T.PIT_IN0 + 3 * T.L;
    B.offences = 2; place(A, e3 - 30, -1, 10); place(B, A.u - T.CAR_LEN + 0.1, -1, 16); B.hiU = e3 + 5;
    expect(r.reachablePitEntry(B)).toBe(true);
    stepEvents(r);
    expect(B.sgOwed).toBe(PEN.stopSeconds); expect([B.sgDue, B.sgDeferred]).toEqual([4, false]);
  });
});

describe('stop-and-go deadline', () => {
  it('a missed due lap uses the one deferral, the next latches the breach once, and later service settles only the stop', () => {
    const r = fresh(); park(r);
    const B = r.cars[2];
    B.human = true; B.pitPlan = false;
    B.sgOwed = 3; B.sgDue = 4; B.sgDeferred = false;
    // the line ending lap 3 is not the deadline
    let ev = crossLine(r, B, 3, 1);
    expect([B.sgDue, B.sgDeferred, B.svcBreach]).toEqual([4, false, null]);
    // the line ending lap 4 is: one more lap, once
    ev = crossLine(r, B, 4, 1);
    expect([B.sgDue, B.sgDeferred, B.svcBreach]).toEqual([5, true, null]);
    expect(msgs(ev)).toContain('msg.sgLastLap');
    // the line ending lap 5 latches the breach, shown at once, with no time penalty
    ev = crossLine(r, B, 5, 1);
    expect(B.svcBreach).toBe('stopGo');
    expect(ev.filter((e) => e.type === 'breach')).toHaveLength(1);
    expect(msgs(ev)).toContain('msg.breachSg');
    expect(B.sgOwed).toBe(3); expect(B.timePen).toBe(0); expect(B.finished).toBe(false);
    // no more grace laps, no repeat
    ev = crossLine(r, B, 6, 1);
    expect(ev.some((e) => e.type === 'breach')).toBe(false);
    expect(B.svcBreach).toBe('stopGo');
    // serving afterwards settles the stop, never the breach
    B.mode = 'pitlane'; B.u = T.PEN_S + 7 * T.L; B.hiU = B.u; B.d = T.pitD(B.u); B.v = 0;
    ev = stepEvents(r, 200);
    expect(B.sgOwed).toBe(0); expect(B.svcBreach).toBe('stopGo');
  });
});

describe('serving in the penalty box', () => {
  it('counts only a continuous stationary stop inside the box and suspends refuelling', () => {
    const r = fresh(); park(r);
    const B = r.cars[2]; B.human = true;
    B.sgOwed = 3; B.sgDue = 2; B.mode = 'pitlane'; B.u = T.PEN_S - 0.2; B.d = T.pitD(B.u); B.v = 0; B.fuel = 0.4;
    let ev = stepEvents(r, 90);
    expect(B.sgServing).toBe(true);
    expect(B.sgServed).toBeGreaterThan(1.4); expect(B.sgServed).toBeLessThan(1.6);
    expect(B.sgOwed).toBe(3);
    expect(ev.some((e) => e.type === 'served')).toBe(false);
    expect(B.fuel).toBe(0.4);

    B.v = 1; ev = stepEvents(r, 1);
    expect(B.sgServed).toBe(0); expect(B.sgServing).toBe(false); expect(msgs(ev)).toContain('msg.penReset');

    B.v = 0; B.u = T.PEN_S + 0.3; ev = stepEvents(r, 185);
    expect(B.sgOwed).toBe(0);
    expect(ev.some((e) => e.type === 'served')).toBe(true);
    expect(msgs(ev)).toContain('msg.penServed');

    B.sgOwed = 3; B.u = T.PEN_S + T.PEN_HALF + 0.5; B.v = 0; stepEvents(r, 60);
    expect(B.sgServed).toBe(0); expect(B.sgOwed).toBe(3);
  });
});

describe('unserved at the flag', () => {
  it('disqualifies once, ranks below a later classified finisher and adds no time penalty', () => {
    const r = fresh(); park(r);
    const A = r.cars[1], B = r.cars[2];
    for (const c of [A, B]) { c.crossed = LAPS; c.lapsDone = LAPS - 1; c.lapStartT = 0; c.sectors = 7; }
    B.timePen = 2; // an unrelated penalty already applied stays
    B.sgOwed = 3; B.sgDue = LAPS + 1;
    const uF = T.FINISH_S + LAPS * T.L;
    place(B, uF - 0.5, 1, 15); place(A, uF - 0.5 - 15 * 3, -1, 15);
    const ev = [];
    for (let i = 0; i < 60 * 4; i++) { ev.push(...stepEvents(r)); A.v = 15; }
    expect(A.status).toBe('finished'); expect(B.status).toBe('dq');
    expect(B.dqReason).toBe('stopGo'); expect(B.finished).toBe(true);
    expect(B.timePen).toBe(2);
    expect(ev.filter((e) => e.type === 'dq')).toHaveLength(1);
    expect(ev.some((e) => e.type === 'finish' && e.car === B)).toBe(false);
    const fin = ev.filter((e): e is Extract<typeof e, { type: 'finish' }> => e.type === 'finish');
    expect(fin.find((e) => e.car === A)?.pos).toBe(1);
    const order = r.order();
    expect(order[0]).toBe(A); expect(order[order.length - 1]).toBe(B);
    const row = r.results().find((x) => x.car === B)!;
    expect(row.status).toBe('dq'); expect(Number.isNaN(row.time)).toBe(true); expect(row.est).toBe(false);
    expect(r.results()[0]).toMatchObject({ car: A, status: 'finished', est: false });
  });
});

describe('AI compliance', () => {
  it('enters the pits, stands still in the box for the full stop and rejoins', () => {
    const r = fresh();
    me(r).human = true;
    const B = r.cars[2];
    for (const c of r.cars) place(c, T.FINISH_S + 30 + c.idx * 3, c.idx % 2 ? 1 : -1, 12);
    B.offences = 2; B.sgOwed = 3; B.sgDue = r.apprLap(B) + (r.reachablePitEntry(B) ? 0 : 1);
    let served = false, enteredPit = false, inBox = false, maxVServing = 0, t = 0;
    while (t < 120 && !served) {
      for (const e of stepEvents(r, 1, UP)) if (e.type === 'served' && e.car === B) served = true;
      if (B.mode === 'pitlane') enteredPit = true;
      if (B.sgServing) { inBox = Math.abs(T.gapS(r.s(B), T.PEN_S)) < T.PEN_HALF; maxVServing = Math.max(maxVServing, B.v); }
      t += DT;
    }
    expect(served).toBe(true); expect(enteredPit).toBe(true); expect(inBox).toBe(true);
    expect(maxVServing).toBeLessThan(0.05);
    expect(B.timePen).toBe(0);
    for (let i = 0; i < 60 * 8; i++) stepEvents(r, 1, UP);
    expect(B.mode).toBe('race'); expect(B.v).toBeGreaterThan(5);
  });
});

describe('player penalty', () => {
  it('arms the pit request and refuses to cancel it while a stop is outstanding', () => {
    const r = fresh(); park(r);
    const P = me(r); P.human = true; const A = r.cars[1];
    P.offences = 2; place(A, 60, 1, 10); place(P, 60 - T.CAR_LEN + 0.1, 1, 16);
    const ev = stepEvents(r);
    expect(P.sgOwed).toBe(3); expect(P.pitReq).toBe(true);
    expect(ev.some((e) => e.type === 'offence' && e.car === P && e.stop)).toBe(true);
    r.requestPit(me(r).id);
    expect(P.pitReq).toBe(true);
    expect(msgs(r.events)).toContain('msg.pitRequired');
  });
});
