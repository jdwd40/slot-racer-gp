// Initials, leaderboards, ghosts and championship persistence (localStorage replaced by a double).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as T from '../src/track';
import * as R from '../src/records';
import { memStorage } from './helpers';

beforeEach(() => { vi.stubGlobal('localStorage', memStorage()); T.setTrack('circuit-1'); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('initials', () => {
  it('normalises to up to three upper-case characters with "Annon" as the default', () => {
    expect(R.ANON).toBe('Annon');
    expect(R.normaliseInitials('')).toBe('Annon');
    expect(R.normaliseInitials('   ')).toBe('Annon');
    expect(R.normaliseInitials(' ab ')).toBe('AB');
    expect(R.normaliseInitials('abcd')).toBe('ABC');
  });
  it('round-trips through storage', () => {
    R.saveInitialsRaw(' jd ');
    expect(R.savedInitialsRaw()).toBe('jd');
    expect(R.currentInitials()).toBe('JD');
    expect(localStorage.getItem('srgp.initials')).toBe('"jd"');
  });
  it('falls back to Annon when nothing is stored', () => {
    expect(R.currentInitials()).toBe('Annon');
  });
});

describe('leaderboards', () => {
  it('keeps the ten fastest laps sorted ascending and reports whether a lap made the board', () => {
    const times = [52000, 48000, 60000, 45000, 47000, 49000, 51000, 53000, 55000, 57000, 59000, 46000];
    const made: boolean[] = [];
    for (const ms of times) made.push(R.submitLap('race', 'circuit-1', 'JD', 'sunburst', ms) !== null);
    const b = R.board('race', 'circuit-1');
    expect(b).toHaveLength(10);
    expect(b.map((x) => x.ms)).toEqual([45000, 46000, 47000, 48000, 49000, 51000, 52000, 53000, 55000, 57000]);
    expect(made[2]).toBe(true);   // 60000 made the board while it had room
    expect(made[10]).toBe(true);  // 59000 displaced 60000
    expect(made[11]).toBe(true);  // 46000 displaced 59000
    expect(R.submitLap('race', 'circuit-1', 'JD', 'sunburst', 61000)).toBeNull(); // slower than the tenth
    expect(R.board('race', 'circuit-1')).toHaveLength(10);
    expect(b.every((x) => x.initials === 'JD' && x.car === 'sunburst')).toBe(true);
  });
  it('keeps practice and race boards and circuits separate', () => {
    R.submitLap('practice', 'circuit-1', 'AB', 'blaze', 40000);
    R.submitLap('race', 'circuit-2', 'CD', 'frost', 41000);
    expect(R.board('race', 'circuit-1')).toHaveLength(0);
    expect(R.board('practice', 'circuit-1')[0].initials).toBe('AB');
    expect(R.board('race', 'circuit-2')[0].initials).toBe('CD');
    expect(localStorage.getItem('srgp.lb.practice.circuit-1')).not.toBeNull();
  });
  it('drops malformed stored rows', () => {
    localStorage.setItem('srgp.lb.race.circuit-1', JSON.stringify([{ id: 'a', initials: 'X', car: 'blaze', ms: 0, at: 1 }, null, { id: 'b', initials: 'Y', car: 'blaze', ms: 50000, at: 1 }, { id: 'c' }]));
    expect(R.board('race', 'circuit-1').map((x) => x.id)).toEqual(['b']);
  });
  it('formats lap times to the millisecond', () => {
    expect(R.fmtMs(65432)).toBe('1:05.432');
    expect(R.fmtMs(0)).toBe('–:––.–––');
  });
});

describe('ghosts', () => {
  const data: R.GhostData = { v: R.GHOST_VERSION, track: 'circuit-1', car: 'sunburst', initials: 'JD', L: +T.L.toFixed(3), ms: 42000, s: Array.from({ length: 16 }, (_, i) => i) };
  it('saves and loads a ghost for the same circuit, car and initials', () => {
    R.saveGhost(data);
    expect(R.loadGhost('circuit-1', 'sunburst', 'JD')).toEqual(data);
    expect(R.loadGhost('circuit-1', 'blaze', 'JD')).toBeNull();
    expect(R.loadGhost('circuit-1', 'sunburst', 'XX')).toBeNull();
  });
  it('rejects a ghost recorded on a different version or lap length', () => {
    R.saveGhost({ ...data, v: R.GHOST_VERSION + 1 });
    expect(R.loadGhost('circuit-1', 'sunburst', 'JD')).toBeNull();
    R.saveGhost({ ...data, L: data.L + 1 });
    expect(R.loadGhost('circuit-1', 'sunburst', 'JD')).toBeNull();
    R.saveGhost(data); R.clearGhost('circuit-1', 'sunburst', 'JD');
    expect(R.loadGhost('circuit-1', 'sunburst', 'JD')).toBeNull();
  });
});

describe('championship', () => {
  it('persists progress under srgp.champ and reports completion', () => {
    expect(R.loadChamp()).toBeNull();
    const c = R.newChamp('blaze', 'JD');
    expect(R.loadChamp()).toEqual(c);
    expect(R.champDone(c)).toBe(false);
    for (const track of R.CHAMP_TRACKS) c.rounds.push({ track, order: [] });
    R.saveChamp(c);
    expect(R.champDone(R.loadChamp()!)).toBe(true);
    R.clearChamp();
    expect(R.loadChamp()).toBeNull();
    expect(R.CHAMP_TRACKS).toHaveLength(4);
    expect(R.CHAMP_POINTS).toEqual([10, 6, 4, 2]);
  });
  it('awards points by finishing position and gives DNFs nothing', () => {
    const c = R.newChamp('blaze', 'JD');
    c.rounds.push({ track: 'circuit-1', order: [{ idx: 2, dnf: false, time: 1 }, { idx: 0, dnf: false, time: 2 }, { idx: 1, dnf: false, time: 3 }, { idx: 3, dnf: true, time: 0 }] });
    const st = R.standings(c, 4);
    expect(st.map((s) => [s.idx, s.points])).toEqual([[2, 10], [0, 6], [1, 4], [3, 0]]);
    expect(st[0].wins).toBe(1); expect(st[1].seconds).toBe(1);
  });
  it('loads a save written before disqualifications existed and scores it exactly as before', () => {
    // a stored v1 championship has no dq fields: it must load, continue and keep its points
    const old = { v: 1, car: 'frost', initials: 'JD', startedAt: 1, rounds: [{ track: 'circuit-1', order: [{ idx: 1, dnf: false, time: 260.1 }, { idx: 0, dnf: false, time: 262 }, { idx: 2, dnf: false, time: 270 }, { idx: 3, dnf: true, time: 0 }] }] };
    localStorage.setItem('srgp.champ', JSON.stringify(old));
    localStorage.setItem('srgp.lb.race.circuit-1', JSON.stringify([{ id: 'a', initials: 'JD', car: 'frost', ms: 19000, at: 1 }]));
    const c = R.loadChamp()!;
    // #132: a save from before race-length presets loads as a Standard championship (the length it was raced at)
    // #133: ...and as a Balanced one (the handling it was raced with)
    expect(c).toEqual({ ...old, length: 'standard', setup: 'balanced', rules: { stopGo: true, fuel: true } });
    expect(R.standings(c, 4).map((x) => [x.idx, x.points])).toEqual([[1, 10], [0, 6], [2, 4], [3, 0]]);
    expect(R.roundPoints(c.rounds[0], 1)).toBe(6);
    // a new round with a DQ is added beside it, and the old round is untouched
    c.rounds.push(R.roundRecord('circuit-2', [
      { car: { idx: 2 }, status: 'finished', time: 250.04 }, { car: { idx: 1 }, status: 'finished', time: 251 },
      { car: { idx: 3 }, status: 'finished', time: 252 }, { car: { idx: 0 }, status: 'dq', time: NaN },
    ]));
    R.saveChamp(c);
    const back = R.loadChamp()!;
    expect(back.rounds[0]).toEqual(old.rounds[0]);
    expect(back.rounds[1].order[3]).toEqual({ idx: 0, dnf: false, dq: true, time: 0 });
    expect(back.rounds[1].order[0].time).toBe(250);
    expect(R.standings(back, 4).find((x) => x.idx === 0)).toMatchObject({ points: 6, lastPos: 99 });
    expect(R.board('race', 'circuit-1')).toHaveLength(1);
  });
  it('never gives a DQ or DNF a scoring place, wherever it sits in the order', () => {
    const c = R.newChamp('blaze', 'JD');
    c.rounds.push({ track: 'circuit-1', order: [{ idx: 0, dnf: false, dq: true, time: 0 }, { idx: 1, dnf: false, time: 1 }, { idx: 2, dnf: true, time: 0 }, { idx: 3, dnf: false, time: 2 }] });
    const pts = Object.fromEntries(R.standings(c, 4).map((x) => [x.idx, x.points]));
    expect(pts[0]).toBe(0); expect(pts[2]).toBe(0);
  });
  it('breaks ties on wins, then second places, then the last round position', () => {
    const c = R.newChamp('blaze', 'JD');
    // round 1: 0 wins, 1 second; round 2: 1 wins, 0 second -> both 16 points, one win each, one second each
    c.rounds.push({ track: 'circuit-1', order: [{ idx: 0, dnf: false, time: 1 }, { idx: 1, dnf: false, time: 2 }, { idx: 2, dnf: false, time: 3 }, { idx: 3, dnf: false, time: 4 }] });
    c.rounds.push({ track: 'circuit-2', order: [{ idx: 1, dnf: false, time: 1 }, { idx: 0, dnf: false, time: 2 }, { idx: 3, dnf: false, time: 3 }, { idx: 2, dnf: false, time: 4 }] });
    let st = R.standings(c, 4);
    expect(st[0].idx).toBe(1); // last-round position decides
    expect(st[1].idx).toBe(0);
    // round 3: 2 wins, 3 second, 0 third, 1 fourth -> 0:20, 1:18, 2:16, 3:12
    c.rounds.push({ track: 'circuit-4', order: [{ idx: 2, dnf: false, time: 1 }, { idx: 3, dnf: false, time: 2 }, { idx: 0, dnf: false, time: 3 }, { idx: 1, dnf: false, time: 4 }] });
    st = R.standings(c, 4);
    expect(st.map((s) => s.idx)).toEqual([0, 1, 2, 3]);
    expect(st.map((s) => s.points)).toEqual([20, 18, 16, 12]);
    // equal points and wins: more second places rank higher
    const d = R.newChamp('blaze', 'JD');
    d.rounds.push({ track: 'circuit-1', order: [{ idx: 0, dnf: false, time: 1 }, { idx: 1, dnf: false, time: 2 }, { idx: 2, dnf: false, time: 3 }, { idx: 3, dnf: false, time: 4 }] });
    d.rounds.push({ track: 'circuit-2', order: [{ idx: 1, dnf: false, time: 1 }, { idx: 2, dnf: false, time: 2 }, { idx: 0, dnf: false, time: 3 }, { idx: 3, dnf: false, time: 4 }] });
    d.rounds.push({ track: 'circuit-4', order: [{ idx: 2, dnf: false, time: 1 }, { idx: 0, dnf: false, time: 2 }, { idx: 1, dnf: false, time: 3 }, { idx: 3, dnf: false, time: 4 }] });
    // 0: 10+4+6=20 (1 win, 1 second); 1: 6+10+4=20 (1 win, 1 second); 2: 4+6+10=20 (1 win, 1 second) -> last round decides: 2, 0, 1
    expect(R.standings(d, 4).map((s) => s.idx)).toEqual([2, 0, 1, 3]);
  });
});

describe('race length (#132)', () => {
  it('the chosen length is remembered; nothing stored, an unknown value or broken storage reads as Standard', () => {
    expect(R.savedLength()).toBe('standard');
    R.saveLength('endurance');
    expect(R.savedLength()).toBe('endurance');
    expect(localStorage.getItem('srgp.raceLength')).toBe('"endurance"');
    R.saveLength('marathon' as never);
    expect(R.savedLength()).toBe('endurance');
    localStorage.setItem('srgp.raceLength', '"marathon"');
    expect(R.savedLength()).toBe('standard');
    localStorage.setItem('srgp.raceLength', '{not json');
    expect(R.savedLength()).toBe('standard');
    const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, removeItem: () => { throw new Error('denied'); } };
    vi.stubGlobal('localStorage', broken);
    expect(() => R.saveLength('sprint')).not.toThrow();
    expect(R.savedLength()).toBe('standard');
  });

  it('a championship keeps the length it was started with through save and resume; an old save is Standard', () => {
    const c = R.newChamp('blaze', 'JD', 'sprint');
    expect(c.length).toBe('sprint');
    c.rounds.push(R.roundRecord('circuit-1', [{ car: { idx: 0 }, status: 'finished', time: 80 }]));
    R.saveChamp(c);
    R.saveLength('endurance');   // a later change of the setting never reaches a championship under way
    expect(R.loadChamp()).toMatchObject({ length: 'sprint', rounds: [{ track: 'circuit-1' }] });
    expect(R.newChamp('blaze', 'JD').length).toBe('standard');
    expect(R.newChamp('blaze', 'JD', 'x' as never).length).toBe('standard');
    localStorage.setItem('srgp.champ', JSON.stringify({ v: 1, car: 'frost', initials: 'JD', startedAt: 1, rounds: [], length: 'marathon' }));
    expect(R.loadChamp()!.length).toBe('standard');
  });
});

describe('race rules defaults (#215)', () => {
  it('a fresh offline setup has both rules off; online rooms keep both on; each is remembered on its own', () => {
    expect(R.savedRules()).toEqual({ stopGo: false, fuel: false });
    expect(R.savedNetRules()).toEqual({ stopGo: true, fuel: true });
    // switching one offline rule on leaves the other off and leaves the online rules alone
    R.saveRules({ stopGo: true, fuel: false });
    expect(R.savedRules()).toEqual({ stopGo: true, fuel: false });
    R.saveRules({ stopGo: false, fuel: true });
    expect(R.savedRules()).toEqual({ stopGo: false, fuel: true });
    expect(R.savedNetRules()).toEqual({ stopGo: true, fuel: true });
    // a choice made online (stored where #212 kept every choice) does not change the offline default
    R.saveNetRules({ stopGo: false, fuel: true });
    localStorage.removeItem('srgp.offlineRules');
    expect(R.savedRules()).toEqual({ stopGo: false, fuel: false });
    expect(R.savedNetRules()).toEqual({ stopGo: false, fuel: true });
  });
  it('a championship started with the offline defaults races every round with both off', () => {
    const c = R.newChamp('blaze', 'JD', 'standard', 'balanced', R.savedRules());
    R.saveChamp(c);
    expect(R.loadChamp()!.rules).toEqual({ stopGo: false, fuel: false });
  });
});
