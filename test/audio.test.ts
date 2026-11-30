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
