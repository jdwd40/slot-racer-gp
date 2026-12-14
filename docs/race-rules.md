# Race rules: stop-and-go and fuel on or off (#212)

Two independent switches, chosen before a race and fixed for it. They live in `src/raceRules.ts` (`RaceRules`, `DEFAULT_RULES`, `OFFLINE_RULES`, `rulesOr`) and are shared by the race core, the browser and the room server.

**Defaults (#215).** A fresh **offline** setup (title races and new championships) starts with **both off** (`OFFLINE_RULES`); the driver can turn either on, independently, before starting. **Online** rooms keep **both on** (`DEFAULT_RULES`, the game exactly as it was before #212): the online menu, a hosted lobby and the room server default to it, and a race or a value with a rule missing reads as on (`rulesOr`).

| Rule | Off means |
| --- | --- |
| **Stop-and-go** | Contact still moves the cars and still voids the lap for records, but no car is judged for it: no warnings, no stop-and-go, and none of the fallback time penalties (`msg.sgTimeLate`, `msg.sgTimeQueue`, the +10 s for a third strike while a stop is owed). `Race.offence()` returns before `collisionOffence()`; brake checks are never struck either. |
| **Fuel** | No car's tank drains (`Race.move()`), so nobody runs dry, is towed for fuel, plans a fuel stop (AI) or sees the low-fuel warning. Pit asks for no fuel stop: it says *Fuel is off this race — no fuel stops* (`msg.pitNoFuel`) and changes nothing, or *Pit stop required* when a stop-and-go is owed, which is routed to the pit lane as usual. The HUD hides the fuel bar, its percentage and laps-left figure, and the touch Pit button shows `no fuel` (dimmed, dotted border) until a stop-and-go is owed. The pit lane, the penalty box and the bays still work: a stop-and-go is served in the box and the car leaves with no bay visit. |

All four combinations are covered in `test/raceRules.test.ts`, including serving a stop-and-go with fuel off and making a fuel stop in the car's own bay with penalties off. Practice already has no fuel burn and no rivals, so it shows no rules.

## Choosing them

- **Title:** a **Race rules** link in the row with Settings and How to play opens a panel with a **Stop-and-go** and a **Fuel** switch (`role="switch"`, each showing On or Off) and a note on what each turns off. While a rule is off (so by default) the link names the rules (`Race rules · Stop-and-go Off · Fuel Off`). It is a link rather than a row beside Race length so Start Race stays on screen without scrolling on a 360×640 phone (`titlelayout`). The choice is remembered on the device (`srgp.offlineRules`; both off until changed). It is kept apart from the online menu's (#215). Changing it rebuilds the grid shown behind the menu, like the length and setup.
- **Championship:** a new championship keeps the rules it starts with for every round (`Championship.rules`; saves from before #212 load with both on). The Continue button names them when one is off.
- **Online menu:** its own switches (remembered as `srgp.rules`, where #212 kept every choice; both on until changed) set the rules of a new room, a connected solo race or a connected championship's first round; later rounds of that championship keep the rules it started with (`srgp.cchampRules`, by championship id).
- **Lobby:** the host has the switches. Every other driver sees the rules as text (`Stop-and-go On · Fuel Off`) before Ready, and a change clears their Ready like any other settings change. The server applies the same rules to every car, AI included. They cannot change during a race (`bad_state`); a rematch keeps them, and the host may change them again on the results screen.

## Online

- `RoomSettings.stopGo` and `RoomSettings.fuel` (booleans) on `create` and `settings`. A current server always includes both in `PublicRoom.settings` and in the result envelope's `settings`; it lists them as `toggles: ['stopGo', 'fuel']` in `welcome`.
- A page sends them only to a server whose `welcome` lists `toggles` (`NetSession.withToggles`): an older server's parser refuses unknown settings keys, so against it they are dropped and the room races with both on. A room from such a server shows no rules row.
- The race snapshot carries `rules` only when one is off. A race with both on streams exactly the bytes it did before, and its result envelope differs only by the two settings keys (`test/server/snapwire.test.ts` pins both). The mirror builds its `Race` with the snapshot's rules, which is how the HUD knows to hide fuel.
- `PROTOCOL_VERSION` stays 2 and `RULES_VERSION` is unchanged: a race with both rules on is the same race as before, and a race with one off says so in its envelope, the way race length does (#132).
