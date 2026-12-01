// Fixed-step simulation clock. requestAnimationFrame decides when we draw; this
// decides how much race time that wall time is worth. Policy: docs/timing.md.
export const STEP = 1 / 60;      // seconds per simulation step (Race.update runs it as two 1/120 s sub-steps)
export const MAX_GAP = 0.25;     // longest callback gap that counts in full; 2.5x the 100 ms of 10 FPS
/** per-callback catch-up limit: the remainder is under one step, so MAX_GAP can never owe more than this */
export const MAX_STEPS = Math.round(MAX_GAP / STEP);

export class FixedStepper {
  /** wall time banked towards the next step; always below STEP between callbacks, so no backlog can build */
  private acc = 0;
  private last: number | null = null;
  /** seconds of wall time thrown away by MAX_GAP (diagnostics only) */
  dropped = 0;

  /** how far presentation sits between the last two simulation states, 0..1 */
  get alpha(): number { return this.acc / STEP; }

  /** Forget the time baseline: the next callback counts zero elapsed time, so nothing before it is replayed. */
  rebase(): void { this.last = null; }

  /**
   * One animation callback. Runs every step owed while `active()` holds and returns how many ran.
   * If a step ends the simulated session the steps left over are dropped, not saved for later.
   */
  frame(now: number, active: () => boolean, step: (dt: number) => void): number {
    if (!active()) { this.rebase(); return 0; }
    const gap = this.last === null ? 0 : Math.max(0, (now - this.last) / 1000);
    this.last = now;
    const kept = Math.min(gap, MAX_GAP);
    this.dropped += gap - kept;
    this.acc += kept;
    let steps = 0;
    while (this.acc >= STEP) {
      this.acc -= STEP;
      step(STEP);
      steps++;
      if (!active()) { this.acc %= STEP; this.rebase(); break; }
    }
    return steps;
  }
}

/** the drawn placement of a car; presentation only, never fed back into the simulation */
export interface Pose { x: number; y: number; z: number; h: number; roll: number; pitch: number; }

/** further than any car travels in one step (about 0.5): a marshal respawn or tow, which must not be drawn as a slide */
const SNAP_DIST = 2;

/**
 * Placement `alpha` of the way from one simulation state to the next. With `out` (#187) the blend is written into it and `out`
 * is returned, so the per-frame path reuses one Pose per car instead of allocating; a snap still returns `b` itself.
 */
export function blendPose(a: Pose, b: Pose, alpha: number, out?: Pose): Pose {
  if ((b.x - a.x) ** 2 + (b.y - a.y) ** 2 > SNAP_DIST ** 2) return b;
  const turn = Math.atan2(Math.sin(b.h - a.h), Math.cos(b.h - a.h)); // shortest way round
  const o = out ?? { x: 0, y: 0, z: 0, h: 0, roll: 0, pitch: 0 };
  o.x = a.x + (b.x - a.x) * alpha; o.y = a.y + (b.y - a.y) * alpha; o.z = a.z + (b.z - a.z) * alpha;
  o.h = a.h + turn * alpha; o.roll = a.roll + (b.roll - a.roll) * alpha; o.pitch = a.pitch + (b.pitch - a.pitch) * alpha;
  return o;
}

/** Copy a pose's fields into `out` (#187: the per-step snapshot of every car reuses its Pose objects). */
export function copyPose(p: Pose, out: Pose): Pose {
  out.x = p.x; out.y = p.y; out.z = p.z; out.h = p.h; out.roll = p.roll; out.pitch = p.pitch;
  return out;
}

/**
 * The poses the frame loop draws (#187), kept in objects reused frame after frame: each car's pose before the latest
 * simulation step (`prev`), the Pose each car blends into, and the array of drawn poses handed to the view and camera.
 * A car's own state stands in for its pose where nothing is blended (it is only read from there).
 */
export class PoseBuffer {
  prev: Pose[] = [];
  private into: Pose[] = [];
  private readonly drawn: Pose[] = [];
  constructor(cars: readonly Pose[]) { this.reset(cars); }

  /** A new race: fresh poses for its cars. */
  reset(cars: readonly Pose[]): void {
    this.prev = cars.map((c) => copyPose(c, { x: 0, y: 0, z: 0, h: 0, roll: 0, pitch: 0 }));
    this.into = cars.map((c) => copyPose(c, { x: 0, y: 0, z: 0, h: 0, roll: 0, pitch: 0 }));
  }

  /** Before a simulation step: remember where every car is (in place; rebuilt only if the field changed size). */
  snapshot(cars: readonly Pose[]): void {
    if (this.prev.length !== cars.length || this.into.length !== cars.length) { this.reset(cars); return; }
    for (let i = 0; i < cars.length; i++) copyPose(cars[i], this.prev[i]);
  }

  /** Offline: each car `alpha` of the way from its previous pose to its live state. */
  blend(cars: readonly Pose[], alpha: number): Pose[] {
    if (this.prev.length !== cars.length || this.into.length !== cars.length) this.reset(cars);
    const out = this.drawn;
    out.length = cars.length;
    for (let i = 0; i < cars.length; i++) out[i] = blendPose(this.prev[i], cars[i], alpha, this.into[i]);
    return out;
  }

  /** Online: each car's buffered snapshot pose, or its own state where the snapshot has none. */
  sampled<C extends Pose & { id: string }>(cars: readonly C[], at: ReadonlyMap<string, Pose> | null): Pose[] {
    const out = this.drawn;
    out.length = cars.length;
    for (let i = 0; i < cars.length; i++) out[i] = at?.get(cars[i].id) ?? cars[i];
    return out;
  }
}
