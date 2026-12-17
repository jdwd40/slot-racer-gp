// Rear-end rebound (#216): the striking car of a fresh rear-end contact on the racing lanes bounces backwards, by more the
// harder it closed, and a hard enough hit de-slots it. Race.collide() applies it once every contact of the step has been
// resolved (and judged), so penalties, voided laps and the struck car's push are unchanged, and a car rebounding never
// counts as backing into another contact of the same step, whatever order the pairs are taken in. It applies with stop-and-go penalties off too.
//
// The kickback is only a backward speed: the car then rolls back through the usual step (slotStep / reverseTravel), which
// marks how far it had got (revMark), so driving forward again never re-awards a lap, sector checkpoint, switch or pit
// request decision, and a car behind it stops it like any car backing into another (Race.collide, `backing`).
import type { Car, Race } from './race';

export const REBOUND = {
  minRel: 1,        // closing speed (m/s) below which a contact is a shuffle and has no kickback
  k: 0.4,           // backward speed given per m/s of closing speed
  cap: 8,           // fastest backward rebound (m/s)
  deslotRel: 16,    // closing speed that de-slots the striking car on a straight
  cornerFrom: 0.5,  // cornering load (latRatio: lateral demand over grip) from which a corner lowers that threshold...
  cornerCut: 0.7,   // ...by up to this share at the grip limit (latRatio 1)
};

/** The closing speed that de-slots `c`: lower the nearer its cornering load (Race.stepCar's latRatio) is to its grip limit. */
export function deslotRel(c: Car): number {
  const near = Math.max(0, Math.min(1, (c.latRatio - REBOUND.cornerFrom) / (1 - REBOUND.cornerFrom)));
  return REBOUND.deslotRel * (1 - REBOUND.cornerCut * near);
}

/** The backward speed a striking car is given for closing at `rel` (0 below REBOUND.minRel). */
export const reboundSpeed = (rel: number): number => (rel < REBOUND.minRel ? 0 : Math.min(REBOUND.cap, REBOUND.k * rel));

/**
 * A fresh contact in which `rear` closed on `front` at `rel` m/s, neither car backing. Only on the racing lanes: pit-lane
 * queues, a committed lane change (never reversed) and the squeeze priority queue keep the plain contact resolution.
 */
export function rearImpact(r: Race, rear: Car, front: Car, rel: number): void {
  if (rear.mode !== 'race' || front.mode !== 'race' || rear.change || rel < REBOUND.minRel) return;
  if (r.squeezeQ.includes(rear) || r.squeezeQ.includes(front)) return;
  if (rel >= deslotRel(rear)) { r.deslot(rear); return; }
  rear.v = -reboundSpeed(rel);
  // the contact's overlap correction (under a car length) may already have put it back behind a point it reached this step:
  // nothing short of that is decided again when it drives on. Not hiU: a stall recovery or tow leaves that up to a lap ahead
  rear.revMark = Math.max(rear.revMark ?? -Infinity, Math.min(rear.hiU, rear.u + r.T.CAR_LEN));
}
