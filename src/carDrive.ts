// One car's pedals, speed and travel for one simulation step, moved out of Race.stepCar (#202). The race core steps every
// car with these, and an online page predicts its own car's speed with the very same functions (src/net/predict.ts), so
// the client's prediction can never drift from the server's physics through a second copy of it.
import { BRAKE, COAST } from './raceConst';
import { REV, REV_CAP } from './reverse';
import type { CarSetup } from './carSetup';
import type { Track } from './track';

/** how fast the throttle rises for a human driver and falls for everyone (pedal travel per second) */
export const HUMAN_RISE = 4.5;
export const THROTTLE_FALL = 9;

/** The fields of a car one step of drive reads and writes (a Car is one; so is the client's prediction of its own car). */
export interface DriveState {
  throttle: number; brake: number; v: number;
  readonly fuel: number; readonly revOn: boolean; readonly mode: string; readonly setup: CarSetup;
}

/**
 * The pedals' effect over one step of `dt` s: the throttle moves towards `thrIn` (rising at `rise`, falling at
 * THROTTLE_FALL), the brake is `brkIn`, then (off the grid) the longitudinal dynamics set the speed. `autoV`: the automatic
 * stop-and-go controller's target, which braking stops at and driving never passes (null when it is not in control).
 */
export function drive(c: DriveState, thrIn: number, brkIn: number, rise: number, autoV: number | null, dt: number): void {
  c.throttle += Math.max(-THROTTLE_FALL * dt, Math.min(rise * dt, thrIn - c.throttle));
  c.brake = brkIn;
  if (c.mode === 'grid') return;
  const thr = c.fuel > 0 ? c.throttle : 0;
  const v0 = c.v;
  if (c.revOn && brkIn > 0) {
    // reverse gear: back up gently to the cap (a car still rolling forward is braked to rest first)
    c.v = v0 > 0 ? Math.max(0, v0 - BRAKE * dt) : Math.max(-REV_CAP, v0 - REV.acc * dt);
  } else if (v0 < 0) {
    // rolling backwards without reverse drive: Brake or Throttle stop it, releasing coasts it to rest; never a sign flip in one step
    c.v = Math.min(0, v0 + (thrIn > 0 || brkIn > 0 ? BRAKE : COAST) * dt);
  } else {
    // the car's own setup (#133): drive and drag are its preset's, braking and coasting are everyone's
    const S = c.setup;
    const push = thr * S.acc * Math.max(0, 1 - v0 / S.vmax);
    const decel = (1 - thr) * COAST + brkIn * BRAKE + S.drag * v0 * v0;
    c.v = Math.max(0, v0 + (push - decel) * dt);
  }
  // the controller tracks its target: braking stops at it, driving never passes it
  if (autoV !== null && v0 >= 0) c.v = v0 > autoV ? Math.max(c.v, autoV) : Math.min(c.v, autoV);
}

/** How far along its slot (u) a car at lateral offset `d` runs at speed `v` in `dt` s from `s`: its lane's radius changes the arc. */
export function slotStep(T: Track, s: number, d: number, v: number, dt: number): number {
  return (v * dt) / Math.max(0.3, 1 - T.curvature(s) * d);
}
