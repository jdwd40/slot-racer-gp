// Local prediction of the driver's own car online (#202). The server stays the only authority: the race, its results and
// every decision (collisions, penalties, pit and lane routing, de-slots, reverse, away holds, the flag) are the server's,
// and this module never touches the mirror race. It only changes where this page draws its own car and the speed and
// pedal its motor sound and HUD show, so Throttle and Brake are seen and heard at once instead of a round trip plus the
// interpolation delay later (docs/online-client.md, "Own-car prediction").
//
// How: snapshots carry no acknowledgement of the `ctl` messages, so inputs are matched to server time by the clock instead
// of by sequence number. A pedal change made at local time L reaches the server's race at about L - offset + RTT (offset:
// the SnapBuffer's arrival-minus-server-time of the fastest snapshots, #200; RTT: the ping meter's smoothed round trip,
// #199). From the newest snapshot of this car the prediction replays this page's own recorded pedals up to the server time
// the pedals held now will be applied at, with the race's own step (src/carDrive.ts: the same function Race.stepCar runs),
// and steps on from there frame by frame; every new snapshot re-seeds it (rewind and replay).
//
// What is drawn: the car stays on the same clock as every other car (the lead delay, #200), so gaps and contact look right,
// and only the change the prediction makes is added: the drawn car moves at the predicted speed, and its offset from the
// server's place closes as the car runs on (LEAD_RUN_M). A pedal change therefore shows on the next frame, while any
// disagreement with the server (a bump, a cap the prediction does not model, a wrong RTT) is never drawn as a jump: it
// only changes the speed the offset closes from. In any state the prediction does not cover (not racing on a lane, reversing, de-slotted, held,
// automatic pit control, a queue hold, a link that has gone quiet, a server on other tuning of the car's setup) the offset
// decays to the plain interpolated place.
import { STEP } from '../timing';
import { HUMAN_RISE, drive, slotStep, type DriveState } from '../carDrive';
import { trackFor, type Track } from '../track';
import { DEFAULT_SETUP, type CarSetup } from '../carSetup';
import type { CarSnapshot, DriverId, RaceSnapshot } from '../race';
import type { SnapBuffer } from './mirror';

/**
 * While predicting, the offset from the server's place closes mostly as the car runs (by 1/e every LEAD_RUN_M it travels)
 * and slowly with time (LEAD_TAU_MS), so a car that stopped sooner than the server's (its Brake was seen earlier) settles
 * onto it gently rather than sliding there; out of prediction it closes over FALL_TAU_MS.
 */
export const LEAD_RUN_M = 20;
export const LEAD_TAU_MS = 2000;
export const FALL_TAU_MS = 200;
/** an offset beyond this (m) is not drawn: the car jumps to the server's place (something is badly off) */
export const LEAD_MAX_M = 6;
/** the drawn car never moves back faster than this (m per ms) while its server place moves forward (or stands) */
export const BACK_SPEED = 0.0005;
/** no prediction on a link slower than this RTT, nor once the newest snapshot is older than STALE_MS (the link stalled) */
export const MAX_RTT_MS = 600;
export const STALE_MS = 250;
/** a frame gap this long (a hidden tab, a long stall) starts again from the server's place, as the SnapBuffer jumps (#200) */
const SNAP_MS = 300;
/**
 * How far ahead of local time the prediction runs (RTT minus the clock offset) moves to a new reading at most HORIZON_SLEW
 * of the frame time (a ping or an offset change never shows as a jump of the car), or straight to it from SNAP_MS off.
 */
const HORIZON_SLEW = 0.05;
/** the race's sub-step: Race.update runs each STEP as two of these */
const SUB = STEP / 2;
/** pedal changes kept (ms): the replay reaches back at most a round trip plus the snapshot's age */
const HISTORY_MS = 3000;
const ON_SLOT = new Set(['race', 'pitlane']);

export interface PredictStats {
  /** frames drawn, and of them with the prediction in use */
  frames: number; predicted: number;
  /** re-seeds from a new snapshot, and how far (m) the prediction was from the replay of it: summed, and the largest */
  reseeds: number; errSum: number; errMax: number;
  /** largest offset drawn (m), offsets dropped as too large or across a jump, frames held from moving backwards */
  leadMax: number; snaps: number; held: number;
}

/** The prediction of the car: what one step of drive needs, its place and the server time it stands at. */
interface Pred extends DriveState {
  /** server time (ms) and race time (s) */
  t: number; raceT: number;
  u: number; d: number; mode: string; phase: string; goT: number;
  /** the furthest u it is predicted to (a pit entrance it is routed into, the line that ends its race) */
  stop: number;
}

interface Held { at: number; up: boolean; down: boolean; }

export class OwnPredictor {
  private hist: Held[] = [];
  private cur: Pred | null = null;
  private baseTick = -1;
  /** the predicted u drawn last frame (with the part of a sub-step it is into), for its change per frame */
  private shownU = 0;
  /** whether last frame predicted, and the drawn offset from the server's place along the slot (m) */
  private live = false;
  private lead = 0;
  private prevNow: number | null = null;
  private horizon: number | null = null;
  private prevPlace: number | null = null;
  private prevDrawn: number | null = null;
  private prevMode: string | null = null;
  private track: Track | null = null;
  /** tools: called with every re-seed's error (m) */
  onReseed: ((errM: number) => void) | null = null;
  stats: PredictStats = { frames: 0, predicted: 0, reseeds: 0, errSum: 0, errMax: 0, leadMax: 0, snaps: 0, held: 0 };

  /** the offset's closing distance (m) and time (ms) while predicting (tools try others) */
  constructor(private readonly run = LEAD_RUN_M, private readonly tau = LEAD_TAU_MS) {}

  /** The offset (m) the own car is drawn ahead of its server place, last frame. */
  get offset(): number { return this.lead; }
  /** The predicted speed last frame (m/s; 0 when not predicting). */
  get speed(): number { return this.live && this.cur ? this.cur.v : 0; }
  /** Whether last frame drew the prediction. */
  get active(): boolean { return this.live; }

  reset(): void {
    this.hist = []; this.cur = null; this.baseTick = -1; this.live = false; this.lead = 0;
    this.prevNow = null; this.horizon = null; this.prevPlace = null; this.prevDrawn = null; this.prevMode = null; this.track = null;
  }

  /** This page's held pedals for its own car changed at local time `at` (ms): what was sent to the server. */
  held(at: number, up: boolean, down: boolean): void {
    const h = this.hist, last = h[h.length - 1];
    if (last && last.up === up && last.down === down) return;
    h.push({ at, up, down });
    // keep one change older than the window: the pedals held at its start
    let i = 0;
    while (i + 1 < h.length && h[i + 1].at < at - HISTORY_MS) i++;
    if (i > 0) h.splice(0, i);
  }

  /** The pedals held at local time `at`. */
  private input(at: number): Held | null {
    const h = this.hist;
    for (let i = h.length - 1; i >= 0; i--) if (h[i].at <= at) return h[i];
    return null;
  }

  /**
   * After `buf.sample(now, me)`: draw the own car with the prediction's offset (buf.shift) and give it the predicted speed
   * and pedal (buf.motion, which applyMotion then puts on the mirror's car). `rttMs`: the smoothed ping (null before one).
   */
  frame(now: number, buf: SnapBuffer, me: DriverId, setup: CarSetup, rttMs: number | null): void {
    const dt = this.prevNow === null ? 0 : Math.max(0, now - this.prevNow);
    this.prevNow = now;
    const pl = buf.place(me), snap = buf.newest, off = buf.clock;
    const cs = snap?.cars.find((c) => c.id === me);
    if (!pl || !snap || !cs || off === null) { this.live = false; this.lead = 0; this.cur = null; this.prevPlace = null; this.prevDrawn = null; return; }
    this.stats.frames++;
    const moved = this.prevPlace === null ? 0 : pl.u - this.prevPlace;
    const jump = dt >= SNAP_MS || !ON_SLOT.has(pl.mode) || (this.prevMode !== null && ON_SLOT.has(this.prevMode) !== ON_SLOT.has(pl.mode));
    if (jump) { if (this.lead !== 0) this.stats.snaps++; this.lead = 0; }

    // ---- the prediction: re-seeded from each new snapshot, stepped to the server time the pedals held now land at
    let dPred = 0, on = false;
    const tick = buf.latestTick, ts = tick * STEP * 1000;
    if (rttMs !== null && rttMs <= MAX_RTT_MS && buf.age(now) <= STALE_MS && eligible(snap, cs) && sameSetup(cs, setup)) {
      const target = rttMs - off;
      const steady = this.horizon !== null && Math.abs(target - this.horizon) < SNAP_MS;
      this.horizon = steady ? this.horizon! + Math.max(-HORIZON_SLEW * dt, Math.min(HORIZON_SLEW * dt, target - this.horizon!)) : target;
      const P = now + this.horizon, shift = -this.horizon;
      if (P >= ts && P - ts < 1000) {
        const was = this.live && this.cur !== null && steady;
        if (was) { this.step(this.cur!, P, shift); const s = shown(this.cur!, P); dPred = s - this.shownU; this.shownU = s; }
        if (!this.cur || tick !== this.baseTick) {
          const fresh = this.seed(snap, cs, ts, setup);
          this.step(fresh, P, shift);
          const s = shown(fresh, P);
          if (was) {
            const e = Math.abs(s - this.shownU);
            this.stats.reseeds++; this.stats.errSum += e; this.stats.errMax = Math.max(this.stats.errMax, e);
            this.onReseed?.(e);
          }
          this.cur = fresh; this.baseTick = tick; this.shownU = s;
        }
        on = this.cur.u < this.cur.stop;
      }
    }
    if (!on) this.cur = null;

    // ---- the drawn offset: moved by the prediction's own travel against the server place's, decaying towards it
    if (on && this.live && !jump) this.lead += dPred - moved;
    this.lead *= Math.exp(on ? -dt / this.tau - Math.abs(dPred) / this.run : -dt / FALL_TAU_MS);
    if (Math.abs(this.lead) > LEAD_MAX_M) { this.lead = 0; this.stats.snaps++; }
    // never drawn moving back while the server place moves forward or stands (a correction only slows the car)
    if (this.prevDrawn !== null && !jump && moved >= 0 && pl.u + this.lead < this.prevDrawn - BACK_SPEED * dt) {
      this.lead = this.prevDrawn - BACK_SPEED * dt - pl.u;
      this.stats.held++;
    }
    if (Math.abs(this.lead) < 1e-6) this.lead = 0;
    this.stats.leadMax = Math.max(this.stats.leadMax, Math.abs(this.lead));
    this.live = on;
    this.prevPlace = pl.u; this.prevDrawn = pl.u + this.lead; this.prevMode = pl.mode;
    buf.shift(me, this.lead);
    if (on) {
      this.stats.predicted++;
      const m = buf.motion.get(me);
      if (m) { m.v = this.cur!.v; m.throttle = this.cur!.throttle; }
    }
  }

  /** The prediction at a snapshot of this car (server time `ts`). */
  private seed(snap: RaceSnapshot, cs: CarSnapshot, ts: number, setup: CarSetup): Pred {
    const T = this.track && this.track.DEF.id === snap.track ? this.track : (this.track = trackFor(snap.track));
    let stop = Infinity;
    // as the SnapBuffer's dead reckoning (#201): never past a pit entrance it is routed into, nor across its finishing line
    if (!snap.practice && cs.crossed >= snap.laps) stop = T.FINISH_S + Math.max(0, Math.floor((cs.u - T.FINISH_S) / T.L) + 1) * T.L;
    if (cs.pitReq) stop = Math.min(stop, cs.u + T.ahead(T.wrapS(cs.u), T.PIT_IN0));
    return {
      t: ts, raceT: snap.t, u: cs.u, d: cs.d, v: cs.v, throttle: cs.throttle, brake: cs.brake, fuel: cs.fuel, revOn: false,
      mode: cs.mode, phase: snap.phase, goT: snap.goT, setup, stop: stop - 0.01,
    };
  }

  /** Step the prediction on to server time `to` (ms) in the race's sub-steps, with the pedals held `shift` ms later locally. */
  private step(p: Pred, to: number, shift: number): void {
    const T = this.track!, ms = SUB * 1000;
    while (p.t + ms <= to + 1e-6 && p.u < p.stop) {
      const i = this.input(p.t + shift);
      p.t += ms; p.raceT += SUB;
      // the green light: the race core sets every car racing on the step that reaches goT
      if (p.phase === 'countdown' && p.raceT >= p.goT) { p.phase = 'racing'; p.mode = 'race'; }
      const brk = i?.down ? 1 : 0, thr = i?.up && !i.down ? 1 : 0;
      drive(p, thr, brk, HUMAN_RISE, null, SUB);
      if (p.mode === 'race') p.u = Math.min(p.stop, p.u + slotStep(T, p.u, p.d, p.v, SUB));
    }
  }
}

/** The predicted place at server time `t`, with the part of a sub-step it is into (so it moves smoothly every frame). */
function shown(p: Pred, t: number): number {
  return p.mode === 'race' ? Math.min(p.stop, p.u + (p.v * Math.max(0, t - p.t)) / 1000) : p.u;
}

/**
 * Whether this page's numbers for the car's setup are the server's: the same preset at the same tuning revision. A server
 * that names none races Balanced at tuning 0 (before #133). After a retune, a page newer or older than the server does not
 * predict (it would run other physics) and draws the interpolated car, as before #202, until both match again.
 */
function sameSetup(cs: CarSnapshot, setup: CarSetup): boolean {
  return (cs.setup ?? DEFAULT_SETUP) === setup.id && (cs.tuning ?? 0) === setup.tuning;
}

/**
 * Whether the car is in a state the prediction covers: racing on a lane under its driver's own pedals (or on the grid in the
 * countdown, where only the pedal moves), never finished, de-slotted, towed, reversing, held for an away driver, under
 * automatic pit control or held by a queue.
 */
function eligible(snap: RaceSnapshot, cs: CarSnapshot): boolean {
  const racing = snap.phase === 'racing' && cs.mode === 'race';
  const grid = snap.phase === 'countdown' && cs.mode === 'grid';
  return (racing || grid) && cs.status === 'running' && !cs.finished && !cs.off && !cs.revOn && cs.away !== true
    && !cs.sgCtl && !cs.squeezeHold && !cs.pitHold && cs.v >= 0 && cs.fuel > 0;
}
