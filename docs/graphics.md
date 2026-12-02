# Graphics presets

Low, Balanced and High change how many pixels the 3D scene draws, and Low also drops MSAA and the shadow pass (#167). The selector is on the title (behind Settings, #152) and pause screens. The definitions are in `src/graphics.ts`.

## Policy

Renderer pixel ratio = `min(preset cap, actual devicePixelRatio)`. A missing or invalid device ratio counts as 1.

| Preset | Cap | Why |
| --- | --- | --- |
| Low | 0.5 | Must be under 1, or a DPR 1 display gains nothing. Draws a quarter of the pixels of Balanced. |
| Balanced (default) | 1 | One drawn pixel per CSS pixel. Same as the old picture on DPR 1. |
| High | 2 | The old `min(2, DPR)` policy, so it is the existing picture. |

- **Low's fixed costs (#167):** Low turns off MSAA (`antialias: false`) and the sun's 2048×2048 PCF shadow map, which was re-rendered every frame. These are often the largest fixed GPU costs on low-end phones, and resolution alone does not reduce them. Balanced and High keep both, so they look exactly as before. The flags sit beside the pixel-ratio caps in `src/graphics.ts`; `src/view3d.ts` applies them.
- **MSAA follows at the next race start (#196; at the next load before):** WebGL fixes `antialias` when the context is created. A change of preset during a session (a pick, an undo or the automatic fallback to Low) changes MSAA when the next race is set up: if the 3D view's MSAA differs from what the preset wants, `src/main.ts` (`matchMsaa`) disposes the view (`View3D.dispose()`, #187: scene, environment map, shadow map, renderer and context freed, the canvas removed) and builds a fresh one in its place. Never mid-race: a new canvas and context, every mesh re-uploaded and the environment map rebuilt is a stall, so it happens where a race is being set up (before its clock and the automatic-fallback sampling start). Without it an automatic switch to Low kept MSAA until the next load and cost about a third more than a chosen Low. Shadows change at once: Low frees the shadow map's GPU target and three.js recompiles the lit materials without shadow sampling; going back up creates a fresh 2048² map (1024² on a touch screen, #198). The browser `gfxcost` scenario checks this from what the renderer reports, and checks that switching back and forth leaks no textures.
- **Draw calls (#198):** the same in every preset. A car is two meshes (body and wheels) on one material of its own, whose roughness, metalness and glow come from a small per-car atlas (`src/carModel.ts`); the wheels no longer spin, which never showed on plain cylinders. While a circuit is built, `std()` hands out one material per set of parameters (`gfx.shareMaterials`; materials changed at run time are `ownStd()` or private clones), `mergeStatic` also merges the meshes inside static groups, and scenery smaller than 0.5 world units casts no shadow (`gfx.trimShadowCasters`; instanced trees, crowds, rocks and tyre stacks keep theirs). On a touch screen the shadow map is 1024² instead of 2048². Racing at Balanced on an emulated phone (6× CPU throttle, SwiftShader): draws per frame median 265 → 81 (p95 460 → 148), `renderer.render` median 26.9 → 12.1 ms.
- **Unchanged in every preset:** environment and PBR lighting, tone mapping, meshes and scenery (apart from the smallest pieces' shadows, #198).
- **Storage:** `srgp.graphics` holds `low`, `balanced` or `high`. A missing or invalid value, or unavailable storage, gives Balanced. If storage is blocked, the choice still applies for the session.
- **Applying:** changes apply at once. Resizes and DPR changes re-apply the policy; the DPR is checked every frame, because moving to another display may not fire `resize`.
- **What stays full resolution:** canvas CSS size, camera aspect (taken from the window) and the DOM HUD do not depend on the preset. The minimap canvas follows the device ratio, not the preset, and now also updates when the DPR changes.
- **Keyboard:** Tab reaches the group, and the arrow keys change the preset and wrap. Space and Enter on the selector do not start or resume a race. Esc and other game keys still work.

## Automatic fallback to Low

On a device too slow for its preset, the game drops to Low once by itself (#66). The decision logic is `src/autoQuality.ts` (pure, unit-tested in `test/autoQuality.test.ts`); `src/main.ts` feeds it frame timestamps and applies the result with the same `setPreset` as the selector.

Why: the race clock discards any part of a frame over `MAX_GAP` (250 ms, `src/timing.ts`), so at about 7 FPS an offline race runs slower than wall time (0.9× in the 11 November SwiftShader run). Low is the one setting that draws markedly less. `MAX_GAP` is unchanged.

- **Rule:** at the start of every race (offline, practice, championship round or online), the raw `requestAnimationFrame` gaps are sampled until they add up to 5 s of wall time and there are at least 10 of them. If their median is over 34 ms (under 30 FPS; 50 ms, under 20 FPS, before #196), the preset becomes Low and a toast says "Switched to Low graphics for smoother play". A median at or under 34 ms (a steady 30 FPS is 33.3 ms) leaves the preset alone for that race; the next race is measured afresh. A phone at 25 to 30 FPS on Balanced was left there before, at about 4.5 times Low's GPU cost.
- **Phones start on Low (#196):** on a first visit (no saved preset and no `srgp.gfxAuto` record) a device with a coarse primary pointer (`(pointer: coarse)`) and a device pixel ratio of 2 or more starts on Low, recorded exactly as an automatic switch from Balanced (`switched:balanced`, preset `low`). So the title opens Settings once with the same notice and "Undo: back to Balanced", and nothing switches again. A saved choice, or any record, always wins.
- **What counts:** only frames while the race screen is up and the page is visible, countdown included. Title, pause, results and other menus do not count. The gap into the first counted frame after any break (pause, a hidden or backgrounded tab, a new race) is dropped, so time the page was not drawing never reads as one slow frame.
- **Compile and build stalls:** the median, plus the 10-gap floor, means a single shader-compile or scene-build stall cannot cause the switch, even one that fills the whole 5 s window by itself.
- **Once, and the player wins:** it switches at most once per device and never switches back. Any pick in the selector, before or after a switch, is final: nothing is switched automatically from then on. Since #66 every pick also stores `manual`. A preset saved before #66 has no such record, and there is no timestamp to tell whether it was a deliberate pick, so as a one-time correction (#148) it stays eligible: a slow first race can still switch it to Low once, with the usual undo, and after that switch, an undo or any pick it never switches again. There is no oscillation because no rule ever raises the preset.
- **Undo:** while the switch is in force and the preset is still Low, the graphics selector (title and pause screens) shows the notice; on the title, Settings opens by itself with "Undo: back to <preset>", which restores the preset it replaced. The undo counts as the player's pick. It opens by itself once per device (#196; once per page load before, which with phones starting on Low would have been every visit for most players): `srgp.gfxAutoSeen` is set to `1` when it does, and it folds again when the player comes back to the title from a race or another menu. The notice and Undo stay inside Settings, and on the pause screen, while the switch is in force. A device switched before #196 sees it opened once more.
- **Storage:** `srgp.gfxAuto` holds `switched:<replaced preset>` or `manual`; `srgp.gfxAutoSeen` is `1` once the title has opened Settings for the notice (a key of its own, so pages from before #196 read `srgp.gfxAuto` unchanged). The preset itself is saved in `srgp.graphics` as usual. With storage unavailable every access is caught: the fallback still works, at most once per page load.
- **Unaffected:** race simulation, timing, results, records and the server. Only the drawing buffer and the shadows change at once, exactly as when the player picks Low (MSAA follows at the next race start). No protocol or rules change.
- **Browser validation:** `scripts/browser-check.mjs` clicks a preset when it opens the game, which counts as a pick, so scenarios and `perf` captures stay on the preset they ask for. `perf` also stores the preset before the page loads, so the renderer is built with that preset's MSAA.

Checked on the production build in headless Chromium on SwiftShader at 1280×720 with an empty profile (diagnostic, not real hardware): the game switched from Balanced to Low during the first race's countdown (median gap 200 ms on a loaded host), the drawing buffer went 1280 → 640 wide, the toast showed, the pause screen offered the undo, undo restored Balanced and stored `manual`, and after a reload a further race stayed on Balanced. With storage blocked it still switched, with no page errors.

## Trade-offs

- Low looks visibly soft: fine track rails and crowds blur in the close view. In the full-circuit view the rails shimmer and the lane arrow gets thin. The player marker, HUD chips and minimap stay clear.
- Balanced is the default, so anyone on a DPR 2 display now gets a softer picture than before until they choose High. That is a quarter of the pixels they drew before.
- At DPR 1, Balanced and High are the same, because the device ratio is the limit. At a DPR of 0.5 or below (browser zoomed far out), all three are the same.
- Frame time does not fall in line with pixel count, in this software renderer at least: a quarter of the pixels took about 40% of the time. Before #167, shadows and about 440 draw calls were not reduced by any preset; Low now skips the shadow pass's calls.

## Evidence

**All results are SwiftShader diagnostics. The build host has no GPU, no real GPU was tested, and nothing here shows an improvement on real hardware.** The frame times are not targets.

| Field | Value |
| --- | --- |
| Before build | `fce6d35` (main with the timing fix), built before any graphics change and sampled alongside the after build so both saw the same host load |
| After build | `70e91f2` |
| Renderer | ANGLE, Vulkan 1.3.0, SwiftShader Device (Subzero); headless Chromium 156.0.8078.4; 4 vCPU |
| Viewport | 1280×720 CSS pixels |
| Track and camera | `circuit-1` (Clubman Park); follow camera, span 30, centred on the player |
| Scene | Seeded `Math.random`, race advanced 14 s, then simulation frozen, so every sample draws the same 444 calls and 198,572 triangles |

### Drawing buffer and frame time

Read from `canvas.width` and `canvas.height`. CSS size was 1280×720 in every row. Frame time is the gap between `requestAnimationFrame` callbacks over 20 s after an 8 s warm-up, in two interleaved rounds. Cells are round 1 / round 2.

| DPR | Build and preset | Drawing buffer | Pixels | Median ms | p95 ms | Frames |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Before | 1280×720 | 921,600 | 967 / 1033 | 1833 / 2233 | 23 / 16 |
| 1 | Low | 640×360 | 230,400 | 417 / 417 | 800 / 767 | 47 / 46 |
| 1 | Balanced | 1280×720 | 921,600 | 1000 / 967 | 2017 / 1933 | 18 / 26 |
| 1 | High | 1280×720 | 921,600 | 1033 / 917 | 2100 / 2083 | 19 / 24 |
| 2 | Before | 2560×1440 | 3,686,400 | 3167 / 3433 | 6433 / 6966 | 8 / 8 |
| 2 | Low | 640×360 | 230,400 | 417 / 467 | 783 / 567 | 49 / 42 |
| 2 | Balanced | 1280×720 | 921,600 | 1000 / 1050 | 1900 / 2183 | 23 / 22 |
| 2 | High | 2560×1440 | 3,686,400 | 3167 / 3250 | 6633 / 3667 | 8 / 8 |

Limits of this data:

- The host was shared with other jobs (1-minute load 3.8 to 5.2), and some samples have only 8 frames. Treat differences of a few percent, and all p95 values, as noise.
- Round 2 of High at DPR 2 was rerun alone after the batch hit its time limit, so it was not interleaved.

### Screenshots

Same scene, 640×360 crops at native size from DPR 1 captures. High matched the before build exactly at both DPRs (mean difference 0 of 255 after scaling to 320×180). Low differed from High by 1.3 of 255 at both DPRs, which is softening rather than a framing change.

| Before (1280×720 buffer) | Low (640×360 buffer) |
| --- | --- |
| ![Before](graphics/before-dpr1.webp) | ![Low](graphics/low-dpr1.webp) |

Low in the full-circuit view with lane and pit requests armed, scaled to half size:

![Low, full-circuit view](graphics/low-full-view.webp)

### Behaviour checks

`npm run typecheck`, `npm test` (122 tests: 114 existing, 8 new in `test/graphics.test.ts`) and `npm run build` pass on Node 26.7.0. The `.nvmrc` pin (22) was not available on this host.

Run through the production build in headless Chromium at 480×270, using real keyboard input. That one-off script is not committed; `docs/validation.md` has the repeatable checks.

- **Selection:** presets select, apply, persist and reload. Missing and invalid values give Balanced, and an invalid value is left in storage on load.
- **Blocked storage:** with `localStorage` throwing, presets still apply, a race runs and there are no page errors.
- **Saves:** initials, car, leaderboard, ghost and championship entries were byte-identical after preset changes.
- **Pause:** during a championship round, switching presets left race time, all car states, phase, track, mode and championship data identical. After resuming, W, Space and P all worked.
- **Resize and DPR:** buffers followed a resize and emulated changes between DPR 1, 1.5 and 2 while CSS size stayed fixed. The minimap went 230 → 460 → 345 pixels wide with CSS width fixed at 230.

## Not tested

- Any real GPU, real high-DPR display or real move between monitors. DPR changes were emulated.
- Firefox and Safari.
- Screen reader output for the selector.

Continuous adaptive resolution, cheaper lighting and shadow settings are left out; the only automatic change is the one-off fallback to Low above. Cheaper lighting should wait for real-hardware measurements.
