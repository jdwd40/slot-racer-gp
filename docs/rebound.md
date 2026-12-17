# Rear-end rebound and impact de-slot (#216)

When a car runs into the back of another on the racing lanes, the **striking car bounces backwards**, by more the harder it closed, and a hard enough hit **de-slots** it. The model is in `src/rebound.ts` (`REBOUND`, `reboundSpeed`, `deslotRel`, `rearImpact`), applied by `Race.collide()` once every contact of the step has been resolved and judged, so a car already rebounding never counts as backing into another contact of the same step, whatever order the pairs are taken in. It is part of the shared race core, so offline races and the room server run the same thing, and it applies whatever the race rules are, including with stop-and-go penalties off ([race-rules.md](race-rules.md)).

## The impact

A fresh rear-end contact (the pair was clear of each other before, so one impact is one rebound) in which neither car is backing up, closing at `rel` m/s:

| Closing speed | What the striking car does |
| --- | --- |
| below `minRel` (1 m/s) | nothing new: a shuffle, resolved as before |
| `minRel` and up | is sent backwards at `k × rel` (0.4 per m/s), at most `cap` (8 m/s); then it rolls to rest, faster if the driver presses Throttle or Brake (the usual rolling-back rule in `src/carDrive.ts`) |
| `deslotRel(car)` and up | de-slots (the usual crash, marshal and re-slot) |

The struck car is pushed on forwards as it always was. Coasting, a 2 m/s tap rolls the striker back a few centimetres and a 12 m/s hit more than a metre (`test/rebound.test.ts`).

**De-slot threshold.** On a straight it is `deslotRel` = 16 m/s. In a bend it falls with the striker's cornering load, the same `latRatio` (speed² × curvature over grip and banking) that `Race.stepCar` uses for ordinary de-slots: from a load of 0.5 it falls linearly to 30 % of that (4.8 m/s) at the grip limit (load 1). A 10 m/s hit is survived on a straight and at low speed in a bend, but de-slots a car taking the same bend fast near its limit.

## What a rebound never does

- **Award progress.** The rebound is only a backward speed: the car then rolls back through the usual step (`slotStep`, `reverseTravel`). `rearImpact` sets the car's `revMark` to where it touched (at most a car length ahead of where the contact left it, never a stale furthest point after a stall recovery or tow), so when it drives on, nothing short of that is decided again: no second lap (laps count from the furthest crossing anyway), sector checkpoint, lane switch or optional-fuel deferral. Pit entry is a physical forward crossing, which rolling backwards never is.
- **Pass through a car behind.** A car rolling back into the car behind is a car backing into it (`Race.collide`, `backing`): it stops against that car, takes the whole overlap correction, neither car is sent backwards, and the contact is never judged, so the car behind is not blamed.
- **Void a lap by itself.** Reversing (reverse gear) still voids the lap; rolling back from a rebound does not (`reverseTravel` voids it only with `revOn`). The contact that caused it is judged as before, so a counted contact still voids both laps, and a contact under grace (#76) still does not.

## Contact that is unchanged

- **Pit lane.** Pit-lane queue contact keeps the plain resolution: nobody is sent backwards.
- **Reversing.** A car backing into another stops against it, as before.
- **Lane changes and the squeeze.** A striker in a committed lane change (which is never reversed) and any contact involving a car in the squeeze priority queue keep the plain resolution too.

## Versions

`RULES_VERSION` is `race-core-2026.12.1` (was `race-core-2026.11.11`): results with rear-end contact change, so the room server must be upgraded first and personal bests on the server start a new set ([online-server.md](online-server.md)). `PROTOCOL_VERSION` stays 2: the rebound travels as each car's ordinary speed and position, and the de-slot as the usual `deslot` event. No snapshot or message field was added.
