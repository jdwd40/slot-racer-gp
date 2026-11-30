import type { Car, Controls, Race } from './race';
import { PIT_Q } from './pitConst';
import { PEN } from './raceConst';
import { outOfTraffic } from './traffic';

const BRAKE_CHECK = {
  window: 0.4,       // seconds from the brake press to impact
  minSpeed: 8,      // m/s at the brake press
  gap: 3.5,         // maximum clear bumper gap in metres
  maxClosing: 2,    // exclude followers already closing too quickly
};

function sharesLane(r: Race, a: Car, b: Car): boolean {
  return Math.abs(a.d - b.d) < r.T.CAR_W && Math.abs(a.z - b.z) <= 1;
}

function clearStraight(r: Race, front: Car): boolean {
  const s = r.s(front);
  const look = Math.max(12, front.v * 0.9);
  if (r.T.ahead(s, r.T.SQ_Q0) <= look || r.T.inRange(s, r.T.SQ_Q0, r.T.SQ_Q3)) return false;
  for (let d = 0; d <= look + 1; d++) if (r.T.curvature(s + d) !== 0) return false;
  return !r.cars.some((o) => {
    if (o === front || outOfTraffic(o) || (o.mode !== 'race' && o.mode !== 'pitlane')) return false;
    const distance = r.T.ahead(s, r.s(o));
    return distance <= look && (sharesLane(r, front, o) || o.change?.to === front.laneSide);
  });
}

/** Hold evidence from the brake press until collision judging, using inputs and positions before either car moves. */
export class BrakeChecks {
  private readonly pending = new Map<Car, { rear: Car; until: number }>();

  observe(r: Race, inputs: Controls): void {
    for (const [front, { rear, until }] of this.pending) {
      if (r.t > until || front.change || rear.change || !sharesLane(r, front, rear)) this.pending.delete(front);
    }
    for (const front of r.cars) {
      if (!front.human || front.mode !== 'race' || front.finished || front.brake || !r.inputOf(front, inputs).down) continue;
      if (front.sgCtl || front.pitHold || front.squeezeHold || front.change || front.cutT > 0 || front.graceT > 0 || outOfTraffic(front)) continue;
      if (front.v < BRAKE_CHECK.minSpeed || front.fuel < 0.05) continue;
      const s = r.s(front);
      if (front.laneSide < 0 && front.pitReq && r.T.ahead(s, r.T.PIT_IN0) < PIT_Q.approach) continue;
      const rear = r.cars.find((o) => {
        if (o === front || o.mode !== 'race' || o.finished || o.change || o.laneSide !== front.laneSide || outOfTraffic(o)) return false;
        const gap = r.T.gapS(r.s(o), s) - r.T.CAR_LEN;
        return gap >= PEN.separateGap && gap <= BRAKE_CHECK.gap && sharesLane(r, front, o)
          && o.v >= BRAKE_CHECK.minSpeed && o.v - front.v <= BRAKE_CHECK.maxClosing;
      });
      if (rear && clearStraight(r, front)) this.pending.set(front, { rear, until: r.t + BRAKE_CHECK.window });
    }
  }

  matches(r: Race, front: Car, rear: Car): boolean {
    const evidence = this.pending.get(front);
    if (evidence?.rear !== rear || r.t > evidence.until || rear.change || front.sgCtl || front.pitHold || front.squeezeHold) return false;
    this.pending.delete(front);
    return true;
  }
}

function timePenalty(r: Race, c: Car, message: string): void {
  r.clearStopGo(c);
  c.timePen += PEN.timeSeconds;
  r.pmsg(c, message, 'bad', { n: PEN.timeSeconds });
}

/**
 * What an offence was for: `rear` the car behind ran into `other`, `cut` it changed lanes into `other`, `brake` it brake-checked
 * `other` (#182, rules race-core-2026.11.10). All three share one strike count: two warnings, then a stop-and-go.
 */
export type OffenceCause = 'rear' | 'cut' | 'brake';

/**
 * One at-fault contact. Since #185 (rules race-core-2026.11.11) it counts while a stop-and-go is already owed too: the event
 * then carries `owed: true`, strikes 1 and 2 are the usual warnings, and the third adds the fixed time penalty (PEN.timeSeconds)
 * to the result instead of a second stop. The owed stop is untouched, and the strikes reset as after any award.
 */
export function collisionOffence(r: Race, c: Car, other: Car, cause: OffenceCause): void {
  if (c.status !== 'running' || c.finished) return;
  const n = ++c.offences;
  const owed = c.sgOwed > 0 ? { owed: true as const } : {};
  if (n < 3) { r.emit({ type: 'offence', car: c, other, n, cause, stop: false, ...owed }); return; }

  c.offences = 0;
  if (c.sgOwed > 0) {
    r.emit({ type: 'offence', car: c, other, n, cause, stop: false, owed: true });
    c.timePen += PEN.timeSeconds;   // announced from the event (pen.timeOwed), which names the contact
    return;
  }
  const due = r.firstReachableAppr(c);
  if (!r.practice && due > r.targetLaps) {
    r.emit({ type: 'offence', car: c, other, n, cause, stop: true });
    timePenalty(r, c, 'msg.sgTimeLate');
    return;
  }
  c.sgDue = due; c.sgDeferred = false; c.sgServed = 0; c.sgOwed = PEN.stopSeconds;
  if (c.human) { c.routeHold = -1; r.syncRoute(c); }
  r.emit({ type: 'offence', car: c, other, n, cause, stop: true });
}

/** A final-lap car already in the queue can take time if there is too little race time left to serve the stop. */
export function convertQueuedStop(r: Race): void {
  if (r.practice || r.pit.box < 0) return;
  const remaining = Math.min(r.timeLimit, r.firstFlagT < 0 ? Infinity : r.firstFlagT + r.finishWindow) - r.raceTime;
  if (remaining <= 0 || remaining === Infinity) return;
  const holder = r.cars.find((c) => c.idx === r.pit.box);
  if (!holder?.sgServing) return;
  const toFlag = r.T.ahead(r.T.PEN_S, r.T.FINISH_S) / r.T.PIT_SPEED;
  let stopsAhead = Math.max(0, holder.sgOwed - holder.sgServed);
  for (const idx of r.pit.order.slice(r.pit.order.indexOf(holder.idx) + 1)) {
    const c = r.cars.find((o) => o.idx === idx);
    if (!c || c.status !== 'running' || c.mode !== 'pitlane' || c.sgOwed <= 0) continue;
    const earliest = stopsAhead + c.sgOwed + toFlag;
    if (c.crossed === r.targetLaps && !c.svcBreach && c.pitWait === 'queued' && remaining < earliest) {
      timePenalty(r, c, 'msg.sgTimeQueue');
    } else {
      stopsAhead += c.sgOwed;
    }
  }
}
