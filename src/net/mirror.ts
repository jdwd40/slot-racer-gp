// The browser's view of a server race. The client never simulates an online race: it keeps a mirror `Race` whose state is
// overwritten from each authoritative snapshot, so the HUD, arrows, bays, camera and audio read the same fields and methods
// they read offline. Car placement is drawn from a short, bounded buffer of snapshots and interpolated between the two that
// bracket a render time a little behind the newest one (docs/online-client.md).
import { Race, type Car, type CarSnapshot, type DriverId, type RaceEvent, type RaceSnapshot, type WireEvent } from '../race';
import { trackFor, type Track } from '../track';
import { STEP, blendPose, type Pose } from '../timing';
import { CAR_DYNAMIC, type StaticKey } from './snapwire';
import { DEFAULT_LENGTH, lengthForLaps } from '../raceLength';
import { setupOr } from '../carSetup';
import { slotStep } from '../carDrive';

/**
 * A mirror race for a snapshot's roster, circuit and lap target. AI personas only matter to the server, so none are given.
 * The target is the server's: every snapshot carries its race's `laps` (an older server always sent 13), mapped back onto
 * the preset that races it (#132), so the HUD, warnings and standings count to the same flag as the server. A server only
 * ever runs a preset this page sent it knows (`lengths`), so an unknown count is not expected; it would read as Standard.
 */
export function mirrorRace(snap: RaceSnapshot): Race {
  // each car's setup (#133) is the server's: a snapshot from a server older than setups names none, and its cars are Balanced
  const roster = snap.cars.map((c) => ({ id: c.id, control: c.control, slot: c.slot, name: c.name, color: c.color, setup: setupOr(c.setup) }));
  const length = lengthForLaps(snap.laps)?.id ?? DEFAULT_LENGTH;
  // #212 the race's optional rules: absent when both are on (and from an older server), so the HUD hides fuel only when it is off
  const r = new Race({ roster, track: trackFor(snap.track), practice: snap.practice, runOn: 'live', length, rules: snap.rules });
  applySnapshot(r, snap);
  return r;
}

/** Wire fields the mirror maps itself rather than copying: `bayInUse` sets the car's `bay`; `change` and `off` are copied as new objects. */
const MAPPED = new Set(['bayInUse', 'change', 'off'] as const);
type DirectKey = Exclude<keyof typeof CAR_DYNAMIC, typeof MAPPED extends Set<infer K> ? K : never>;

/**
 * Snapshot fields copied verbatim onto the mirror's cars: every dynamic wire field (snapwire's CAR_DYNAMIC, the one list a new
 * field is added to) but the mapped ones. `satisfies` makes a dynamic field the mirror's Car does not have a type error here.
 */
const CAR_FIELDS = (Object.keys(CAR_DYNAMIC) as (keyof typeof CAR_DYNAMIC)[]).filter(
  (k): k is DirectKey => !(MAPPED as Set<string>).has(k),
) satisfies readonly (keyof Car)[];

/** Snapshot keys that may be absent (`{}` has them), so a snapshot can leave them out. */
type OptionalKey<T> = { [K in keyof T]-?: object extends Pick<T, K> ? K : never }[keyof T];

/**
 * What the mirror reads for an optional field a snapshot leaves out: the value a new race starts with. An older server sends
 * no #69 stall fields, `away` (#74) is sent only while true, and a delta that names one under DELETED has the decoder drop it,
 * so absence must clear the value applied before (a fresh mirror and a long-running one agree). Every optional CarSnapshot
 * field needs an entry here (a type error otherwise), typed as the mirror's Car holds it. `stallPaused` (#119) is the one whose
 * absence is not a race's starting value: a current server always sends it, so absent means a server that predates it, read
 * as null (unknown), and the HUD falls back to the speed rule; an explicit false from the server is kept as false.
 */
const ABSENT = { stallT: 0, stallHold: false, stallSvc: false, stallPaused: null, away: false } as const satisfies {
  // (the optional static fields, #133 `setup` and `tuning`, are read once when the mirror race is built: mirrorRace)
  readonly [K in OptionalKey<Omit<CarSnapshot, StaticKey>>]-?: K extends keyof Car ? Car[K] : never;
};

/**
 * Overwrite the mirror with authoritative state. Nothing is re-derived or replayed: laps, pit visits, penalties and results are
 * whatever the server says now, so a correction never runs a lap, a stop or an event a second time.
 */
export function applySnapshot(r: Race, s: RaceSnapshot): void {
  r.phase = s.phase; r.t = s.t; r.raceTime = s.raceTime; r.goT = s.goT; r.lights = s.lights; r.firstFlagT = s.firstFlagT;
  for (const cs of s.cars) {
    const c = r.car(cs.id);
    if (!c) continue;
    const dst = c as unknown as Record<string, unknown>;
    const src = cs as unknown as Record<string, unknown>;
    for (const k of CAR_FIELDS) if (k in src) dst[k] = src[k];
    for (const [k, v] of Object.entries(ABSENT)) if (!(k in src)) dst[k] = v;
    c.change = cs.change ? { ...cs.change } : null;
    c.off = cs.off ? { ...cs.off } : null;
    c.bay = cs.bayInUse;
    if (!('hiU' in src)) c.hiU = Math.max(c.hiU, c.u);
  }
  const idx = (id: DriverId | null): number => (id === null ? -1 : r.car(id)?.idx ?? -1);
  r.pit.box = idx(s.pit.box); r.pit.exit = idx(s.pit.exit);
  r.pit.bays = s.pit.bays.map(idx); r.pit.merges = s.pit.merges.map(idx);
  r.pit.order = s.pit.order.map(idx).filter((i) => i >= 0);
  r.final = s.final ? s.final.map((x) => ({ ...x })) : null;
  if (s.final) r.phase = 'done';
}

/** A wire event with its driver IDs turned back into the mirror's cars; null if it names a car this race does not have. */
export function localEvent(r: Race, e: WireEvent): RaceEvent | null {
  const out: Record<string, unknown> = { ...e };
  for (const k of ['car', 'other'] as const) {
    if (!(k in e)) continue;
    const c = r.car((e as Record<string, unknown>)[k] as DriverId);
    if (!c) return null;
    out[k] = c;
  }
  return out as RaceEvent;
}

// ------------------------------------------------------------------------------------------------ interpolation
/** A car's motor speed and pedal on the drawn frame (#200): interpolated with its placement, so sound and HUD match the picture. */
export interface Motion { v: number; throttle: number; }
/**
 * A car's place along its slot (#201): distance run `u`, speed `v`, lateral offset `d` and mode, and how far it may be dead
 * reckoned: `stop` is the furthest `u` (short of a pit entrance it is routed into, or of the line that would finish its race),
 * and `ok` is false where it is held instead (not racing on a lane, stopped or reversing, de-slotted, retired, countdown).
 */
interface Lane { u: number; v: number; d: number; mode: string; ok: boolean; stop: number; }
/** Where a car is drawn along its slot (#202): distance run, lateral offset and mode. */
export interface Place { u: number; d: number; mode: string; }
interface Entry { tick: number; at: number; poses: Map<DriverId, Pose>; motion: Map<DriverId, Motion>; lanes: Map<DriverId, Lane> | null; }
/** How the drawn car is being corrected back onto the server's (#201): see SnapBuffer.draw. */
interface Corr {
  /** offset drawn ahead (+) along the slot and to the side, and how fast each closes (per ms) */
  eu: number; ed: number; ru: number; rd: number; since: number;
  /** the previous frame: local time, the car's drawn server time, the uncorrected u and d and their rate (u per ms), mode, */
  /** the newest tick it ran past (-1 when it was not past the buffer) and the u drawn */
  now: number; t: number; u: number; d: number; rate: number; mode: string; past: number; drawn: number;
}

/**
 * Adaptive interpolation delay (#200), in ms behind the fastest recent arrival (the clock offset): never under MIN (a clean
 * link at 20 Hz needs about one snapshot interval plus the server's timer slack) nor over MAX (a link that bad holds anyway),
 * and START until a few arrivals have been measured.
 */
export const DELAY_MIN_MS = 80;
export const DELAY_MAX_MS = 250;
export const DELAY_START_MS = 100;
/**
 * How the delay is measured: over the last WINDOW arrivals (10 s at 20 Hz), the time from each snapshot's server time to the
 * arrival of the next one (one interval plus that arrival's lateness: the buffer runs dry exactly when this exceeds the delay),
 * at quantile Q, plus PAD; START until MEASURED arrivals. The local driver's car (the lead) takes the same measurement with a
 * lower floor, LEAD_MIN_MS: it is drawn sooner only where MIN, not the link, sets the others' delay (a clean link), so it
 * never holds more often than they do. A lower quantile for it was tried and held visibly (docs/online-client.md).
 */
const WINDOW = 200;
const MEASURED = 20;
const Q = 0.99;
const PAD_MS = 10;
export const LEAD_MIN_MS = 60;
/**
 * The drawn clock moves to a new delay by running at most SLEW_MAX fast or slow (GAIN per ms of difference, so 25 ms off is
 * the full 5 %): never a jump, never backwards. It jumps straight to the target only when it is SNAP_MS or more off (a stall
 * re-anchor, the run-on's fast clock) or SNAP_MS or more has passed since the last frame (a resumed tab, a long main-thread
 * stall: slewing across that whole gap would overshoot by seconds). Cars never move back: a clock that jumped behind what was
 * already drawn holds them there until it catches up. A frame gap of HITCH_MS up to HITCH_MAX_MS (the page itself stalled,
 * not hidden) drops the arrival measurements taken during it, which say how late this page read them, not the network.
 */
export const SLEW_MAX = 0.05;
const GAIN = 0.002;
const SNAP_MS = 300;
const HITCH_MS = 200;
const HITCH_MAX_MS = 2000;
/**
 * Dead reckoning (#201). When the buffer runs dry a racing car carries on along its slot at its last speed (slot cars are
 * 1-D: u advances by v·dt at the lane's own radius; lane, lane-change progress and lateral offset stay as they were) for up
 * to EXTRAP_MS, then holds. It never runs past a pit entrance it is routed into, nor across the line that ends its race, and
 * is not dead reckoned at all in the pit lane, a bay, de-slotted or towed, stopped or reversing, retired or disqualified, or
 * outside the racing phase (countdown, results). 300 ms covers most of the stalls the sweep models (150-700 ms on top of a
 * delay near 250 ms); at top speed (26-28 m/s) that is ~8 m, against which a car braking hard over the same time ends 1-2 m
 * short of where it was drawn.
 * When snapshots resume (or the drawn clock jumps), the step between what was drawn and the server's place is not drawn:
 * it becomes an offset along the slot (and across it) that closes linearly over BLEND_MS, no faster than BLEND_SPEED (a long
 * hold's catch-up takes longer rather than racing). A car drawn ahead never moves backwards while it closes: it waits for the
 * server's car to come by (unless that car reverses), and only after BLEND_STUCK_MS standing eases back at BLEND_CREEP.
 * BLEND_MS = 200: in the sweep the extra distance a car moves in any one frame on the 150-400 ms stall profile is 0.13 m
 * (under a tenth of a car length) against 0.20 m at 100 ms and 0.17 m at 150 ms; 250 ms gains little (0.10 m) and keeps the
 * car off the server's line longer, with stalls every 2-3 s in the bad profiles. An offset over BLEND_MAX_M along or
 * BLEND_MAX_D across, a change to or from a place off the slots (bay, de-slot, tow), or a frame gap of SNAP_MS or more is
 * drawn as a jump, as before.
 */
export const EXTRAP_MS = 300;
export const BLEND_MS = 200;
const BLEND_STUCK_MS = 1000;
/** how fast a car still drawn ahead of a server car that stood for BLEND_STUCK_MS is eased back onto it (m per ms) */
const BLEND_CREEP = 0.0005;
/** the fastest an offset along the slot closes (m per ms): a long hold's catch-up takes longer than BLEND_MS rather than racing */
const BLEND_SPEED = 0.012;
const BLEND_MAX_M = 10;
const BLEND_MAX_D = 1.5;
/** a car's drawn time moving this much more or less than the frame's time is a jump (the clock snapped) */
const CLOCK_JUMP_MS = 40;
/** modes drawn on the track's lanes by point3(s, d): an offset along the slot is meaningful only between these */
const ON_SLOT = new Set(['race', 'pitlane']);

export interface BufferStats {
  /** snapshots received / ignored as stale or duplicate */
  received: number; stale: number;
  /** frames drawn with the render time past the newest snapshot (the buffer ran dry) */
  starved: number; frames: number;
  /**
   * #201, per car and frame: drawn dead reckoned along the slot, or held (dry and not dead reckoned, or past EXTRAP_MS); steps
   * blended back to the server's place, and the largest of them along the slot (m); steps drawn as a jump
   */
  extrapolated: number; held: number; blends: number; maxBlendM: number; snaps: number;
  /** clock re-anchors after a stall or a jump in server time */
  reanchors: number;
  /** largest gap between snapshot arrivals (ms) */
  maxGapMs: number;
  /** current buffered snapshots */
  depth: number;
  /** #200: the interpolation delay drawn at (ms behind the fastest recent arrival) and the one it is moving to */
  delayMs: number; targetMs: number;
}

const ms = (e: Entry): number => e.tick * STEP * 1000;
const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

/**
 * Snapshot arrival times mapped onto server ticks. The offset (arrival time minus server time) follows the fastest recent
 * arrival, so jitter only ever delays drawing, and it is re-anchored after a stall so the view never runs seconds behind.
 * The delay behind it adapts to the measured lateness of arrivals (#200), and the drawn clock slews to it smoothly.
 */
export class SnapBuffer {
  private q: Entry[] = [];
  private offset: number | null = null;
  private lastAt = 0;
  /** ring of the last WINDOW measurements: arrival time minus the previous snapshot's server time (local clock, ms) */
  private need: number[] = [];
  /** measurements taken since the last frame (dropped if that frame was a page stall) */
  private fresh = 0;
  /** what the drawn clock aims for: local time minus server time drawn, for every car and for the lead */
  private lag = 0;
  private leadLag = 0;
  /** the drawn server time, when it was last advanced, how far ahead the lead car is drawn, and the latest time shown */
  private rt = 0;
  private rtAt: number | null = null;
  private lead = 0;
  private shown = -Infinity;
  private shownLead = -Infinity;
  private readonly out = new Map<DriverId, Pose>();
  private readonly scratch = new Map<DriverId, Pose>();
  private readonly drawnMotion = new Map<DriverId, Motion>();
  private readonly corr = new Map<DriverId, Corr>();
  private readonly shifted = new Map<DriverId, Pose>();
  private track: Track | null = null;
  /** #202: each car's drawn place along its slot (server place, dead reckoning and correction offset), from the last sample */
  private readonly placed = new Map<DriverId, Place>();
  /** #202: the newest snapshot kept (its own car is where a local prediction starts from) */
  newest: RaceSnapshot | null = null;
  stats: BufferStats = {
    received: 0, stale: 0, starved: 0, frames: 0, reanchors: 0, maxGapMs: 0, depth: 0, delayMs: 0, targetMs: 0,
    extrapolated: 0, held: 0, blends: 0, maxBlendM: 0, snaps: 0,
  };

  /**
   * delayMs: a fixed delay instead of the adaptive one (tests and tools); max: entries kept (bounded memory however long the
   * race); stallMs: a later arrival than this re-anchors the clock
   */
  constructor(private readonly delayMs: number | null = null, private max = 24, private stallMs = 600) {}

  get latestTick(): number { return this.q.length ? this.q[this.q.length - 1].tick : -1; }

  /** Each car's motor speed and pedal as last drawn (sample), at the same delay as its placement. */
  get motion(): ReadonlyMap<DriverId, Motion> { return this.drawnMotion; }

  reset(): void {
    this.q = []; this.offset = null; this.lastAt = 0; this.need = []; this.fresh = 0;
    this.rtAt = null; this.lead = 0; this.shown = -Infinity; this.shownLead = -Infinity; this.out.clear(); this.scratch.clear(); this.drawnMotion.clear();
    this.corr.clear(); this.track = null; this.placed.clear(); this.newest = null;
  }

  /** The clock offset (#200): local arrival time minus server time of the fastest recent snapshot (ms); null before one. */
  get clock(): number | null { return this.offset; }

  /** A car's drawn place along its slot on the last sample (#202); null when its snapshots carry none (an older server). */
  place(id: DriverId): Readonly<Place> | null { return this.placed.get(id) ?? null; }

  /**
   * Move a car drawn by the last sample `du` further along its slot (#202: the local prediction's offset), on the track's
   * own geometry, as the correction offset is (#201). Nothing for a car not placed on a slot.
   */
  shift(id: DriverId, du: number): void {
    const p = this.placed.get(id), pose = this.out.get(id), T = this.track;
    if (!p || !pose || !T || du === 0 || !ON_SLOT.has(p.mode)) return;
    let o = this.shifted.get(id);
    if (!o) { o = { x: 0, y: 0, z: 0, h: 0, roll: 0, pitch: 0 }; this.shifted.set(id, o); }
    this.out.set(id, shiftPose(T, pose, p.u, p.d, du, 0, o));
  }

  /** How long ago (ms, local time `now`) the newest snapshot arrived: Infinity before the first (#177, motors fade on a stall). */
  age(now: number): number { return this.lastAt ? now - this.lastAt : Infinity; }

  /** Add a snapshot received at local time `at`. Returns false (and keeps nothing) for one that is not newer than the last. */
  push(tick: number, at: number, snap: RaceSnapshot): boolean {
    this.stats.received++;
    if (this.q.length && tick <= this.latestTick) { this.stats.stale++; return false; }
    if (this.lastAt) this.stats.maxGapMs = Math.max(this.stats.maxGapMs, at - this.lastAt);
    this.lastAt = at;
    this.newest = snap;
    const prev = this.q.length ? ms(this.q[this.q.length - 1]) : null;
    const poses = new Map<DriverId, Pose>();
    const motion = new Map<DriverId, Motion>();
    for (const c of snap.cars) {
      poses.set(c.id, { x: c.x, y: c.y, z: c.z, h: c.h, roll: c.roll, pitch: c.pitch });
      motion.set(c.id, { v: c.v, throttle: c.throttle });
    }
    this.q.push({ tick, at, poses, motion, lanes: this.lanes(snap) });
    if (this.q.length > this.max) this.q.splice(0, this.q.length - this.max);
    const sample = at - tick * STEP * 1000;
    if (this.offset === null || sample < this.offset) this.offset = sample;
    else if (sample - this.offset > this.stallMs) { this.offset = sample; this.stats.reanchors++; this.need = []; this.fresh = 0; }
    else this.offset += (sample - this.offset) * 0.02;   // follow slow drift (clock rate, server catch-up) without jitter
    if (prev !== null) {
      this.need.push(at - prev);
      if (this.need.length > WINDOW) this.need.shift();
      this.fresh++;
    }
    this.aim();
    this.stats.depth = this.q.length;
    return true;
  }

  /** Each car's place along its slot and how far it may be dead reckoned (#201); null for a snapshot without them. */
  private lanes(snap: RaceSnapshot): Map<DriverId, Lane> | null {
    if (typeof snap.track !== 'string') return null;
    const T = (this.track = trackFor(snap.track));
    const racing = snap.phase === 'racing';
    const out = new Map<DriverId, Lane>();
    for (const c of snap.cars) {
      if (typeof c.u !== 'number' || typeof c.d !== 'number') return null;
      const ok = racing && c.mode === 'race' && (c.status === 'running' || c.status === 'finished') && !c.off && !c.revOn && c.v > 0.05;
      let stop = Infinity;
      if (ok) {
        // the line that ends this car's race (a crossing now completes its last lap), and the pit entrance it is routed into
        if (!snap.practice && !c.finished && c.crossed >= snap.laps) stop = T.FINISH_S + Math.max(0, Math.floor((c.u - T.FINISH_S) / T.L) + 1) * T.L;
        if (c.pitReq) stop = Math.min(stop, c.u + T.ahead(T.wrapS(c.u), T.PIT_IN0));
        stop -= 0.01;
      }
      out.set(c.id, { u: c.u, v: c.v, d: c.d, mode: c.mode, ok: ok && stop > c.u, stop });
    }
    return out;
  }

  /** The delay to draw at (and the lead's), from the measured arrivals. */
  private aim(): void {
    const off = this.offset ?? 0;
    let delay = this.delayMs ?? DELAY_START_MS, leadDelay = delay;
    if (this.delayMs === null && this.need.length >= MEASURED) {
      const s = [...this.need].sort((a, b) => a - b);
      const need = s[Math.min(s.length - 1, Math.ceil(Q * s.length) - 1)] - off + PAD_MS;
      delay = clamp(need, DELAY_MIN_MS, DELAY_MAX_MS);
      leadDelay = clamp(need, LEAD_MIN_MS, delay);
    }
    this.lag = off + delay; this.leadLag = off + leadDelay;
    this.stats.targetMs = delay;
  }

  /**
   * Server time (ms of simulation) to draw at local time `now`: the clock advanced from the last frame at the slewed rate, or
   * jumped to its target, and never behind what was already shown (asking twice for the same `now` changes nothing). Local time
   * is expected not to run backwards; if it does, the drawn time stands still.
   */
  renderTime(now: number): number {
    if (this.offset === null) return 0;
    if (now === this.rtAt) return Math.max(this.rt, this.shown);
    const dt = this.rtAt === null ? 0 : Math.max(0, now - this.rtAt);
    if (dt >= HITCH_MS && dt <= HITCH_MAX_MS && this.fresh > 0 && this.need.length - this.fresh >= MEASURED) {
      this.need.length -= Math.min(this.fresh, this.need.length);
      this.aim();
    }
    this.fresh = 0;
    const target = now - this.lag, leadTarget = this.lag - this.leadLag;
    if (this.rtAt === null || dt >= SNAP_MS || Math.abs(this.rt + dt - target) >= SNAP_MS) { this.rt = target; this.lead = leadTarget; }
    else {
      const err = this.rt + dt - target;
      this.rt += dt * (1 - clamp(err * GAIN, -SLEW_MAX, SLEW_MAX));
      this.lead += clamp(leadTarget - this.lead, -SLEW_MAX * dt, SLEW_MAX * dt);
    }
    this.rtAt = now;
    // reported within its valid range: the clock is briefly further off while it snaps (or chases a fast server clock)
    this.stats.delayMs = clamp(now - this.rt - this.offset, 0, DELAY_MAX_MS);
    // what is drawn: never behind what was already shown
    return Math.max(this.rt, this.shown);
  }

  /**
   * Interpolated placement of every buffered car at local time `now`; null before the first snapshot. `lead` names the car
   * drawn at the shorter lead delay (the local driver's, which #202's prediction then moves: place, shift). The returned
   * map, and `motion`, are reused by the next call.
   */
  sample(now: number, lead: DriverId | null = null): Map<DriverId, Pose> | null {
    if (!this.q.length) return null;
    this.stats.frames++;
    const rt = this.renderTime(now);
    const last = this.q[this.q.length - 1];
    if (rt > ms(last) + 1) this.stats.starved++;
    this.shown = Math.min(rt, ms(last));
    const lt = Math.max(rt + this.lead, this.shownLead);
    this.shownLead = Math.min(lt, ms(last));
    // entries wholly behind the render time are no longer needed (keep the one at or before it to interpolate from)
    let i = 0;
    while (i < this.q.length - 1 && ms(this.q[i + 1]) <= rt) i++;
    if (i > 0) this.q.splice(0, i);
    this.stats.depth = this.q.length;
    this.out.clear();
    for (const id of last.poses.keys()) this.draw(id, id === lead ? lt : rt, now);
    return this.out;
  }

  /**
   * One car at server time `t` (drawn at local time `now`): between the two entries that bracket it; past the newest, dead
   * reckoned along its slot for up to EXTRAP_MS where allowed and held after that (#201); then moved by its correction offset.
   */
  private draw(id: DriverId, t: number, now: number): void {
    const q = this.q;
    let b = q.length;
    while (b > 0 && ms(q[b - 1]) > t) b--;
    const B = q[Math.min(b, q.length - 1)], A = b > 0 && b < q.length ? q[b - 1] : null;
    const pb = B.poses.get(id), mb = B.motion.get(id), pa = A?.poses.get(id), ma = A?.motion.get(id);
    if (!pb || !mb) return;   // not in that snapshot: drawn from its own state (PoseBuffer.sampled)
    let m = this.drawnMotion.get(id);
    if (!m) { m = { v: 0, throttle: 0 }; this.drawnMotion.set(id, m); }
    const lb = B.lanes?.get(id), la = A?.lanes?.get(id);
    let pose: Pose = pb;
    // the server's place along the slot at `t` (u, d, its rate in u per ms) and how far past it the car is dead reckoned
    let u = lb?.u ?? 0, d = lb?.d ?? 0, rate = 0, ahead = 0;
    const past = b === q.length && t > ms(B) + 1 ? B.tick : -1;
    if (!A || !pa || !ma) {
      m.v = mb.v; m.throttle = mb.throttle;
      if (past >= 0 && lb) {
        if (!lb.ok) this.stats.held++;
        else {
          const dt = t - ms(B);
          ahead = this.travel(lb, Math.min(dt, EXTRAP_MS));
          if (dt < EXTRAP_MS && lb.u + ahead < lb.stop) { rate = ahead / Math.max(1, dt); this.stats.extrapolated++; } else this.stats.held++;
        }
      }
    } else {
      const alpha = (t - ms(A)) / Math.max(1e-6, ms(B) - ms(A));
      let o = this.scratch.get(id);
      if (!o) { o = { x: 0, y: 0, z: 0, h: 0, roll: 0, pitch: 0 }; this.scratch.set(id, o); }
      pose = blendPose(pa, pb, alpha, o);
      m.v = ma.v + (mb.v - ma.v) * alpha; m.throttle = ma.throttle + (mb.throttle - ma.throttle) * alpha;
      if (la && lb) { u = la.u + (lb.u - la.u) * alpha; d = la.d + (lb.d - la.d) * alpha; rate = (lb.u - la.u) / Math.max(1e-6, ms(B) - ms(A)); }
    }
    const T = this.track;
    if (!lb || !T) { this.corr.delete(id); this.placed.delete(id); this.out.set(id, pose); return; }
    const mode = la && !ON_SLOT.has(la.mode) ? la.mode : lb.mode;
    const c = this.correct(id, now, t, u + ahead, d, rate, mode, past);
    const du = ahead + c.eu;
    let pl = this.placed.get(id);
    if (!pl) { pl = { u: 0, d: 0, mode }; this.placed.set(id, pl); }
    pl.u = u + du; pl.d = d + c.ed; pl.mode = mode;
    if (du === 0 && c.ed === 0) { this.out.set(id, pose); return; }
    let o = this.scratch.get(id);
    if (!o) { o = { x: 0, y: 0, z: 0, h: 0, roll: 0, pitch: 0 }; this.scratch.set(id, o); }
    this.out.set(id, shiftPose(T, pose, u, d, du, c.ed, o));
  }

  /** How far (u) a car runs along its slot at its speed in `dt` ms: the simulation's step (a lane's radius changes its arc). */
  private travel(l: Lane, dt: number): number {
    const T = this.track!;
    let u = l.u;
    for (let left = dt / 1000; left > 1e-9; left -= STEP) {
      const h = Math.min(left, STEP);
      u += slotStep(T, u, l.d, l.v, h);
      if (u >= l.stop) return l.stop - l.u;
    }
    return u - l.u;
  }

  /**
   * The car's correction offset this frame (#201). `u`/`d`: where it is drawn uncorrected (the server's place, or dead
   * reckoned from it). A step in that (new snapshots after the buffer ran dry, or the drawn clock jumping) is taken into the
   * offset, which then closes over BLEND_MS without moving the car backwards.
   */
  private correct(id: DriverId, now: number, t: number, u: number, d: number, rate: number, mode: string, past: number): Corr {
    let c = this.corr.get(id);
    if (!c) {
      c = { eu: 0, ed: 0, ru: 0, rd: 0, since: now, now, t, u, d, rate, mode, past, drawn: u };
      this.corr.set(id, c);
      return c;
    }
    const dt = now - c.now;
    if (dt <= 0) return c;   // the same frame asked again: unchanged
    const step = (c.past >= 0 && past !== c.past) || Math.abs(t - c.t - dt) > CLOCK_JUMP_MS;
    if (dt >= SNAP_MS || !ON_SLOT.has(mode) || !ON_SLOT.has(c.mode)) {
      if (c.eu !== 0 || c.ed !== 0) this.stats.snaps++;
      c.eu = 0; c.ed = 0;
    } else if (step) {
      // where it would be drawn had the previous frame's motion carried on, against where it is now
      const eu = c.eu + c.u + c.rate * dt - u, ed = c.ed + c.d - d;
      if (Math.abs(eu) > BLEND_MAX_M || Math.abs(ed) > BLEND_MAX_D) { c.eu = 0; c.ed = 0; this.stats.snaps++; }
      else if (Math.abs(eu - c.eu) > 1e-3 || Math.abs(ed - c.ed) > 1e-3) {
        c.eu = eu; c.ed = ed; c.ru = Math.min(Math.abs(eu) / BLEND_MS, BLEND_SPEED); c.rd = Math.abs(ed) / BLEND_MS; c.since = now;
        this.stats.blends++; this.stats.maxBlendM = Math.max(this.stats.maxBlendM, Math.abs(eu));
      }
    } else {
      // close the offset; a car drawn ahead never goes back while its server place moves forward (or stands), for a while
      const stuck = now - c.since >= BLEND_STUCK_MS;
      let eu = c.eu > 0 ? Math.max(0, c.eu - (stuck ? Math.min(c.ru, BLEND_CREEP) : c.ru) * dt) : Math.min(0, c.eu + c.ru * dt);
      if (c.eu > 0 && rate >= 0 && !stuck) eu = Math.min(c.eu, Math.max(eu, c.drawn - u));
      c.eu = eu;
      c.ed = c.ed > 0 ? Math.max(0, c.ed - c.rd * dt) : Math.min(0, c.ed + c.rd * dt);
    }
    c.now = now; c.t = t; c.u = u; c.d = d; c.rate = rate; c.mode = mode; c.past = past; c.drawn = u + c.eu;
    return c;
  }
}

/** `p` (a car at `u`, lateral `d`) moved `du` along its slot and `dd` across it, on the track's own geometry, into `out`. */
function shiftPose(T: Track, p: Pose, u: number, d: number, du: number, dd: number, out: Pose): Pose {
  const a = T.point3(u, d), b = T.point3(u + du, d + dd);
  out.x = p.x + b.x - a.x; out.y = p.y + b.y - a.y; out.z = p.z + b.z - a.z;
  out.h = p.h + Math.atan2(Math.sin(b.h - a.h), Math.cos(b.h - a.h));
  out.roll = p.roll + T.rollAt(u + du) - T.rollAt(u);
  out.pitch = p.pitch + Math.atan(T.slopeZ(u + du)) - Math.atan(T.slopeZ(u));
  return out;
}

/**
 * Give the mirror's cars the speed and pedal they are drawn with (#200), after a sample: the motor sound, the HUD's throttle
 * bar and the camera then follow the picture rather than the newest snapshot (which arrived 80-250 ms ahead of it). The next
 * snapshot overwrites them with its own values, and the next frame sets them back.
 */
export function applyMotion(r: Race, buf: SnapBuffer): void {
  for (const c of r.cars) {
    const m = buf.motion.get(c.id);
    if (m) { c.v = m.v; c.throttle = m.throttle; }
  }
}
