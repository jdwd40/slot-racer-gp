// Procedural audio: electric motor whine, tyre squeal, bumps, crashes, start lights, crowd.

/** The ambient crowd level while racing (go() and fanfare() lift it for a moment). */
const CROWD_BASE = 0.018;
/** Time constant of the fade to silence when a race stops being driven: about 0.2 s to inaudible. */
const QUIET_TC = 0.04;

/** Online (#177): with no snapshot for this long (a dropped or stalled link) the looping voices fade out until news flows again. */
export const NET_STALL_MS = 500;

/** A context that is not running can be asked to: 'suspended' (ours or autoplay) and Safari's 'interrupted' (calls, Siri). */
const resumable = (c: AudioContext): boolean => (c.state as string) !== 'running' && c.state !== 'closed';

/**
 * Looping voices (motors, squeal, refuel, crowd) sound only while a race is being driven (#173). `live` is set by the screen
 * change (setLive, from main.ts enter()); off it, every loop fades to 0 and the per-frame setters (motor, tyre, refuelling,
 * crowdLevel) hold them there, so nothing drones on behind pause, results, the title, spectating ends or online waits.
 * One-shots already scheduled (crash, lights, fanfare) are left to finish. A hidden or frozen page suspends the context
 * itself (background, bindPageAudio); it resumes on return only when live and not muted, otherwise on the next gesture (init).
 * Online, the link is a second input (#177, setNet): the loops sound only while live and the race news is flowing, so a
 * reconnecting or stalled race does not drone on at its last pitch.
 */
export class Sfx {
  ctx: AudioContext | null = null;
  master!: GainNode;
  noiseBuf!: AudioBuffer;
  motors: { o1: OscillatorNode; o2: OscillatorNode; o3: OscillatorNode; f: BiquadFilterNode; g: GainNode }[] = [];
  squeal!: { g: GainNode; f: BiquadFilterNode };
  refuel!: { g: GainNode };
  crowd!: GainNode;
  muted = false;
  /** a race is being driven: the looping voices may sound */
  live = false;
  /** the online link is open and snapshots are arriving (always true offline): with `live`, the loops may sound (#177) */
  netOk = true;
  /** the page is in the background (hidden, pagehide, freeze): a resume() that settles now is undone (#177) */
  private away = false;
  /** the crowd level asked for while live (crowdLevel), restored when going live again */
  private crowdWant = CROWD_BASE;

  /** Create the context, or resume it: always called from a user gesture, which iOS Safari needs to (re)start audio. */
  init(): void {
    // muted (#174): no gesture wakes the context; unmuting does (setMuted)
    if (this.ctx) { if (!this.muted) this.wake(true); return; }
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AC();
    this.ctx = ctx;
    const comp = ctx.createDynamicsCompressor();
    comp.connect(ctx.destination);
    this.master = ctx.createGain(); this.master.gain.value = this.muted ? 0 : 0.7; this.master.connect(comp);
    const len = ctx.sampleRate * 2;
    this.noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = this.noiseBuf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    for (let i = 0; i < 4; i++) {
      const o1 = ctx.createOscillator(); o1.type = 'sawtooth';
      const o2 = ctx.createOscillator(); o2.type = 'square';
      const o3 = ctx.createOscillator(); o3.type = 'sine';
      const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 1200; f.Q.value = 3;
      const g = ctx.createGain(); g.gain.value = 0;
      const g2 = ctx.createGain(); g2.gain.value = 0.35;
      const g3 = ctx.createGain(); g3.gain.value = 0.25;
      o1.connect(f); o2.connect(g2); g2.connect(f); o3.connect(g3); g3.connect(g); f.connect(g); g.connect(this.master);
      o1.start(); o2.start(); o3.start();
      this.motors.push({ o1, o2, o3, f, g });
    }
    const sq = this.loopNoise(); const sf = ctx.createBiquadFilter(); sf.type = 'bandpass'; sf.frequency.value = 2600; sf.Q.value = 9;
    const sg = ctx.createGain(); sg.gain.value = 0; sq.connect(sf); sf.connect(sg); sg.connect(this.master);
    this.squeal = { g: sg, f: sf };
    const rf = this.loopNoise(); const rff = ctx.createBiquadFilter(); rff.type = 'bandpass'; rff.frequency.value = 500; rff.Q.value = 2;
    const rg = ctx.createGain(); rg.gain.value = 0; rf.connect(rff); rff.connect(rg); rg.connect(this.master);
    const lfo = ctx.createOscillator(); lfo.frequency.value = 7; const lg = ctx.createGain(); lg.gain.value = 250; lfo.connect(lg); lg.connect(rff.frequency); lfo.start();
    this.refuel = { g: rg };
    const cr = this.loopNoise(); const cf = ctx.createBiquadFilter(); cf.type = 'bandpass'; cf.frequency.value = 900; cf.Q.value = 0.6;
    this.crowd = ctx.createGain(); this.crowd.gain.value = this.sounding ? this.crowdWant : 0; cr.connect(cf); cf.connect(this.crowd); this.crowd.connect(this.master);
    if (this.muted) ctx.suspend().catch(() => { /* already suspended */ });
  }

  loopNoise(): AudioBufferSourceNode {
    const s = this.ctx!.createBufferSource(); s.buffer = this.noiseBuf; s.loop = true; s.loopStart = Math.random(); s.start(0, Math.random()); return s;
  }

  /**
   * Sound off or on (#174, the player's choice, remembered by src/soundPref.ts). Muted is silent at once: master gain 0 and
   * the context suspended (no battery spent on an inaudible graph), and one-shots are not scheduled. Unmuting is always a
   * gesture (a toggle or M), so it resumes the context, and the loops sound again if a race is live.
   */
  setMuted(m: boolean): void {
    this.muted = m;
    const c = this.ctx;
    if (!c) return;
    const g = this.master.gain;
    g.cancelScheduledValues(c.currentTime);
    if (m) { g.value = 0; this.suspend(); return; }
    g.setTargetAtTime(0.7, c.currentTime, 0.05);
    this.wake(true);
  }

  /** the looping voices may sound: a race is live and (online) its news is flowing */
  private get sounding(): boolean { return this.live && this.netOk; }

  /**
   * Resume a context that is not running: from a gesture (`force`), or only when a race is live and sound is on. A resume
   * still pending when the page goes to the background or sound is muted would leave it running there: once it settles,
   * that is checked again and the context suspended (#177).
   */
  private wake(force = false): void {
    const c = this.ctx;
    if (!c || !resumable(c) || !(force || (this.live && !this.muted))) return;
    c.resume().then(() => { if (this.away || this.muted) this.suspend(); }, () => { /* not allowed yet: the next gesture's init() retries */ });
  }

  /** Suspend unless closed: also while a resume() is still pending (its state still reads suspended), see wake. */
  private suspend(): void {
    const c = this.ctx;
    if (c && c.state !== 'closed') c.suspend().catch(() => { /* already going */ });
  }

  /** Racing (true) or anything else (false): the single switch for the looping voices, called on every screen change. */
  setLive(on: boolean): void {
    const was = this.sounding;
    this.live = on;
    if (!this.ctx) return;
    // the screen change into a race is a gesture (Start, Resume, Enter): the place to resume a context the page suspended
    if (on) this.wake();
    this.follow(was);
  }

  /** Online (#177): the link is open and snapshots are flowing (true offline). Called every frame; acts only on a change. */
  setNet(ok: boolean): void {
    if (ok === this.netOk) return;
    const was = this.sounding;
    this.netOk = ok;
    if (this.ctx) this.follow(was);
  }

  /** After live or the link changed: quiet when the loops may not sound, the crowd back when they may again. */
  private follow(was: boolean): void {
    if (!this.sounding) this.quiet();
    else if (!was) this.crowd.gain.setTargetAtTime(this.crowdWant, this.ctx!.currentTime, 0.4);
  }

  /** Fade every looping voice to 0 now, dropping any ramp still scheduled (go() and fanfare() set crowd timers). */
  quiet(): void {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    for (const g of [...this.motors.map((m) => m.g), this.squeal.g, this.refuel.g, this.crowd]) {
      g.gain.cancelScheduledValues(t);
      g.gain.setTargetAtTime(0, t, QUIET_TC);
    }
  }

  /**
   * The page went to the background (hidden, pagehide, freeze): suspend everything, even a context whose resume() is still
   * pending (wake re-checks when it settles). Back: resume only if racing and unmuted.
   */
  background(away: boolean): void {
    this.away = away;
    if (away) { this.suspend(); return; }
    if (this.ctx && this.ctx.state !== 'closed') this.wake();
  }

  /** The current gain of every voice and the context state, for the QA hook (#173). */
  levels(): { state: string | null; live: boolean; net: boolean; master: number; motors: number[]; squeal: number; refuel: number; crowd: number } | null {
    if (!this.ctx) return null;
    return { state: this.ctx.state, live: this.live, net: this.netOk, master: this.master.gain.value, motors: this.motors.map((m) => m.g.gain.value), squeal: this.squeal.g.gain.value, refuel: this.refuel.g.gain.value, crowd: this.crowd.gain.value };
  }

  /** i: motor slot, v speed, thr throttle, vol 0..1 (distance attenuation) */
  motor(i: number, v: number, thr: number, vol: number): void {
    if (!this.ctx) return;
    const m = this.motors[i]; const t = this.ctx.currentTime;
    const f = 55 + v * 13 + thr * 30;
    m.o1.frequency.setTargetAtTime(f, t, 0.03);
    m.o2.frequency.setTargetAtTime(f * 2.01, t, 0.03);
    m.o3.frequency.setTargetAtTime(f * 6, t, 0.03);
    m.f.frequency.setTargetAtTime(500 + v * 90 + thr * 900, t, 0.05);
    const g = this.sounding && (v > 0.2 || thr > 0.05) ? (0.025 + thr * 0.06 + v * 0.0035) * vol : 0;
    m.g.gain.setTargetAtTime(g, t, 0.04);
  }
  tyre(amount: number): void {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.squeal.g.gain.setTargetAtTime(this.sounding ? Math.min(0.12, amount * 0.12) : 0, t, 0.05);
    this.squeal.f.frequency.setTargetAtTime(2200 + amount * 900, t, 0.1);
  }
  refuelling(on: boolean): void { if (this.ctx) this.refuel.g.gain.setTargetAtTime(on && this.sounding ? 0.12 : 0, this.ctx.currentTime, 0.08); }
  crowdLevel(x: number): void { this.crowdWant = x; if (this.ctx && this.sounding) this.crowd.gain.setTargetAtTime(x, this.ctx.currentTime, 0.4); }

  burst(dur: number, freq: number, q: number, vol: number, sweepTo?: number): void {
    if (!this.ctx || this.muted) return;
    const ctx = this.ctx, t = ctx.currentTime;
    const s = ctx.createBufferSource(); s.buffer = this.noiseBuf; s.start(t, Math.random());
    const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.frequency.setValueAtTime(freq, t); f.Q.value = q;
    if (sweepTo) f.frequency.exponentialRampToValueAtTime(sweepTo, t + dur);
    const g = ctx.createGain(); g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    s.connect(f); f.connect(g); g.connect(this.master); s.stop(t + dur + 0.05);
  }
  tone(freq: number, dur: number, vol: number, type: OscillatorType = 'sine', slideTo?: number): void {
    if (!this.ctx || this.muted) return;
    const ctx = this.ctx, t = ctx.currentTime;
    const o = ctx.createOscillator(); o.type = type; o.frequency.setValueAtTime(freq, t);
    if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, t + dur);
    const g = ctx.createGain(); g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(this.master); o.start(t); o.stop(t + dur + 0.05);
  }
  bump(p: number): void { this.burst(0.12, 300, 1.2, 0.25 + p * 0.5); this.tone(110, 0.12, 0.2 + p * 0.3, 'triangle', 60); }
  crash(): void { this.burst(0.6, 1800, 0.8, 0.5, 300); this.burst(0.35, 4000, 3, 0.25); this.tone(180, 0.3, 0.2, 'square', 50); }
  click(): void { this.burst(0.04, 3000, 4, 0.35); this.tone(1400, 0.04, 0.08, 'square'); }
  light(): void { this.tone(520, 0.28, 0.25, 'square'); }
  go(): void { this.tone(1040, 0.6, 0.3, 'square'); this.crowdLevel(0.06); setTimeout(() => this.crowdLevel(0.02), 2500); }
  beep(): void { this.tone(880, 0.12, 0.15, 'sine'); setTimeout(() => this.tone(660, 0.14, 0.15, 'sine'), 140); }
  good(): void { this.tone(660, 0.1, 0.15, 'triangle'); setTimeout(() => this.tone(990, 0.16, 0.15, 'triangle'), 90); }
  bad(): void { this.tone(300, 0.18, 0.18, 'sawtooth', 180); }
  fanfare(): void { [523, 659, 784, 1046].forEach((f, i) => setTimeout(() => this.tone(f, 0.3, 0.2, 'triangle'), i * 140)); this.crowdLevel(0.09); setTimeout(() => this.crowdLevel(0.02), 4000); }
}

/**
 * Never sound in the background (#173): a hidden page, a page being hidden for good or into the back/forward cache, and a page
 * frozen by the browser suspend the context; coming back resumes it only if a race is live and sound is on (Sfx.background).
 * Register after the game's own visibilitychange listener, so a race paused by going hidden is already not live here.
 */
export function bindPageAudio(sfx: Sfx, win: Window, doc: Document): void {
  const sync = (): void => sfx.background(doc.hidden);
  doc.addEventListener('visibilitychange', sync);
  doc.addEventListener('freeze', () => sfx.background(true));
  doc.addEventListener('resume', sync);
  win.addEventListener('pagehide', () => sfx.background(true));
  win.addEventListener('pageshow', sync);
}
