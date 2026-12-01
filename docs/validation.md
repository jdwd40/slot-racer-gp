# Browser validation

Repeatable checks of the real game in a real browser, what they showed, and what is still open.

**The accelerated-hardware item is outstanding, so the validation issue stays open.** The build host has no GPU. Every browser result below is a SwiftShader diagnostic. Nothing here shows real-time smoothness on any hardware.

## Procedure

Needs Node 22 (`.nvmrc`), `npm ci`, and a Chromium for Playwright. `playwright-core` is pinned to 1.64.0 and downloads nothing on install, so run `npx playwright-core install chromium` once, or pass `--channel chrome` to use an installed Chrome. Every browser context is a new throwaway profile, so existing browser data is neither read nor changed. Saves are test fixtures.

```bash
npm run check:browser                                # build, then every scenario
node scripts/browser-check.mjs race controlled       # chosen scenarios on the existing dist/
npm run check:perf -- --label updated --machine "<name>"   # frame-time capture of dist/
node scripts/browser-check.mjs compare <baseline.json> <updated.json>
node scripts/browser-check.mjs tracks --url https://slotrush.jdwd40.com/   # production, records /REVISION
```

**The `window.__game` hook (#146).** The checks drive the game through `window.__game` (`advance`, `startSession`, `qaNetLobby`, `netDrop`, `setLocalSlot`, live `race` and `net`, ...). That full hook is exposed only in a dev server (`npm run dev`), a QA build (`VITE_QA=1 npm run build`) or on any build opened with `?qa=1` in the URL. A default build, which is what production ships (`VITE_ONLINE=1`, no `VITE_QA`), opened without the flag gets only a minimal, frozen, read-only `window.__game`: `screen`, `online`, `preset`, `mode` and `hook: 'minimal'`, with no functions or setters. `scripts/browser-check.mjs` and `scripts/online-check.mjs` append `?qa=1` to every page they open, so they run unchanged against `dist/`, `dist-online/` and a deployed site (`--url`). In a page with the full hook, `__game.hook` says why: `dev`, `build` or `url`. The 3D view is a chunk loaded after the title (#147): `__game.view3d` is `loading`, `ready`, `failed` or `nogl`, and every page the checks open waits for `ready` along with the title (`booted` in `scripts/browser-check.mjs`), so `startSession` and `advance` act at once. The `qahook` scenario checks the gate itself: without the flag the minimal hook and nothing else (no `advance`, `startSession`, `qaNetLobby`, `netDrop` or `setLocalSlot`), every write refused, then the full hook with `?qa=1`. On a dev server or a `VITE_QA` build, its first half is reported unavailable. The gate is `src/qaHook.ts`, unit-tested in `test/qaHook.test.ts`. To use the hook by hand on the live site, open `https://slotrush.jdwd40.com/?qa=1`. It only drives that browser's own page. Online races stay server-authoritative.

The full check is not part of CI: it needs a browser and takes about 11 minutes. Only the short `smoke` scenario is (#145): `npm run check:smoke` on the already built `dist/`, run by the CI `check` job on the `VITE_ONLINE=1` production build right after it is built and before it is packaged, so a failure leaves no artifact and the static deploy cannot run. It opens the page as a visitor does (no `?qa=1`, so only the minimal `__game`), answers same-origin `/api/` requests with an in-page stub that reports the service as not ok (no room server, no VPS), checks the title is up with Start Race on screen at 1280×800, clicks Start Race and waits for the race drawn by the lazily loaded 3D view, and fails on any page or console error. CI installs Playwright's headless Chromium shell for the locked `playwright-core` (`npx playwright-core install --with-deps --only-shell chromium`; not cached). Locally on the shared 4-core build host the smoke took about 40 s end to end (37 to 43 s over five passing runs, including the preview server and browser start), most of it SwiftShader drawing the first race frames; a negative control with the 3D chunk replaced by a throwing one failed it in 30 s. `test/ciworkflow.test.ts` keeps the smoke step in `check`, between the build and the packaging, with a step time-out and no way to skip it. Output goes to `.qa/browser-check/` (git-ignored) unless `--out` is given. Each report records the commit, public `/REVISION` for `--url` runs, browser, OS, WebGL renderer, hardware or software status, viewport, drawing-buffer size, DPR, track, car, camera and preset.

**Bounds:** every run has a hard limit (`--max-minutes`, default 25) and exits with code 2 if it is reached. Each scenario also has its own driving budgets. Exit 0 means every check passed, and 1 means a check failed.

Functional runs default to 480×270 at Low so SwiftShader can run them. Perf captures default to 1280×720 at Balanced, DPR 1, 120 s active with one 2 s pause.

| Scenario | How it runs | Covers |
| --- | --- | --- |
| `race` | Real frames and real keys, no scripted state | Clubman Park, Sunburst, 13 laps: countdown, throttle, brake, lane request, camera, pause and resume, pit request, entry, service and exit, finish, results, restart, clock policy |
| `controlled` | Scripted set-up with `__game.advance`, then real frames and keys | De-slot and recovery, warning, stop-and-go served, and unserved (disqualified at the flag), blur, hidden tab, 1.5 s stall, resize, restart |
| `routing` | Scripted placement, then real frames and keys | Pit and stop-and-go outside routing: Space override, HUD chips and arrows, fuel stop, serve, and pit entry from the inside lane on every circuit |
| `practice` | Real keys, fixture saves | Valid lap, PB, ghost save and replay, invalid lap, reload |
| `championship` | Fixture saves, race skipped by script | Continue, round stored once, reload, damaged saves |
| `tracks` | Real frames | Every configured circuit loads and draws in both camera views |
| `touch` | Chromium touch emulation and real mouse and keys, some scripted placement | Touch setting, multi-touch, release paths, lifecycle, Lane and Pit parity with the keyboard, touch-only flow, layouts. See [touch controls](touch.md) |
| `responsive` | Chromium mobile emulation at DPR 2, 1440×900 desktop, some scripted state | HUD and menus at 360×640, 390×844, 640×360, 844×390 and 768×1024, desktop geometry, rotation and browser bars with input held, overlays, keyboard, safe areas, Practice and Championship by touch, frame and press timing. See [responsive layouts](responsive.md) |
| `touchrace` | Real frames, emulated touch only, 844×390 | Clubman Park, 13 laps on the pad: fuel stop, finish, results, Race Again |
| `reverse` | Scripted placement, then real keys and emulated touch | Hold-Brake reverse: HUD cue, overshot box and bay, blur and resume, touch Brake and pointer cancel. See [reverse](reverse.md) |
| `queue` | Scripted placement, then real keys and emulated touch at 844×390 | Shared pit queue: Queued behind the box on Throttle alone, Brake held through the hold, Waiting for bay, a latched bay exit, Waiting for clear exit at the pit exit, the same on the touch pad. See [pit queues](pit-queue.md) |
| `service` | Scripted placement, then real keys and emulated touch at 360×640 and 640×360 | Service obligations: request, N and touch Defer, route release and re-arm, refused toggles, latched breach, DQ on the results screen and in a championship round, Defer layout, final lap with the box occupied. See [service obligations](penalties.md) |
| `lastchance` | Scripted placement, then real keys at 1280×720 and emulated touch at 390×844 and 844×390 | Last-chance warning (#65): a fuel stop committed by the override, then `msg.pitThisLap` at the line, the `PIT THIS LAP — or DQ` chip first and clear of the pad, the Space warning, and the breach chip replacing it. See [service obligations](penalties.md#last-chance-warning) |
| `stall` | Scripted placement, then real keys at 1280×720 and emulated touch at 844×390 and 390×844; the race is held still for each check and screenshot | Stopped-on-track recovery (#69): the `MOVE YOUR CAR · PITS IN n` chip first and the status line, clear of every pad control; Throttle cancelling it; a second stop counting 3, 2, 1 and moving the car to its own bay with "Stopped on track — moved to pits"; Throttle held through the recovery not leaving (Release Throttle, `lift off`); Ready, then a fresh press waiting for a blocked exit, then leaving and handed back past the pit exit. See [stopped-on-track recovery](auto-bay.md#stopped-on-track-recovery) |
| `autobay` | Scripted placement, then real keys and emulated touch at 844×390 and 1024×768 | Automatic bay visits: bay paint for every livery, P and Throttle held into the car's own bay, Release Throttle, Ready, one tap to leave with refuelling stopped, a blocked bay merge with Esc and blur, a key held across a blur, a blocked pit exit, a combined visit, help text, the touch Throttle cue and chip clear of the pad. See [automatic bay visits](auto-bay.md) |
| `autosg` | Scripted placement, then real keys and emulated touch at 844×390 | Automatic stop-and-go: Armed, Auto entry, Queued, Serving countdown, Leaving pits and the exit handover on Throttle alone or Brake held, no reverse after the handover, N and touch Defer, pause mid-service, help text, chip clear of the pad. See [automatic stop-and-go](auto-stop-go.md) |
| `localslot` | Scripted session setup, then real keys at the default viewport | The local driver in grid slot 2: its number and bay, Throttle drives it, follow camera and full-view marker on it (not car 0), one HUD standings row marked You, HUD position and fuel from it, only its bay tagged You, full motor volume for it alone, P routes only it and shows its toast; slot 0 again restores the solo grid. See [multiplayer race core](multiplayer-core.md) |
| `gfxcost` | Fixture-stored preset, real frames, preset clicks on the title | What the renderer reports (#167): loaded at Low, no MSAA (`getContextAttributes().antialias`), shadow pass off and no shadow map; Low to Balanced in the session brings the 2048² shadow map back at once with MSAA still off; three round trips free the map each time and leave the texture count unchanged; loaded at Balanced or High, MSAA and the 2048² map as before. See [graphics presets](graphics.md) |
| `rendercost` | Low preset stored before load, real frames on a steady 60 Hz clock (each frame handed a timestamp 1/60 s after the last), `__game.disposeView` / `loadView` | Render-loop cost (#187): JS allocated per frame during a race from Chromium's sampling heap profiler, split by chunk and, on an unminified build (`vite build --minify false`), by what `frame()` called; the minimap redrawn at about 20 Hz (every third frame), not every frame; live WebGL objects at load; three teardown and rebuild cycles: the renderer counts no geometry and at most its own PBR lookup texture once the scene, environment map and shadow map are freed, the lost context is left only three.js's own per-renderer objects, and every rebuild holds the same objects. `--dist` runs it on a baseline build (no `disposeView` there: the teardown checks are unavailable) |
| `racelength` | Real frames, mouse and keys at 1280×800, emulated touch at DPR 2 from 360×640 to 768×1024; the flag is reached by scripted placement | Race-length presets (#132): the title selector (labels, default Standard, arrow keys, remembered over a reload), a Sprint race flagged on lap 5 with every car classified at 5 laps and the results naming the length, practice without a target, a championship keeping Endurance through resume while the selector changes and an older save racing Standard, the selector at 44 px or more on one row with no overflow at every phone size, the touch HUD showing `26/26` with nothing overlapping, and the lobby's host selector and guest label (and no selector on an older server). See [race length](race-length.md) |
| `carsetup` | Real frames, mouse and keys at 1280×800, emulated touch at DPR 2 from 360×640 to 768×1024, socketless lobbies from `__game.qaNetLobby`; flags reached by scripted placement | Car setups (#133): the title selector (labels, default Balanced, the chosen setup's strength and cost in words, arrow keys, remembered over a reload, one row with no overflow), a Grip race with Balanced AI and results labelling every car's setup, a legacy ghost challenged with Balanced only, leaderboards filtered and labelled by setup, a championship's setup changed between rounds and not in its race menu, the selector at 44 px or more at every phone size, and the lobby: every driver's and AI's setup in words, the driver's own selector (40 px+), a tap choosing, a room locked to Balanced by an older page, and no selector on an older server. See [car setup](car-setup.md) |
| `debrief` | Real frames, mouse and keys at 1280×800, emulated touch at DPR 2 at 360×640, 640×360 and 390×844, socketless server results from `__game.qaNetResult`; flags reached by scripted placement | Post-race debrief (#134): the local results card with the debrief expanded under the standings on a desktop and folded under its takeaway on a phone (a tap expands it), its figures equal to the race core's frozen summary (a scripted de-slot), the personal best compared with the value read before the race and a rematch starting from zero against the new one, a championship round's debrief, the online card with a server debrief, a signed-in baseline matched on circuit version, mode, rules, setup and tuning, a DQ's takeaway, and an older server's result shown as unavailable; Race Again, Menu, Continue and Leave visible and on top throughout. See [race debrief](race-debrief.md) |
| `netbanner` | Socketless lobby from `__game.qaNetLobby` (online is off in this build), emulated phones at DPR 2 and a desktop | The reconnect banner in the lobby (#64) at 640×400, 360×640, 844×390 and 1280×800: the seat wording, no overlap with the room heading, `#l-code` or `#l-copy`, the card starting below the banner, and both gone once connected again. See [online client](online-client.md) |
| `qahook` | The build opened without and then with `?qa=1` | The debug hook gate (#146): without the flag only the minimal read-only `__game` (`screen`, `online`, `preset`, `mode`, `hook`), no full-hook key, no functions or setters, frozen, and a set, added key, delete, nested change or replacement of `window.__game` refused; with `?qa=1` the full hook, which starts and advances a race. Run it on the production-style build: `VITE_ONLINE=1 npx vite build && node scripts/browser-check.mjs qahook` (with a local room server on port 8787, or the page logs a failed `/api/health` and the error check fails) |
| `boot` | The build at 960×540 with the 3D view's chunk held back, then refused, by the browser's network | The split boot (#147): Three.js and the race view (`src/view3d.ts`) are a chunk of their own, requested right after the title. Held back: the title renders with no canvas, Leaderboards and back work, Start Race stays on the title saying the race view is loading, then reaches the race when the chunk arrives. Refused (an old tab after a deploy removed it, or no connection): the title stays up with a short error and Reload / Try again, Start Race does not blank the page, and Try again once the network is back loads the view and the race starts |
| `smoke` | The build opened without `?qa=1` at 1280×800, `/api/` stubbed in the page, one real click | The CI smoke (#145, `npm run check:smoke`): the title with Start Race on screen (minimal `__game` only), Start Race reaching the race drawn by the lazily loaded 3D view, online off (default build) or unavailable from the stub (`VITE_ONLINE=1`), and no page or console error. About 40 s |
| `howto` | Desktop 1280×800 and 1366×768 (mouse and keyboard), then touch at 390×844, every menu layout, 360×740, 740×360 and 1024×768 | The How to play sheet (#151): the title card has no key grid, touch hint or service-rules text (its word count is recorded; it was 511 at 360×740 and 528 at 1366×768 before), How to play opens a modal (a bottom sheet under 900 px wide, a centred card from 900 px) with Drive first on a touch screen and Keyboard first otherwise, then Pit & fuel and Service rules, every fact of the old text, 16 px body and a 44 px Close on top. Close, Escape and the backdrop close it (a click inside does not), focus goes back to How to play, the title behind is out of reach and no key reaches the game (Enter does not start a race, arrows and Space scroll the sheet). The race menu keeps its legend (keys, or the pad buttons on touch) and opens the same sheet; Escape there closes the sheet and leaves the race paused. Screenshots `howto-*.png` |
| `titletype` | Emulated touch and then a mouse at 360×740, 390×844, 740×360, 768×1024, 1280×800 and 1366×768 | Title type and tap targets (#152): every visible word on the title card has a computed font size of 16 px or more (uppercase section labels may be 12 px on a tablet or desktop; on a phone either way up, 700 px wide or less or 500 px tall or less, nothing is under 16 px, the labels and the notes under Start Race and Race Online included, #186), no long text is in `<small>`, and every visible control is at least 44×44 px with a mouse as well as touch. The length note, setup description and note, rival blurbs and local / online notes are folded on first load and Graphics / Touch controls are behind Settings; each fold opens with one tap or click, shows its text and keeps the same floor. Settings still chooses and persists (Touch Off, Balanced across a reload). How to play is measured at the same floor. Start Race is on screen and on top, unscrolled, at every one of those sizes (#153). Screenshots `titletype-*.png` |
| `titlelayout` | Emulated touch and then a mouse at 360×740, 390×844, 740×360, 844×390, 768×1024, 1280×800, 1366×768, 1920×1080, 360×640, 640×360, 667×375, 568×320, 915×412 and 1024×768, with a championship in progress and the online links shown (`__game.qaOnline`, no server); then 1280×800 with the automatic-Low notice, and a lobby at 740×360 | The mobile-first title (#153): Start Race wholly on screen and on top with the card unscrolled at every size but 568×320; nothing on the title is sticky or fixed, and no action (Start, Practice, Continue / View / New, Leaderboards, Online, Sign in, How to play, Settings, Local or online?) overlaps another or the length, setup, initials or car controls, or has its label cut off. On a phone on its side Start, Practice, Continue, New, Leaderboards, Online and Sign in are each on top where a finger lands (`elementFromPoint`) and 44 px or more, and from 740 px wide all on screen unscrolled. The circuit picker: on a phone one circuit at a time (the chosen one, whole) with 44 px Previous / Next, five dots and no description until the card is tapped; on a desktop or tablet the five in one row with the description under them. A tap on the chosen card shows and hides its description, Next / Previous choose and wrap, every circuit can be chosen from the strip, and a touch swipe chooses the next. The car picked is named above the colour chips. Every circuit's name (all five cards in the strip) wraps only between its words, never inside one, fits its card and is 16 px or more, at every size (#186; at 568×320 Previous / Next sit under the card, either side of the dots, to give it the column's width). At 1280×800 the automatic-Low notice opens Settings and its Undo is on screen with Start Race. The lobby keeps one sticky action row (its last). Screenshots `titlelayout-*.png` |

`__game.advance` and scripted state are functional coverage only and are never used for timing or smoothness.

**Stopped-on-track rule in the scenarios (#69).** Skipping the lights with `__game.advance` leaves the player standing on the grid, which would count towards the 3 s rule, so the harness clears the stopped count after every `advance`. Scenarios that place a stopped car and then read the HUD take longer than 3 s of race time per check on SwiftShader; `routing`, `touch`, `service`, `lastchance`, `reverse`, `queue`, `autosg` and `autobay` therefore switch the rule off for their race (`__qa.noStall()`). `race`, `touchrace`, `controlled` and `stall` keep it on. At SwiftShader's 3 to 5 frames a second the scripted driver sometimes brakes to a standstill at a corner; in one `touchrace` run (#72 review) it was recovered once, left the bay and still finished. Its refuelling check ignores a recovery bay stay. The scripted driver leaves a recovery bay as soon as it may, since that bay adds no fuel.

| Scenario, #69 review fixes on `c109ab2` | Passed | Failed |
| --- | --- | --- |
| `reverse` | 9 | 0 |
| `routing` | 16 | 0 |
| `service` | 16 | 0 |
| `lastchance` | 14 | 0 |
| `queue` | 12 | 0 |
| `controlled` | 17 (plus the existing n/a) | 0 |
| `autosg` | 16 | 0 |
| `autobay` | 27 | 0 |
| `touch` | 53 | 0 |
| `touchrace` | 7 | 0 |
| `stall` | 27 | 0 |

Each was run on its own, in headless Chromium 156.0.8078.4 with SwiftShader.

### Metrics

`scripts/frame-stats.mjs` works from one row per animation callback, tested in `test/frameStats.test.ts`.

- A frame gap counts as active only when both ends are racing. Countdown, pause and other screens are reported separately, and measurement duration covers everything.
- Frame time and clock are reported independently. Frame time is median, p95, p99 and gaps over 50 ms.
- Clock error is race time minus (active wall time minus dropped time). It should stay within one step under the policy in [timing](timing.md).
- The renderer stays on for every capture, and the report records draw calls.

## Test coverage (#145)

`npm run test:coverage` runs the vitest suite with v8 coverage of `src/**/*.ts` and `server/**/*.ts` (every file, tested or not), prints the totals and then the figures by directory (`scripts/coverage-summary.mjs`). The CI `coverage` job runs it on pull requests only and writes the same table to the job summary. It is a report: no threshold is set (`vitest.config.ts`), it is not a deploy gate, and `npm test` is unchanged. The script lifts the per-test time-out to 180 s, because coverage slows the long simulation sweeps (one took 82 s against the usual 60 s). Database tests skip without `SLOTRUSH_TEST_DATABASE_URL`, as they do in that job, so `server/` figures leave out what only they reach.

First figures, commit `c96afc3` plus this change, 21 November 2026, local run without a database (1,122 tests passed, 35 skipped; 5 min 28 s on the shared 4-core host):

| Directory | Lines | Statements | Functions | Branches |
| --- | --- | --- | --- | --- |
| `src/` | 65.63 % (3529/5377) | 63.46 % (5652/8906) | 57.08 % (782/1370) | 60.49 % (3561/5887) |
| `server/` | 84.41 % (1132/1341) | 80.05 % (1669/2085) | 81.03 % (299/369) | 80.85 % (1127/1394) |
| All | 69.38 % (4661/6718) | 66.61 % (7321/10991) | 62.16 % (1081/1739) | 64.39 % (4688/7281) |

A floor, if any, is a later decision made from figures like these.

## Status

| Item | Status |
| --- | --- |
| Bounded browser procedure and diagnostics | Completed |
| 13-lap Clubman Park race to the real results screen and restart | Completed on SwiftShader |
| Controlled, practice, championship and per-circuit checks | Completed on SwiftShader |
| Clock against the [timing](timing.md) policy | Completed on SwiftShader |
| Real window blur and tab switch | Unavailable: only synthetic events were tested |
| Like-for-like comparison with `02a5de5` | Completed on SwiftShader as a diagnostic. Unavailable on accelerated hardware: no genuine baseline capture exists |
| **Accelerated-hardware frame-time goal** | **Outstanding: not assessed** |
| CI outcome for this work | Unavailable: not pushed, and the build host has no GitHub access |

No check failed in the recorded runs. No new game defect was found.

## Results

All browser results are **SwiftShader diagnostics**, taken 7 November 2026 on the build host. They show the game works functionally. They say nothing about smoothness on real hardware.

| Field | Value |
| --- | --- |
| Tested commit | `a95432fa1e2c1425977b420b6b3b52ee1f7ffd59` (local `vite preview` of the production build). This is the commit that added the checks; only docs changed after it |
| Machine | `build-host-no-gpu`, 4 vCPU |
| Browser and OS | Headless Chromium 156.0.8078.4, Linux 7.0.0-42-generic x64, Node 26.7.0 (the `.nvmrc` pin, 22, is not on this host) |
| Renderer | ANGLE, Vulkan 1.3.0, SwiftShader Device (Subzero). Status: software |
| Race settings | Clubman Park, Sunburst, follow camera, Low, 480×270 CSS viewport, 240×135 drawing buffer, DPR 1 |

### Functional

| Scenario | Status | Passed | Failed | Unavailable | Seconds |
| --- | --- | --- | --- | --- | --- |
| tracks | Passed | 6 | 0 | 0 | 173 |
| race | Passed | 23 | 0 | 0 | 306 |
| controlled | Passed | 17 | 0 | 1 | 45 |
| practice | Passed | 10 | 0 | 0 | 87 |
| championship | Passed | 9 | 0 | 0 | 66 |

**Race.** The car reached the flag on lap 13 of 13 and the real Race Results screen appeared: phase `done`, four rows, "You finished P4". Race Again gave a fresh countdown, a zero clock and a full tank. The scripted driver is cautious, so P4 at +65.7 s says nothing about the AI balance.

- **Start:** lights 1 to 5 then GO. W held through the lights revved the car without moving it.
- **Controls:** full throttle, 23.0 top speed, 357 braking frames. Space changed lane and back. C, the mouse wheel and the View button all switched camera.
- **Pause:** Esc on lap 2 held the clock at 41.650 s for 2 s, then resumed. `race-paused.png` is the pause card and is not used as finish evidence.
- **Pits:** two stops, each with P armed, then pit lane, bay, service, bay exit and back to racing. The first stop entered at 117.2 s and serviced from 120.5 s to 125.4 s. The second entered at 238.9 s and serviced from 241.5 s to 243.6 s.
- **Laps:** the counter ran 1 to 13 once each. The 13 lap times add up to the 263.366 s finish time, less the run to the first crossing.
- **Clock:** 266.906 s active wall time, 266.367 s race time, 0.550 s dropped by the 250 ms rule. The unexplained error is 0.010 s, inside the one-step tolerance of 0.019 s. Countdown (5.5 s), the pause (4.2 s) and other screens (21.5 s) are excluded from the 298.1 s measurement.

**Controlled.** A flat-out corner entry de-slotted the car and voided the lap, and the marshal replaced it behind the exit with grace. The first contact gave a warning. The third gave a stop-and-go, served in the box with no time penalty. An unserved stop added +10 s at the flag and on the results screen. Blur and hidden paused the race, and hidden replayed nothing on return. A real 1.5 s main-thread stall raced 250 ms and dropped the rest with no burst after. Resize and R restart also passed.

**Practice.** A valid lap of 19.364 s set the PB, joined the board beside a fixture lap and saved a ghost of 389 samples. The ghost replayed on its recorded path. A de-slotted lap saved nothing and was announced as invalid. PB and ghost came back after a reload, and fixture saves for other tracks and cars stayed byte-identical.

**Championship.** A two-round save continued to round 3 on Workshop Crossing, stored that round once, and offered round 4 after a reload. Corrupt and wrong-version saves left a working title screen. Other saves stayed byte-identical.

**Tracks.** All five circuits loaded and drew in both camera views, checked by pixel variety and by looking at the screenshots.

### Frame time and clock, baseline against updated

Same machine, renderer, 640×360 viewport and 640×360 drawing buffer, DPR 1, Clubman Park, Sunburst, follow camera and workload: race mode from the grid, seed 20261107, 60 s active with one 2 s pause, scripted driver on real keys, renderer on. The preset is Balanced on the updated build. The baseline has no presets. `compare` reported like for like.

| Build | Commit | Median ms | p95 ms | p99 ms | Gaps > 50 ms | Active wall s | Race s | Dropped s | Countdown s | Pauses / s | Measured s |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Baseline | `02a5de5` | 333.4 | 416.7 | 466.6 | 176 of 176 | 60.781 | 8.800 | n/a | 37.848 | 1 / 2.716 | 125.262 |
| Updated | `a95432f` | 316.7 | 416.5 | 483.3 | 185 of 185 | 60.448 | 46.250 | 14.198 | 9.016 | 1 / 2.917 | 100.263 |

**Diagnostic only, and not a performance result.** Frame times are about the same, and this software renderer says nothing about a GPU. Every gap exceeded 250 ms, so at about 3 FPS both builds were overloaded. What the capture does show is the clock: the baseline raced 8.8 s of 60.8 s. The updated build raced 46.25 s, dropped 14.198 s under the policy, and had 0.000 s unexplained. Below 4 FPS the policy runs slower than wall time by design. The goal assessment is `unavailable` for both.

### Production

`/REVISION` on https://slotrush.jdwd40.com/ returned `f2c47fcca73c4f2c279e4d6ea7eedb55ce6681b7` on 7 November 2026. That is the parent of `a95432f`, so the fixes from #1 to #3 are live and these checks are not. `tracks --url` passed against it: 6 of 6, all five circuits, no page errors, Low, 960×540 viewport, SwiftShader.

### Repository checks

`npm run typecheck`, `npm test` (134 tests, 12 of them new in `test/frameStats.test.ts`), `npm run build` and the 17 deployment tooling tests pass locally on Node 26.7.0. CI and deployment files are unchanged. No CI run exists for this work yet.

## Limitations

- **Functional runs are Low at 480×270**, chosen so SwiftShader can finish. Only the race ran in real frames from start to finish, and its input lands several frames late at about 7 FPS.
- **Scripted steps:** `controlled` and `championship` use scripted state and `__game.advance` to reach their situations. Penalties in the full race were not exercised: it had no offences.
- **Ghost evidence is scene state** (running, visible, position against the recording). At 480×270 the fixed-size HUD covers most of the view, so `practice-ghost.png` does not show the ghost.
- **Each scenario was recorded once.** Earlier runs of the penalty-box driver sometimes missed the box. After the fix, seven `controlled` runs passed in about 47 s, and an eighth hit a deliberately tight 66 s limit with no report, so the cause is unknown. Treat a repeat of that as harness flakiness until shown otherwise. The default limit is far higher.
- **Seeded defects** (for example results replaced by the pause card, a skipped lap, an unsaved ghost and a no-op rebase) were all caught by an earlier version of the harness. That was not repeated on the final version.
- **Not tested:** Firefox, Safari, real high-DPR displays and audio.
- **Instrumentation:** the frame trace and scripted driver add a little main-thread work to both builds in a capture.

## Follow-ups to file

GitHub is not reachable from the build host, so these still need filing:

1. Run the accelerated-hardware procedure below. This is the open item on the validation issue.
2. Find out why `controlled` occasionally exceeds about 66 s.
3. Check real window blur and tab switching by hand on a real display.

## Remaining hardware validation

Not done. **Keep the validation issue open until this is recorded here.**

The proposed goal below is in `scripts/frame-stats.mjs` and was fixed before any assessment. It still needs the owner's agreement, and the reference machine needs naming.

| Metric, active racing only | Goal |
| --- | --- |
| Median frame time | ≤ 17.5 ms |
| p95 | ≤ 25 ms |
| p99 | ≤ 34 ms |
| Gaps over 50 ms | ≤ 1 per minute |
| Sample | ≥ 60 s |

Use one named machine with a real GPU, on mains power, with other apps closed. Keep the game window in front, because losing focus pauses the race. Note the display refresh rate by hand, as the page cannot report it.

```bash
# baseline, in its own checkout
git worktree add /tmp/slot-baseline 02a5de5d3ad1f128ec6e53dc3f0639505a4f1e63
(cd /tmp/slot-baseline && npm ci && npm run build)

# updated build
npm ci && npm run build

# same settings for both
SET=(--machine "<name>" --headed --channel chrome --viewport 1280x720 --dpr 1 --preset balanced --seconds 120 --out .qa/perf)
node scripts/browser-check.mjs perf --dist /tmp/slot-baseline/dist --commit 02a5de5d3ad1f128ec6e53dc3f0639505a4f1e63 --label baseline "${SET[@]}"
node scripts/browser-check.mjs perf --label updated "${SET[@]}"
node scripts/browser-check.mjs compare .qa/perf/perf-baseline.json .qa/perf/perf-updated.json

# the full race on the same machine
node scripts/browser-check.mjs race --machine "<name>" --headed --channel chrome --viewport 1280x720 --preset balanced
```

Accept only if:

1. The report shows `acceleration: hardware` and a renderer that names the actual GPU. Record that device and the preset.
2. `compare` says like for like. The baseline has no presets, so its drawing buffer stands in for the preset.
3. `compare` prints `Goal, updated: met`. If Balanced misses, record that, then repeat at Low and report both.
4. `race` passes with renderer and preset recorded.

Then add the results here, labelled as the user's own hardware or as reference-machine evidence. A different machine is reference-machine evidence only. By hand, also press Alt+Tab and switch tabs mid-race: each should pause and resume without a jump in race time.

## Final multiplayer validation (#4): stopped on track

The final integrated multiplayer validation on real devices (#4, with the owner's checks in [online client](online-client.md#after-activation-owner)) includes the stopped-on-track rule (#69). Use two or more real devices in one room, at least one a phone on the touch pad and one a desktop on the keyboard:

1. On a straight away from the pits, one driver lifts off and stays stopped. That driver sees `⚠ MOVE YOUR CAR · PITS IN 3`, then 2, then 1, as the first chip and in the status line, with every driving control still visible and usable. The other devices show no countdown.
2. Pressing Throttle and driving off before 1 clears the warning at once. Stopping again starts a fresh 3.
3. Left stopped, the car disappears from the lane at the end of the count. It is in its own bay (its colour and number) on every device, with "Stopped on track — moved to pits" for its driver and "<name> stopped on track — moved to the pits" for the others. A car stopped right behind it gets no countdown until it is gone, then a fresh 3 if it still does not move.
4. With Throttle held from before, the car stays in the bay (Release Throttle, `lift off` on touch). Release, wait for Ready, press once: it leaves only when the pit lane is clear and is handed back past the pit exit.
5. Repeat step 3 with the stopped phone in flight mode for about 2 s mid-countdown. The car is still recovered 3 s after it stopped, not later, and the phone shows it in its bay after the reconnect.
6. At the finish every device shows the same Final standings, with the recovered driver classified like any other.

Record the devices, browsers and room code, the time of each step and anything that differed between devices. Until this is done on real devices it stays open: the automated and SwiftShader evidence is in [automatic bay visits](auto-bay.md#evidence).

## Online gate (#22)

`node scripts/browser-check.mjs online` checks the online gate. With the default build it checks that online play is off and that no request goes to `/api` or `/ws`. With a `VITE_ONLINE=1` build served through the same-origin proxy and a running local room server, it checks that the health and protocol check passes and that a page WebSocket completes hello, a server-hosted solo race and leave. Results are in [online-evidence.md](online-evidence.md). They are diagnostics only (SwiftShader).
