// Optional race rules (#212): stop-and-go penalties and fuel, each on or off, in every combination. Contact with penalties
// off, a tank with fuel off, Pit, the AI's fuel plan, a stop-and-go served with fuel off, a fuel stop made with penalties
// off, and the rules carried by the snapshot to an online mirror. docs/penalties.md, docs/fuel-laps.md.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as T from '../src/track';
import { PEN, Race, type Car, type Input, type RaceEvent } from '../src/race';
import { DEFAULT_RULES, RULE_IDS, isDefaultRules, rulesOr, type RaceRules } from '../src/raceRules';
import { mirrorRace } from '../src/net/mirror';
import { SnapDecoder, SnapEncoder } from '../src/net/snapwire';
import { DT, NONE, UP, all, fresh, me, msgs, offences, park, place, seedRandom, stepEvents } from './helpers';

beforeEach(() => seedRandom(23));
afterEach(() => vi.restoreAllMocks());

const LAP = 3;
const COMBOS: RaceRules[] = [{ stopGo: true, fuel: true }, { stopGo: false, fuel: true }, { stopGo: true, fuel: false }, { stopGo: false, fuel: false }];
const name = (r: RaceRules): string => `stop-and-go ${r.stopGo ? 'on' : 'off'}, fuel ${r.fuel ? 'on' : 'off'}`;

/** Car 0 the player, one AI rival kept aside for awarding offences, every car on lap LAP. */
function setup(rules: Partial<RaceRules>): { r: Race; P: Car; rival: Car } {
  const r = fresh('circuit-1', { rules });
  const rival = r.cars[r.cars.length - 1];
  r.cars.splice(1);
  r.cars[0].human = true;
  for (const c of r.cars) { c.crossed = LAP; c.lapsDone = LAP - 1; c.sectors = 0; }
  return { r, P: r.cars[0], rival };
}
function approach(r: Race, c: Car, before: number, v = 14): void {
  place(c, LAP * T.L + T.PIT_IN0 - before, -1, v);
  c.crossed = LAP; c.lapsDone = LAP - 1; c.revMark = null;
  r.squeezeQ.length = 0;
}
function run(r: Race, input: Input, sec: number, stop: () => boolean): { msgs: string[]; fuelUp: boolean } {
  const out = { msgs: [] as string[], fuelUp: false };
  const P = me(r);
  for (let t = 0; t < sec; t += DT) {
    const f = P.fuel;
    r.update(DT, all(r, input));
    out.msgs.push(...msgs(r.events)); r.events.length = 0;
    if (P.fuel > f + 1e-9) out.fuelUp = true;
    if (stop()) break;
  }
  return out;
}
/** A rear-end: A at 10 m/s, B closing at 16 m/s from just behind, one step. */
function hit(r: Race, A: Car, B: Car, u = 40): RaceEvent[] {
  place(A, u, 1, 10); place(B, u - T.CAR_LEN + 0.1, 1, 16);
  return stepEvents(r, 1);
}
function separate(r: Race, A: Car, B: Car): void { place(B, A.u - 6, 1, 10); stepEvents(r, 2); }

describe('the rules value', () => {
  it('both on by default; a rule is off only when exactly false; a malformed value is the default', () => {
    expect(DEFAULT_RULES).toEqual({ stopGo: true, fuel: true });
    expect(RULE_IDS).toEqual(['stopGo', 'fuel']);
    for (const x of [undefined, null, 7, 'off', [], {}, { stopGo: 0, fuel: 'false' }]) expect(rulesOr(x)).toEqual(DEFAULT_RULES);
    expect(rulesOr({ stopGo: false })).toEqual({ stopGo: false, fuel: true });
    expect(rulesOr({ fuel: false, extra: 1 })).toEqual({ stopGo: true, fuel: false });
    expect(isDefaultRules(DEFAULT_RULES)).toBe(true);
    expect(isDefaultRules(rulesOr({ fuel: false }))).toBe(false);
    expect(new Race().rules).toEqual(DEFAULT_RULES);
    expect(new Race({ rules: { stopGo: false } }).rules).toEqual({ stopGo: false, fuel: true });
  });
});

describe('stop-and-go penalties off', () => {
  it('contact moves the cars exactly as with penalties on and voids both laps, but is never judged', () => {
    const on = fresh('circuit-1'); park(on);
    seedRandom(23);
    const off = fresh('circuit-1', { rules: { stopGo: false } }); park(off);
    const [A1, B1] = [on.cars[2], on.cars[3]], [A2, B2] = [off.cars[2], off.cars[3]];
    const evOn = hit(on, A1, B1), evOff = hit(off, A2, B2);
    expect(offences(evOn)).toHaveLength(1);
    expect(offences(evOff)).toHaveLength(0);
    // the same push: positions and speeds after the contact are the same in both races
    expect([A2.u, A2.v, B2.u, B2.v]).toEqual([A1.u, A1.v, B1.u, B1.v]);
    expect([A2.lapValid, B2.lapValid]).toEqual([false, false]);
  });

  it('three, six, ten contacts: no warning, no stop-and-go, no time penalty, for anyone', () => {
    const r = fresh('circuit-1', { rules: { stopGo: false } }); park(r);
    const A = r.cars[2], B = r.cars[3];
    const ev: RaceEvent[] = [];
    for (let k = 0; k < 10; k++) { ev.push(...hit(r, A, B)); separate(r, A, B); }
    expect(offences(ev)).toEqual([]);
    for (const c of r.cars) expect([c.offences, c.sgOwed, c.timePen, c.svcBreach]).toEqual([0, 0, 0, null]);
    expect(msgs(ev).filter((m) => m.startsWith('msg.sg') || m.startsWith('pen.'))).toEqual([]);
  });
});

describe('fuel off', () => {
  it('a whole race: no car burns fuel or stops for it, and the race is classified as usual', () => {
    const roster = [0, 1, 2, 3].map((slot) => ({ id: `ai${slot}`, control: 'ai' as const, slot }));
    const r = new Race({ roster, seed: 11, length: 'endurance', rules: { fuel: false } });
    let t = 0;
    while (r.phase !== 'done' && t < 3000) { r.update(DT, {}); r.events.length = 0; t += DT; for (const c of r.cars) expect(c.fuel).toBe(1); }
    expect(r.phase).toBe('done');
    expect(r.final!.every((s) => s.status === 'finished' && s.pitStops === 0)).toBe(true);
    // the control: the same field with fuel on must stop at Endurance length
    const ref = new Race({ roster, seed: 11, length: 'endurance' });
    t = 0;
    while (ref.phase !== 'done' && t < 3000) { ref.update(DT, {}); ref.events.length = 0; t += DT; }
    expect(ref.final!.some((s) => s.pitStops > 0)).toBe(true);
  });

  it('Pit asks for no fuel stop and says so; the low-fuel warning never comes', () => {
    const { r, P } = setup({ fuel: false });
    approach(r, P, 300, 20);
    r.requestPit(P.id);
    expect([P.pitReq, P.fuelReq, P.fuelDue]).toEqual([false, false, 0]);
    expect(msgs(r.events)).toEqual(['msg.pitNoFuel']);
    r.events.length = 0;
    // Defer has nothing to put back
    expect(r.deferBlock(P)).not.toBe(null);
    const tr = run(r, UP, 40, () => false);
    expect(P.fuel).toBe(1);
    expect(tr.msgs).not.toContain('msg.lowFuel');
    expect(P.pitStops).toBe(0);
  });
});

describe('every combination', () => {
  for (const rules of COMBOS) {
    it(`${name(rules)}: contact, Pit and the tank behave as the rules say`, () => {
      const { r, P, rival } = setup(rules);
      r.cars.push(rival); rival.human = false;
      park(r);
      const ev: RaceEvent[] = [];
      for (let k = 0; k < 3; k++) { ev.push(...hit(r, rival, P)); separate(r, rival, P); }
      expect(offences(ev).length).toBe(rules.stopGo ? 3 : 0);
      expect(P.sgOwed).toBe(rules.stopGo ? PEN.stopSeconds : 0);
      r.cars.splice(1);
      approach(r, P, 400, 20);
      r.events.length = 0;
      r.requestPit(P.id);
      // a fuel request only when fuel is on; an owed stop-and-go is routed either way
      expect(P.fuelReq).toBe(rules.fuel);
      expect(P.pitReq).toBe(rules.fuel || rules.stopGo);
      const f = P.fuel;
      run(r, UP, 3, () => false);
      if (rules.fuel) expect(P.fuel).toBeLessThan(f); else expect(P.fuel).toBe(1);
    });
  }

  it('fuel off, penalties on: the stop-and-go is served in the box, and the car leaves with no bay visit and a full tank', () => {
    const { r, P, rival } = setup({ fuel: false });
    approach(r, P, 60);
    P.offences = 2; r.offence(P, rival, 'rear'); r.events.length = 0;
    expect(P.sgOwed).toBe(PEN.stopSeconds);
    r.requestPit(P.id);
    expect(P.fuelReq).toBe(false);
    expect(msgs(r.events)).toEqual(['msg.pitRequired']);
    let boxed = false;
    const tr = run(r, UP, 60, () => { if (P.sgServing) boxed = true; return P.sgOwed === 0 && P.mode === 'race'; });
    expect(boxed).toBe(true);
    expect([P.sgOwed, P.mode, P.pitFuel, P.status]).toEqual([0, 'race', false, 'running']);
    expect(P.fuel).toBe(1);
    expect(tr.fuelUp).toBe(false);
  });

  it('penalties off, fuel on: Pit makes a fuel stop in the car\'s own bay', () => {
    const { r, P } = setup({ stopGo: false });
    approach(r, P, 80);
    P.fuel = 0.4;
    r.requestPit(P.id);
    expect([P.pitReq, P.fuelReq]).toEqual([true, true]);
    run(r, UP, 40, () => P.mode === 'service');
    expect([P.mode, P.bay]).toEqual(['service', P.bayHome]);
    const tr = run(r, NONE, 8, () => P.fuel >= 0.99);
    expect(tr.fuelUp).toBe(true);
    expect(P.fuel).toBeGreaterThan(0.9);
    expect([P.sgOwed, P.timePen]).toEqual([0, 0]);
  });
});

describe('online: the rules travel with the race', () => {
  it('a race with both on keeps its snapshot as it was; one with a rule off carries it to the mirror, through the wire', () => {
    const roster = [{ id: 'h', control: 'human' as const, slot: 0 }, { id: 'a', control: 'ai' as const, slot: 1 }];
    expect(new Race({ roster }).snapshot()).not.toHaveProperty('rules');
    for (const rules of COMBOS.slice(1)) {
      const r = new Race({ roster, rules, seed: 3 });
      for (let k = 0; k < 30; k++) r.update(DT, { h: NONE });
      const snap = r.snapshot();
      expect(snap.rules).toEqual(rules);
      expect(mirrorRace(snap).rules).toEqual(rules);
      const enc = new SnapEncoder('race-1'), dec = new SnapDecoder();
      const key = enc.next(snap, 1, 0);
      r.update(DT, { h: NONE });
      const delta = enc.next(r.snapshot(), 2, 50);
      expect(key.snap.rules).toEqual(rules);
      expect(delta.snap).not.toHaveProperty('rules');
      const got = [dec.decode({ ...key, tick: 1 }), dec.decode({ ...delta, tick: 2 })];
      for (const g of got) expect(g?.rules).toEqual(rules);
    }
  });
});

describe('a connected championship keeps its rules', () => {
  it('the rules chosen when it starts are kept for every later round; a new championship takes the rules chosen then', async () => {
    const { memStorage } = await import('./helpers');
    vi.stubGlobal('localStorage', memStorage());
    const { champRules } = await import('../src/menu/online');
    expect(champRules('c1', { stopGo: true, fuel: false })).toEqual({ stopGo: true, fuel: false });
    expect(champRules('c1', { stopGo: false, fuel: true })).toEqual({ stopGo: true, fuel: false });
    expect(champRules('c2', { stopGo: false, fuel: true })).toEqual({ stopGo: false, fuel: true });
    vi.unstubAllGlobals();
  });
});
