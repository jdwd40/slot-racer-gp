// #173: looping audio (motors, squeal, refuel, crowd) is silent off the race screen, and a backgrounded page suspends the
// context. A fake AudioContext whose params jump straight to their target stands in for Web Audio.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindPageAudio, Sfx } from '../src/audio';

class FakeParam {
  value: number;
  constructor(v = 0) { this.value = v; }
  setTargetAtTime(v: number): void { this.value = v; }
  setValueAtTime(v: number): void { this.value = v; }
  exponentialRampToValueAtTime(v: number): void { this.value = v; }
  cancelScheduledValues(): void { /* nothing scheduled in the fake */ }
}
class FakeNode {
  gain = new FakeParam(1); frequency = new FakeParam(440); Q = new FakeParam(1);
  type = ''; buffer: unknown = null; loop = false; loopStart = 0;
  connect(): void { /* graph not modelled */ }
  start(): void { /* no-op */ }
  stop(): void { /* no-op */ }
}
class FakeCtx {
  static last: FakeCtx | null = null;
  state: string = 'running';
  currentTime = 1;
  sampleRate = 100;
  destination = new FakeNode();
  resumes = 0; suspends = 0;
  constructor() { FakeCtx.last = this; }
  createGain(): FakeNode { return new FakeNode(); }
  createOscillator(): FakeNode { return new FakeNode(); }
  createBiquadFilter(): FakeNode { return new FakeNode(); }
  createBufferSource(): FakeNode { return new FakeNode(); }
  createDynamicsCompressor(): FakeNode { return new FakeNode(); }
  createBuffer(_c: number, len: number): { getChannelData: () => Float32Array } { const d = new Float32Array(len); return { getChannelData: () => d }; }
  resume(): Promise<void> { this.resumes++; this.state = 'running'; return Promise.resolve(); }
  suspend(): Promise<void> { this.suspends++; this.state = 'suspended'; return Promise.resolve(); }
}

beforeEach(() => { vi.stubGlobal('window', { AudioContext: FakeCtx }); });
afterEach(() => { vi.unstubAllGlobals(); });

const ctx = (): FakeCtx => FakeCtx.last!;
/** every looping voice's gain */
const loops = (s: Sfx): number[] => { const l = s.levels()!; return [...l.motors, l.squeal, l.refuel, l.crowd]; };
/** a race in full flight: every motor driven, squeal, refuel, a crowd cheer */
const drive = (s: Sfx): void => { for (let i = 0; i < 4; i++) s.motor(i, 10, 1, 1); s.tyre(1); s.refuelling(true); s.crowdLevel(0.06); };

describe('Sfx looping voices follow the race screen (#173)', () => {
  it('is silent until a race is live, sounds while live, and goes quiet the moment it is not', () => {
    const s = new Sfx();
    s.init();
    expect(loops(s).every((g) => g === 0)).toBe(true);
    s.setLive(true);
    expect(s.levels()!.crowd).toBeCloseTo(0.018);
    drive(s);
    expect(loops(s).every((g) => g > 0)).toBe(true);
    s.setLive(false);
    expect(loops(s)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    // the per-frame setters keep running on results and menus: they must not bring anything back
    drive(s);
    expect(loops(s)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    // back to racing: the crowd level last asked for returns, motors follow the next frame
    s.setLive(true);
    expect(s.levels()!.crowd).toBeCloseTo(0.06);
    drive(s);
    expect(s.levels()!.motors.every((g) => g > 0)).toBe(true);
  });

  it('before the context exists, live and crowd requests are remembered for its creation', () => {
    const s = new Sfx();
    s.setLive(true);
    s.crowdLevel(0.05);
    s.init();
    expect(s.levels()!.crowd).toBeCloseTo(0.05);
  });

  it('a hidden page suspends; coming back resumes only when live and unmuted; a gesture always resumes', () => {
    const s = new Sfx();
    s.init();
    s.background(true);
    expect(ctx().state).toBe('suspended');
    s.background(false); // not live (paused on the way out): stays suspended
    expect(ctx().state).toBe('suspended');
    s.setLive(true); // resuming the race (a gesture) restarts it
    expect(ctx().state).toBe('running');
    s.setMuted(true);
    s.background(true);
    s.background(false); // live but muted: stays suspended
    expect(ctx().state).toBe('suspended');
    s.setMuted(false); // unmuting while live brings it back
    expect(ctx().state).toBe('running');
    s.setLive(false);
    s.background(true);
    s.init(); // any gesture: the iOS unlock path
    expect(ctx().state).toBe('running');
  });

  it("Safari's 'interrupted' state is resumed like 'suspended'; a closed context is left alone", () => {
    const s = new Sfx();
    s.init();
    ctx().state = 'interrupted';
    s.init();
    expect(ctx().state).toBe('running');
    ctx().state = 'closed';
    s.background(true); s.init(); s.setLive(true);
    expect(ctx().state).toBe('closed');
    expect(ctx().suspends).toBe(0);
  });

  it('bindPageAudio: visibilitychange, pagehide and freeze suspend; visible and pageshow resume a live race', () => {
    const on = (): { add: (t: string, f: () => void) => void; fire: (t: string) => void } => {
      const m = new Map<string, (() => void)[]>();
      return { add: (t, f) => m.set(t, [...(m.get(t) ?? []), f]), fire: (t) => m.get(t)?.forEach((f) => f()) };
    };
    const w = on(), d = on();
    const doc = { hidden: false, addEventListener: d.add } as unknown as Document & { hidden: boolean };
    const s = new Sfx();
    s.init();
    s.setLive(true);
    bindPageAudio(s, { addEventListener: w.add } as unknown as Window, doc);
    for (const [src, ev] of [[d, 'visibilitychange'], [w, 'pagehide'], [d, 'freeze']] as const) {
      doc.hidden = ev === 'visibilitychange';
      src.fire(ev);
      expect(ctx().state, ev).toBe('suspended');
      doc.hidden = false;
      (ev === 'pagehide' ? w : d).fire(ev === 'pagehide' ? 'pageshow' : ev === 'freeze' ? 'resume' : 'visibilitychange');
      expect(ctx().state, `${ev} return`).toBe('running');
    }
  });
});

describe('Sfx muted (#174): silent from creation, suspended while muted, unmuting resumes', () => {
  it('a context created while muted starts at master gain 0 and suspended; gestures leave it so', () => {
    const s = new Sfx();
    s.setMuted(true);
    s.init();
    expect(s.levels()!.master).toBe(0);
    expect(ctx().state).toBe('suspended');
    s.init(); // another gesture: no wake while muted
    s.setLive(true); // a race starting: still nothing
    s.background(false);
    expect(ctx().state).toBe('suspended');
    expect(ctx().resumes).toBe(0);
  });

  it('muting mid-race drops master to 0 and suspends at once; unmuting resumes and restores master', () => {
    const s = new Sfx();
    s.init();
    s.setLive(true);
    drive(s);
    s.setMuted(true);
    expect(s.levels()!.master).toBe(0);
    expect(ctx().state).toBe('suspended');
    s.setMuted(false);
    expect(ctx().state).toBe('running');
    expect(s.levels()!.master).toBeCloseTo(0.7);
    drive(s);
    expect(loops(s).every((g) => g > 0)).toBe(true);
  });

  it('unmuting off the race screen (title, pause) resumes the context, loops stay quiet until live', () => {
    const s = new Sfx();
    s.setMuted(true);
    s.init();
    s.setMuted(false);
    expect(ctx().state).toBe('running');
    drive(s);
    expect(loops(s).every((g) => g === 0)).toBe(true);
  });

  it('one-shots are not scheduled while muted (nothing queued to burst out on unmute)', () => {
    const s = new Sfx();
    s.init();
    const made = vi.spyOn(ctx(), 'createOscillator');
    s.setMuted(true);
    s.crash(); s.light(); s.bump(1);
    expect(made).not.toHaveBeenCalled();
    s.setMuted(false);
    s.light();
    expect(made).toHaveBeenCalledTimes(1);
  });
});

describe('Sfx online link (#177): a dropped or stalled link silences the loops until news flows again', () => {
  it('setNet(false) fades every loop to 0 and holds it while live; setNet(true) brings the crowd back and the motors follow', () => {
    const s = new Sfx();
    s.init();
    s.setLive(true);
    drive(s);
    expect(loops(s).every((g) => g > 0)).toBe(true);
    s.setNet(false);
    expect(loops(s)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(s.levels()).toMatchObject({ live: true, net: false });
    drive(s); // the frame loop keeps driving the last pitch: still silent
    expect(loops(s)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    s.setNet(true);
    expect(s.levels()!.crowd).toBeCloseTo(0.06);
    drive(s);
    expect(loops(s).every((g) => g > 0)).toBe(true);
  });

  it('a race going live while the link is down stays silent; leaving the race while down and coming back restores nothing early', () => {
    const s = new Sfx();
    s.init();
    s.setNet(false);
    s.setLive(true);
    drive(s);
    expect(loops(s).every((g) => g === 0)).toBe(true);
    s.setLive(false);
    s.setNet(true);
    drive(s);
    expect(loops(s).every((g) => g === 0)).toBe(true);
    s.setLive(true);
    drive(s);
    expect(loops(s).every((g) => g > 0)).toBe(true);
  });
});

describe('Sfx pending resume (#177): settling after the page went away leaves the context suspended', () => {
  /** a context whose resume() settles only when told to, as a real one can after a tap */
  const deferResume = (): (() => Promise<void>) => {
    const c = ctx();
    let done: (() => void) | null = null;
    c.resume = (): Promise<void> => { c.resumes++; return new Promise((r) => { done = () => { c.state = 'running'; r(); }; }); };
    return async () => { done?.(); await Promise.resolve(); await Promise.resolve(); };
  };

  it('Resume tapped, the app switched before resume() settles: suspended once it does', async () => {
    const s = new Sfx();
    s.init();
    s.background(true);
    s.background(false); // not live: stays suspended
    const settle = deferResume();
    s.setLive(true); // Resume: resume() pending, state still 'suspended'
    expect(ctx().state).toBe('suspended');
    const before = ctx().suspends;
    s.background(true); // hidden while pending: suspend is asked even though the state is not 'running'
    expect(ctx().suspends).toBe(before + 1);
    await settle();
    expect(ctx().state).toBe('suspended');
  });

  it('a resume that settles while still visible keeps running; muting while it is pending suspends once it settles', async () => {
    const s = new Sfx();
    s.init();
    s.background(true);
    let settle = deferResume();
    s.background(false); s.setLive(true);
    await settle();
    expect(ctx().state).toBe('running');
    s.background(true);
    settle = deferResume();
    s.background(false); // back on a live race: resume pending
    s.setMuted(true);
    await settle();
    expect(ctx().state).toBe('suspended');
  });
});
