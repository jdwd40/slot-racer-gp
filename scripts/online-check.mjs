#!/usr/bin/env node
// Bounded browser checks of online play: independent browser contexts against the real room server. Results: docs/online-client-evidence.md.
//
//   node scripts/online-check.mjs [gate lobby service connection layout accounts career lengths setups debrief spectate]   (default: all)
//   accounts and career need SLOTRUSH_TEST_DATABASE_URL (e.g. $(node scripts/local-pg.mjs env) after `node scripts/local-pg.mjs start`)
//   node scripts/online-check.mjs race2 --url https://slotrush.jdwd40.com [--origin https://slotrush.jdwd40.com]
//     the 2-browser race alone against a deployed site (no local build or servers): one multiplayer room with AI fill, two
//     humans to the finish, matching results, and each browser's `state` frame size and rate. The pages are the site's own,
//     so their WebSocket Origin is the site's; --origin, if given, must equal the URL's origin (a guard against a wrong URL).
//
// What runs: an online-enabled build (VITE_ONLINE=1) in dist-online/, two vite previews (same-origin /api and /ws proxies, as
// Nginx does in production), and two in-process room servers built from server/ (scripts/qa-server.ts):
//   * "fast": SLOTRUSH_TIME_SCALE=2 (test-only, refused in production) so full 13-lap races fit the time budget;
//   * "real": real time, behind a TCP proxy that can add latency, jitter and stalls, for responsiveness measurements.
// Browsers are Chromium (Playwright) with SwiftShader on a GPU-less host, and touch is Chromium's touch emulation:
// diagnostics only, not evidence of smooth play on a physical phone or tablet. Exit code 0 pass, 1 fail, 2 time limit.
// window.__game (#146): every page is opened with ?qa=1 appended, which turns on the full debug hook these checks read in the
// production-style dist-online/ build (VITE_ONLINE=1, no VITE_QA) and on a deployed site (race2 --url); without the flag a
// default build exposes only a minimal read-only hook (screen, online, preset, mode).
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { preview } from 'vite';
import { withQa, booted, instrument, Keys, Checks, Fingers, PadKeys, PHONE, environment, driveUntil, waitFor, read, sleep, LAPS, STRINGS, pickSetting } from './browser-check.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, '.qa/online-check', new Date().toISOString().replace(/[:.]/g, '-'));
const MAX_MIN = Number(process.env.ONLINE_CHECK_MAX_MIN ?? 40);
/** the protocol this checkout speaks, for the raw-socket checks */
const PROTOCOL = Number(/PROTOCOL_VERSION = (\d+)/.exec(readFileSync(path.join(ROOT, 'src/net/protocol.ts'), 'utf8'))?.[1]);
const str = (id) => STRINGS[id].split('{')[0].trim();
const waitUntil = async (f, ms) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error('timeout'); await sleep(10); } };

// ------------------------------------------------------------ infrastructure
/** A TCP relay with adjustable one-way delay, jitter and a stall switch. Data order is always kept, as TCP does. */
function latencyProxy(target) {
  const ctl = { delayMs: 0, jitterMs: 0, stallUntil: 0, conns: new Set() };
  const pipe = (from, to) => {
    let last = 0;
    from.on('data', (buf) => {
      const now = Date.now();
      const at = Math.max(now + ctl.delayMs + Math.random() * ctl.jitterMs, ctl.stallUntil, last);
      last = at;
      setTimeout(() => { if (!to.destroyed) to.write(buf); }, at - now);
    });
    from.on('close', () => setTimeout(() => to.destroy(), Math.max(0, last - Date.now()) + 5));
    from.on('error', () => to.destroy());
  };
  const server = net.createServer((c) => {
    const u = net.connect(target.port, '127.0.0.1');
    ctl.conns.add(c); c.on('close', () => ctl.conns.delete(c));
    pipe(c, u); pipe(u, c);
  });
  return new Promise((res) => server.listen(0, '127.0.0.1', () => res({ ctl, port: server.address().port, close: () => { for (const c of ctl.conns) c.destroy(); server.close(); } })));
}

async function startPreview(port, backend) {
  process.env.SLOTRUSH_BACKEND = backend;
  const proxy = { '/api': { target: backend, changeOrigin: false }, '/ws': { target: backend.replace(/^http/, 'ws'), ws: true, changeOrigin: false } };
  const s = await preview({ root: ROOT, logLevel: 'silent', build: { outDir: path.join(ROOT, 'dist-online') }, preview: { port, strictPort: true, proxy } });
  return { url: `http://localhost:${port}/`, close: () => new Promise((r) => s.httpServer.close(r)) };
}

const VIEWS = {
  desktop: { viewport: { width: 1280, height: 720 } },
  laptop: { viewport: { width: 960, height: 540 } },
  phonePortrait: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, ...PHONE },
  phoneNarrow: { viewport: { width: 360, height: 740 }, deviceScaleFactor: 2, ...PHONE },
  phoneLandscape: { viewport: { width: 844, height: 390 }, deviceScaleFactor: 2, ...PHONE },
  tablet: { viewport: { width: 1024, height: 768 }, deviceScaleFactor: 2, ...PHONE },
  tabletPortrait: { viewport: { width: 820, height: 1180 }, deviceScaleFactor: 2, ...PHONE },
  // functional runs: CSS sizes of real devices at device pixel ratio 1, and a small desktop, so SwiftShader keeps up
  small: { viewport: { width: 480, height: 270 } },
  phoneLo: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, ...PHONE },
  phoneLandLo: { viewport: { width: 844, height: 390 }, deviceScaleFactor: 1, ...PHONE },
  tabletLo: { viewport: { width: 1024, height: 768 }, deviceScaleFactor: 1, ...PHONE },
};

/** A throwaway browser context on the low preset, with the shared in-page driver and a key or touch "Keys". */
async function openPage(run, url, view = 'laptop', { touch = false, name = view, fpsCap = 0, feedback = false } = {}) {
  const context = await run.browser.newContext({ ...VIEWS[view] });
  run.contexts.add(context);
  // `feedback` (#199): health says the board is served (these servers have no database), so the in-game report form opens
  if (feedback) await context.route('**/api/health', async (r) => { const res = await r.fetch(); await r.fulfill({ response: res, json: { ...(await res.json()), feedback: true } }); });
  const page = await context.newPage();
  page.setDefaultTimeout(60000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/WebSocket|ERR_CONNECTION|Failed to load resource|net::/.test(m.text())) errors.push(`console: ${m.text()}`); });
  // Several pages share four cores of software rendering. A cap on drawn frames (harness only, before the game loads) leaves
  // each page's main thread free for its socket and input: the online client never simulates, so only drawing slows down.
  // Each callback chain (the game loop, the timing probe) is paced on its own clock, so no loop can starve another.
  await page.addInitScript(instrument, { seed: null });
  if (fpsCap) await page.addInitScript((ms) => { const raf = window.requestAnimationFrame.bind(window); const last = new Map(); window.requestAnimationFrame = (cb) => raf(function step(ts) { if (ts - (last.get(cb) ?? 0) < ms) { raf(step); return; } last.set(cb, ts); cb(ts); }); }, Math.round(1000 / fpsCap));
  await page.addInitScript(() => {
    // Brake press timing, armed by the check: to the first server state that shows it (network + server), and to the first drawn frame
    // stateN/stateBytes: every `state` frame this page received and its size (UTF-8 bytes on the wire, #67)
    const q = (window.__lat = { arm: false, downAt: 0, waitNet: false, waitDraw: false, net: [], drawn: [], stateN: 0, stateBytes: 0, stateT0: 0, stateT1: 0 });
    window.addEventListener('keydown', (e) => { if (q.arm && !e.repeat && e.code === 'KeyS') { q.arm = false; q.downAt = performance.now(); q.waitNet = q.waitDraw = true; } }, true);
    // __qaBlockWs (the seat-expiry check, #78): while set, every new socket goes to a closed port and fails as an unreachable
    // server would. It has to live here: page.routeWebSocket only swaps window.WebSocket for its mock, and NetSession keeps the
    // constructor it was made with (this class, over the native one), so a route set mid-session never sees its reconnects.
    const W = window.WebSocket;
    window.WebSocket = class extends W {
      constructor(...a) {
        if (window.__qaBlockWs) a[0] = 'ws://127.0.0.1:9/ws';
        super(...a);
        this.addEventListener('message', (ev) => {
          if (typeof ev.data !== 'string' || !ev.data.startsWith('{"t":"state"')) return;
          q.stateN++; q.stateBytes += new TextEncoder().encode(ev.data).length;
          q.stateT1 = performance.now(); if (!q.stateT0) q.stateT0 = q.stateT1;
          if (!q.waitNet) return;
          // v2 (#67): cars are in the race's static order, which the mirror race keeps; a delta names only changed fields,
          // so a press shows as the first `brake` above 0 in this car's entry
          const m = JSON.parse(ev.data), g = window.__game, i = g?.race.cars.findIndex((x) => x.id === g.localId), c = i >= 0 ? m.snap.cars[i] : null;
          if (c && c.brake > 0) { q.net.push(+(performance.now() - q.downAt).toFixed(1)); q.waitNet = false; }
        });
      }
    };
    const raf = window.requestAnimationFrame.bind(window);
    const tick = (ts) => {
      const g = window.__game;
      if (g && q.waitDraw && g.net) { const p = g.race.car(g.localId); if (p && p.brake > 0) { q.drawn.push(+(ts - q.downAt).toFixed(1)); q.waitDraw = false; } }
      raf(tick);
    };
    raf(tick);
  });
  // ?qa=1 (#146): the full window.__game hook these checks read, on the local build and on a deployed (production) site alike
  await page.goto(withQa(url));
  await waitFor(page, booted, undefined, 120000);
  if (await page.locator('[data-preset="low"]').count()) await pickSetting(page, '[data-preset="low"]');
  let keys = new Keys(page);
  let fingers = null;
  if (touch) {
    const cdp = await context.newCDPSession(page);
    fingers = new Fingers(page, cdp);
    keys = new PadKeys(fingers);
    await pickSetting(page, '[data-touch="on"]');
  }
  return { name, context, page, errors, keys, fingers, view };
}

const netOf = (page) => read(page, () => window.__game.net);
/** waitFor's truthy value itself (null on timeout) */
const waitVal = (page, fn, ms) => waitFor(page, fn, undefined, ms).then((h) => h.jsonValue()).catch(() => null);
const waitOnline = (page) => waitFor(page, () => window.__game.online.state !== 'checking', undefined, 15000);

/** Through the menus: Online, a name, then create (multiplayer or solo) or join by typing the code. */
async function goOnline(s, name) {
  await waitOnline(s.page);
  // under four software-rendered pages the one health probe can time out: that page then (correctly) offers no Online, so reload once
  if (!(await s.page.locator('#o-online').count())) { s.probeRetries = (s.probeRetries ?? 0) + 1; await s.page.reload(); await waitFor(s.page, booted, undefined, 120000); await waitOnline(s.page); }
  await s.page.click('#o-online');
  await s.page.fill('#n-name', name);
}
async function createRoom(s, name, { solo = false, ai = false } = {}) {
  await goOnline(s, name);
  if (ai) await s.page.check('#n-ai');
  await s.page.click(solo ? '#n-solo' : '#n-create');
  await waitFor(s.page, () => window.__game.screen === 'lobby');
  return (await netOf(s.page)).room.code;
}
async function joinRoom(s, name, code) {
  await goOnline(s, name);
  await s.page.fill('#n-code', code);
  await s.page.click('#n-join');
}

/** Drive several browsers at once, each with its own keys or fingers, until each reaches `until`. */
const PACE = 0.72;
/** #202: the own-car prediction check needs at least this page frame rate (frame gaps well under the 300 ms jump) */
const PRED_MIN_FPS = 10;
/** frames per second drawn by each page in the multi-page races (harness cap, see openPage) */
const CAP = 4;
/** pace of the scripted drivers in the representative race (real time, so they stay within the finish window of the AI) */
const SPACE = 0.86;
async function driveAll(list, until, budgetMs, opts = {}) {
  return Promise.all(list.map((s) => driveUntil(s, until, { budgetMs, opts: { pace: PACE, ...opts } }).catch((e) => ({ error: String(e.message ?? e) }))).concat());
}
const done = (st) => st.finished || st.screen === 'netres' || st.screen === 'netwait' || st.screen === 'online' || st.screen === 'title';

async function snapshotOf(page, file) { try { await page.screenshot({ path: path.join(OUT, file) }); } catch { /* best effort */ } }

/** Layout facts for whatever card is open: horizontal overflow, cut-off text and small touch targets. */
const layoutFacts = (page) => read(page, () => {
  const card = document.querySelector('.overlay.show .card');
  const vw = innerWidth, vh = innerHeight;
  const r = card?.getBoundingClientRect();
  const targets = [...(card?.querySelectorAll('button, input:not(.chk input), label.chk') ?? [])].filter((e) => e.offsetParent).map((e) => { const b = e.getBoundingClientRect(); return { id: e.id || e.dataset.nlivery || e.dataset.mylivery || e.dataset.ntrack || e.tagName, w: Math.round(b.width), h: Math.round(b.height) }; });
  return {
    vw, vh, card: r ? { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) } : null,
    fitsWidth: !!r && r.left >= -1 && r.right <= vw + 1, docScrollX: document.documentElement.scrollWidth > vw + 1,
    small: targets.filter((t) => t.h < 40 || t.w < 40), targets: targets.length,
  };
});

// ------------------------------------------------------------ scenarios
/** Online-enabled build with no reachable service: nothing online is offered, and local play and saves work as before. */
async function gate(run, c) {
  const fixtures = { 'srgp.initials': '"QA"', 'srgp.car': '"blaze"', 'srgp.board.race.circuit-1': JSON.stringify([{ id: 'x1', initials: 'QA', car: 'blaze', ms: 61234, at: 1 }]), 'srgp.champ': JSON.stringify({ v: 1, car: 'blaze', initials: 'QA', rounds: [{ track: 'circuit-1', order: [{ idx: 0, dnf: false, time: 200 }, { idx: 1, dnf: false, time: 201 }, { idx: 2, dnf: false, time: 202 }, { idx: 3, dnf: false, time: 203 }] }], startedAt: 1 }) };
  const s = await openPage(run, run.deadUrl, 'laptop');
  const { page } = s;
  await read(page, (f) => { for (const [k, v] of Object.entries(f)) localStorage.setItem(k, v); }, fixtures);
  await page.reload();
  await waitFor(page, booted);
  await waitOnline(page);
  const st = await read(page, () => ({ online: window.__game.online, button: !!document.getElementById('o-online'), note: document.querySelector('.net-off')?.textContent ?? '' }));
  c.ok('Service down: health check fails, so online play is not offered (no Online button) and the page says so', st.online.state === 'unavailable' && !st.button && st.note.length > 0, st);
  await pickSetting(page, '[data-preset="balanced"]');
  await page.click('#o-start');
  await waitFor(page, () => window.__game.screen === 'race' && window.__game.mode === 'race');
  await sleep(6000);
  const r = await read(page, () => ({ mode: window.__game.mode, phase: window.__game.race.phase, t: window.__game.race.t, preset: window.__game.preset, me: window.__game.localId }));
  c.ok('Service down: a local race runs on this device (graphics preset applied)', r.mode === 'race' && r.t > 1.5 && r.preset === 'balanced' && r.me === 'solo', r);
  await page.keyboard.press('Escape');
  await page.click('#o-menu');
  await page.click('#o-practice');
  await waitFor(page, () => window.__game.screen === 'race' && window.__game.mode === 'practice');
  c.ok('Service down: practice starts', true);
  await page.keyboard.press('Escape'); await page.click('#o-menu');
  const champ = await read(page, () => !!document.getElementById('o-champ-cont'));
  c.ok('Service down: the stored championship is offered to continue', champ);
  const kept = await read(page, (f) => Object.keys(f).filter((k) => localStorage.getItem(k) !== f[k]), fixtures);
  c.ok('Stored records and championship are byte-identical afterwards', kept.length === 0, kept);
  await pickSetting(page, '[data-preset="low"]');
  return [s];
}

/** Lobby flows and the 4-, 3- and 2-player races, all through the UI on the time-scaled server. */
async function lobby(run, c) {
  const url = run.fastUrl;
  const host = await openPage(run, url, 'small', { name: 'host', fpsCap: CAP });
  const phone = await openPage(run, url, 'phoneLo', { touch: true, name: 'phone', fpsCap: CAP });
  const tablet = await openPage(run, url, 'tabletLo', { touch: true, name: 'tablet', fpsCap: CAP });
  const desk = await openPage(run, url, 'small', { name: 'desk', fpsCap: CAP });
  const all = [host, phone, tablet, desk];
  const code = await createRoom(host, 'Host Ana');
  c.ok('Create room: a 6-character code is shown as text in the lobby', /^[A-Z2-9]{6}$/.test(code) && (await host.page.locator('#l-code').textContent()) === code, code);
  await joinRoom(phone, '<img src=x onerror="window.__xss=1">Zed', code.toLowerCase());
  await joinRoom(tablet, 'Tab', code);
  await joinRoom(desk, 'Desk', code);
  for (const s of all) await waitFor(s.page, () => window.__game.screen === 'lobby' && window.__game.net.room.participants.length === 4);
  const lob = await read(host.page, () => ({ rows: [...document.querySelectorAll('.lobby tbody tr')].map((r) => r.textContent.replace(/\s+/g, ' ').trim()), imgs: document.querySelectorAll('.lobby tbody img').length, xss: !!window.__xss }));
  const xssPhone = await read(phone.page, () => ({ xss: !!window.__xss, imgs: document.querySelectorAll('.overlay img').length }));
  c.ok('Lobby lists every driver with number, name and state; a name containing markup renders as text', lob.rows.length === 4 && lob.rows.some((r) => r.includes('<img src=x')) && lob.imgs === 0 && !lob.xss && !xssPhone.xss && xssPhone.imgs === 0, lob);
  await snapshotOf(phone.page, 'lobby-phone-portrait.png'); await snapshotOf(tablet.page, 'lobby-tablet.png'); await snapshotOf(host.page, 'lobby-laptop.png');
  for (const s of [phone, tablet, host]) c.ok(`Lobby layout (${s.view}): card fits the width, no sideways scroll`, (await layoutFacts(s.page)).fitsWidth && !(await layoutFacts(s.page)).docScrollX, await layoutFacts(s.page));
  // fifth human (opened only now: every open page renders, and SwiftShader shares four cores)
  const fifth = await openPage(run, url, 'phoneLandLo', { touch: true, name: 'fifth', fpsCap: CAP });
  await joinRoom(fifth, 'Fifth', code);
  await waitFor(fifth.page, () => document.getElementById('n-msg')?.textContent.length > 0 && !document.getElementById('n-msg').textContent.includes('Connecting'));
  const full = await read(fifth.page, () => ({ screen: window.__game.screen, msg: document.getElementById('n-msg').textContent, net: window.__game.net }));
  c.ok('A fifth driver is refused with "room is full" and stays on a usable menu', full.screen === 'online' && full.msg === STRINGS['net.err.full'] && full.net === null, full);
  c.ok('No page errors (fifth)', fifth.errors.length === 0, fifth.errors);
  await fifth.context.close();
  // readiness and permissions
  const start0 = await read(host.page, () => document.getElementById('l-start')?.getAttribute('aria-disabled'));
  await host.page.click('#l-start', { force: true });   // aria-disabled: still pressable, and the server refuses with a reason
  await waitFor(host.page, () => document.getElementById('l-msg').textContent.includes('ready') || document.getElementById('l-msg').textContent.includes('Not everyone'));
  const notStarted = await read(host.page, () => window.__game.net.room.state);
  c.ok('Start is refused until every driver is ready (the host sees why)', start0 === 'true' && notStarted === 'lobby', { start0, notStarted });
  c.ok('Only the host has Start; guests have Ready', (await phone.page.locator('#l-start').count()) === 0 && (await phone.page.locator('#l-ready').count()) === 1);
  await phone.page.locator('#l-ready').tap();
  await waitFor(host.page, () => window.__game.net.room.participants.filter((p) => p.ready).length === 1);
  await phone.page.locator('#l-ready').tap();
  await waitFor(host.page, () => window.__game.net.room.participants.filter((p) => p.ready).length === 0);
  c.ok('Ready and unready are shown to everyone', true);
  // host changes the track: others' ready clears
  await host.page.click('[data-ntrack="circuit-2"]');
  await waitFor(desk.page, () => window.__game.net.room.settings.track === 'circuit-2');
  c.ok('The host changes the track; every lobby shows it', true);
  for (const s of [phone, tablet]) await s.page.locator('#l-ready').tap();
  await desk.page.click('#l-ready');
  await waitFor(host.page, () => window.__game.net.room.participants.filter((p) => p.ready).length === 3);
  await host.page.click('#l-start');
  for (const s of all) await waitFor(s.page, () => window.__game.screen === 'race' && window.__game.net.raceId);
  for (const s of all) await waitFor(s.page, () => document.querySelector('#h-stand .me'), undefined, 20000).catch(() => null);
  await sleep(2000);
  const ids = await Promise.all(all.map(async (s) => read(s.page, () => { const g = window.__game, p = g.race.car(g.localId); return { me: g.localId, slot: p.idx, num: p.num, bay: p.bayHome, hudYou: document.querySelector('#h-stand .me')?.textContent ?? '', mine: g.bays.filter((b) => b.mine).length, mineNum: g.bays.find((b) => b.mine)?.num, camToCar: +Math.hypot(g.camTarget.x - p.x, -g.camTarget.z - p.y).toFixed(1) }; })));
  c.ok('Four browsers race: each follows its own driver ID and slot (nonzero slots included): HUD row "YOU", camera on its car, own bay painted with its number', new Set(ids.map((x) => x.me)).size === 4 && new Set(ids.map((x) => x.slot)).size === 4 && ids.filter((x) => x.slot > 0).length === 3 && ids.every((x) => x.hudYou.includes(str('hud.you')) && x.mine === 1 && x.mineNum === x.num && x.camToCar < 10), ids);
  const lateJoin = await openPage(run, url, 'laptop', { name: 'late', fpsCap: CAP });
  await joinRoom(lateJoin, 'Late', code);
  await waitFor(lateJoin.page, () => document.getElementById('n-msg').textContent.startsWith('That race'));
  c.ok('Join after the start is refused: the starting roster is locked', true);
  await lateJoin.context.close();
  // simultaneous distinct inputs: every seat's held pedals on the server match its own browser, never another's
  const samples = { match: 0, total: 0, distinct: 0 };
  const sampler = setInterval(async () => {
    try {
      const room = run.fast.room(code);
      if (!room || !room.race) return;
      const srv = Object.fromEntries(room.parts.map((p) => [p.id, `${+p.held.up}${+p.held.down}`]));
      const local = await Promise.all(all.map((s) => read(s.page, () => { const n = window.__game.net; return n && [n.me, `${+n.held.up}${+n.held.down}`]; })));
      samples.total++;
      if (local.every((l) => l && srv[l[0]] === l[1])) samples.match++;
      if (new Set(Object.values(srv)).size > 1) samples.distinct++;
    } catch { /* page busy */ }
  }, 700);
  const fin = await driveAll(all, done, 6 * 60000);
  clearInterval(sampler);
  c.ok('Distinct simultaneous inputs: each seat\'s server-side pedals match that browser (sampled), and seats differ', samples.total > 10 && samples.match / samples.total > 0.8 && samples.distinct > 3, samples);
  c.ok('4-player race: every browser drove to its own finish', fin.every((x) => !x.error), fin);
  for (const s of all) await waitFor(s.page, () => window.__game.screen === 'netres', undefined, 150000);
  const res = await Promise.all(all.map((s) => read(s.page, () => ({ digest: window.__game.net.result.digest, rows: [...document.querySelectorAll('.netres tbody tr')].map((r) => r.dataset.status + ':' + r.children[0].textContent), table: document.querySelector('.netres tbody').textContent.replace(/You/g, '') }))));
  c.ok('4-player race: every browser shows the same final server standings', new Set(res.map((r) => r.digest)).size === 1 && res[0].rows.length === 4, res.map((r) => r.rows));
  run.evidence.race4 = res[0].rows;
  // what each browser received over the lobby and the 4-player race: state frames and their average size on the wire
  run.evidence.stateFrames4 = await Promise.all(all.map((s) => read(s.page, () => ({ n: window.__lat.stateN, avgBytes: Math.round(window.__lat.stateBytes / Math.max(1, window.__lat.stateN)) }))));
  await snapshotOf(phone.page, 'results-phone-portrait.png');
  // reopen results: the same result again is not fresh and records nothing
  const before = await read(host.page, () => JSON.stringify(Object.entries(localStorage).filter(([k]) => k.startsWith('srgp.board') || k === 'srgp.champ')));
  // rematch: same room, same people
  const pids = await Promise.all(all.map((s) => read(s.page, () => window.__game.net.me)));
  await host.page.click('#r-rematch');
  for (const s of all) await waitFor(s.page, () => window.__game.screen === 'lobby');
  const again = await Promise.all(all.map((s) => read(s.page, () => ({ me: window.__game.net.me, code: window.__game.net.room.code }))));
  c.ok('Rematch returns everyone to the same room with the same participant IDs', again.every((a, i) => a.me === pids[i] && a.code === code), again);
  const after = await read(host.page, () => JSON.stringify(Object.entries(localStorage).filter(([k]) => k.startsWith('srgp.board') || k === 'srgp.champ')));
  c.ok('No local leaderboard or championship entry was created by the online race', before === after && after === '[]', after);
  // the creator leaves in the lobby: host passes on
  await host.page.click('#l-leave');
  await waitFor(host.page, () => window.__game.screen === 'title' && window.__game.net === null);
  await waitFor(phone.page, () => window.__game.net.room.participants.length === 3);
  const newHost = await read(phone.page, () => ({ host: window.__game.net.room.hostId === window.__game.net.me, start: !!document.getElementById('l-start') }));
  c.ok('Creator leaves the lobby: hosting passes to the earliest remaining driver, who gets Start', newHost.host && newHost.start, newHost);
  const three = [phone, tablet, desk];
  await tablet.page.locator('#l-ready').tap(); await desk.page.click('#l-ready');
  await waitFor(phone.page, () => window.__game.net.room.participants.filter((p) => p.ready).length === 2);
  await phone.page.locator('#l-start').tap();
  for (const s of three) await waitFor(s.page, () => window.__game.screen === 'race');
  const fin3 = await driveAll(three, done, 6 * 60000);
  for (const s of three) await waitFor(s.page, () => window.__game.screen === 'netres', undefined, 150000);
  const res3 = await Promise.all(three.map((s) => read(s.page, () => window.__game.net.result)));
  c.ok('3-player race (touch host): completed with identical standings everywhere', fin3.every((x) => !x.error) && new Set(res3.map((r) => r.digest)).size === 1 && res3[0].classification.length === 3, res3[0].classification.map((x) => `${x.pos}:${x.status}`));
  run.evidence.race3 = res3[0].classification.map((x) => `${x.pos ?? '-'}:${x.status}${x.dnfReason ? '/' + x.dnfReason : ''}`);
  // a guest leaves at results; 2 remain for the 2-player race
  await desk.page.click('#r-leave');
  await waitFor(phone.page, () => window.__game.net.room.participants.length === 2);
  await phone.page.locator('#r-rematch').tap();
  for (const s of [phone, tablet]) await waitFor(s.page, () => window.__game.screen === 'lobby');
  await tablet.page.locator('#l-ready').tap();
  await waitFor(phone.page, () => window.__game.net.room.participants.every((p) => p.ready || p.host));
  await phone.page.locator('#l-start').tap();
  for (const s of [phone, tablet]) await waitFor(s.page, () => window.__game.screen === 'race');
  // the winner's finish must not stop the other: tablet drives slower, phone finishes first
  const [fa, fb] = await Promise.all([driveUntil(phone, done, { budgetMs: 6 * 60000, opts: { pace: PACE } }).catch((e) => ({ error: String(e) })), (async () => { await sleep(4000); return driveUntil(tablet, done, { budgetMs: 6 * 60000, opts: { pace: PACE * 0.9 } }).catch((e) => ({ error: String(e) })); })()]);
  const mid = await read(tablet.page, () => window.__game.screen);
  for (const s of [phone, tablet]) await waitFor(s.page, () => window.__game.screen === 'netres', undefined, 150000).catch(async (e) => { throw new Error(`${e.message} ${JSON.stringify({ fa, fb, mid, now: await Promise.all([phone, tablet].map((x) => read(x.page, () => ({ screen: window.__game.screen, net: window.__game.net && { conn: window.__game.net.conn, state: window.__game.net.room?.state }, phase: window.__game.race.phase, cars: window.__game.race.cars.map((c) => c.status) })))) })}`); });
  const res2 = await Promise.all([phone, tablet].map((s) => read(s.page, () => window.__game.net.result)));
  c.ok('2-player race: completed; identical standings on both', !fa.error && !fb.error && res2[0].digest === res2[1].digest && res2[0].classification.length === 2, res2[0].classification.map((x) => `${x.pos}:${x.status}`));
  run.evidence.race2 = res2[0].classification.map((x) => `${x.pos ?? '-'}:${x.status}${x.dnfReason ? '/' + x.dnfReason : ''}`);
  void mid;
  for (const s of [phone, tablet]) { const b = s.page.locator('#r-leave'); if (await b.count()) await b.tap(); }
  return [host, phone, tablet, desk];
}

/** One representative race: queue at the box, automatic stop-and-go, own-bay refuelling with a fresh Throttle, override and Defer, final-lap DQ. */
async function service(run, c) {
  const url = run.realUrl;   // real time: scripted drivers keep up with the AI and finish inside the window
  const a = await openPage(run, url, 'small', { name: 'keys', fpsCap: CAP });
  const b = await openPage(run, url, 'phoneLandLo', { touch: true, name: 'touch', fpsCap: CAP });
  const code = await createRoom(a, 'Keys', { ai: true });
  await joinRoom(b, 'Touch', code);
  await waitFor(b.page, () => window.__game.screen === 'lobby');
  const aiCount = await read(a.page, () => window.__game.net.room.ai.length);
  c.ok('AI slots configured by the host are listed in the lobby', aiCount === 2, aiCount);
  await b.page.locator('#l-ready').tap();
  await waitFor(a.page, () => window.__game.net.room.participants.every((p) => p.ready || p.host));
  await a.page.click('#l-start');
  for (const s of [a, b]) await waitFor(s.page, () => window.__game.screen === 'race' && window.__game.race.phase === 'racing', undefined, 30000);
  // observe phases on both pages
  for (const s of [a, b]) await read(s.page, () => { const seen = (window.__seen = { sg: [], wait: [], modes: [], bayOwn: null, chips: new Set() }); setInterval(() => { const g = window.__game; if (!g.net) return; const p = g.race.car(g.localId); const last = (arr, v) => { if (v && arr[arr.length - 1] !== v) arr.push(v); }; last(seen.sg, p.sgPhase); last(seen.wait, p.pitWait); last(seen.modes, p.mode); if (p.mode === 'service') seen.bayOwn = p.bay === p.bayHome; for (const ch of document.querySelectorAll('#h-chips .chip')) seen.chips.add(ch.textContent); }, 30); });
  const room = run.real.room(code);
  const [ida, idb] = await Promise.all([a, b].map((s) => read(s.page, () => window.__game.localId)));
  const ai = room.race.cars.find((x) => !x.human);
  const A = room.race.car(ida), B = room.race.car(idb);
  // manual override on the touch driver: ask for a pit stop then override the route at the next switch
  await b.fingers.tap('#t-pit');
  await waitFor(b.page, () => { const g = window.__game; return g.race.car(g.localId).pitReq; });
  await b.fingers.tap('#t-lane');
  await waitFor(b.page, () => { const g = window.__game; return g.race.car(g.localId).laneOverride && document.getElementById('t-lane').dataset.cue === 'override'; }, undefined, 8000).catch(() => null);
  const ov = await read(b.page, () => { const g = window.__game, p = g.race.car(g.localId); return { override: p.laneOverride, route: g.race.nextRoute(p), cue: document.getElementById('t-lane').dataset.cue }; });
  c.ok('Touch: Lane while routed to the pits is a manual override (server state and pad cue)', ov.override && ov.cue === 'override', ov);
  // cancel the optional request again so the debt checks below are clean
  await b.fingers.tap('#t-pit');
  // seed three rear-end offences on the keyboard driver and an AI car at once: both owe a stop-and-go now -> the box queues
  // when an AI car is just ahead of the keyboard driver, both owe a stop-and-go at once: the second must queue for the box
  const T = room.race.T;
  const close = () => room.race.cars.find((x) => !x.human && x.mode === 'race' && T.gapS(T.wrapS(A.u), T.wrapS(x.u)) > 3 && T.gapS(T.wrapS(A.u), T.wrapS(x.u)) < 25 && room.race.apprLap(x) === room.race.apprLap(A));
  const pair = (async () => {
    await waitUntil(() => A.mode === 'race' && T.gapS(T.wrapS(A.u), T.PIT_IN0) > 60 && !!close(), 90000).catch(() => null);
    const q = close() ?? ai;
    for (let k = 0; k < 3; k++) { room.race.offence(A, B, 'rear'); room.race.offence(q, B, 'rear'); }
    return q.id;
  })();
  const both = [a, b];
  // the touch driver gets its stop-and-go just after passing the pit exit, so the next approach is a lap away, then defers it
  const deferTap = (async () => {
    const T = room.race.T;
    await waitUntil(() => B.mode === 'race' && B.lapsDone >= 1 && T.gapS(T.PIT_OUT1, T.wrapS(B.u)) > 5 && T.gapS(T.PIT_OUT1, T.wrapS(B.u)) < 40, 120000);
    for (let k = 0; k < 3; k++) room.race.offence(B, A, 'rear');
    await waitFor(b.page, () => { const g = window.__game, p = g.race.car(g.localId); return p.sgOwed > 0 && g.race.deferBlock(p) === null && !document.getElementById('t-defer').hidden; }, undefined, 20000);
    await b.fingers.tap('#t-defer');
    await waitFor(b.page, () => { const g = window.__game; return g.race.car(g.localId).sgDeferred; }, undefined, 5000);
    return true;
  })().catch((e) => String(e));
  // drive both until each has served its stop-and-go and has completed a fuel stop (back on the road)
  const served = (st) => done(st) || (st.sgOwed === 0 && st.pitStops >= 1 && st.mode === 'race' && st.lap >= 3);
  const r1 = await driveAll(both, served, 5 * 60000, { pace: SPACE });
  const queuedWith = await pair;
  const deferred = await deferTap;
  const seenA = await read(a.page, () => ({ ...window.__seen, chips: [...window.__seen.chips] }));
  const seenB = await read(b.page, () => ({ ...window.__seen, chips: [...window.__seen.chips] }));
  c.ok('Touch: Defer moves the stop-and-go to the next approach (server-side deferral)', deferred === true && seenB.sg.includes('deferred'), { deferred, sg: seenB.sg });
  c.ok('Automatic stop-and-go served for the keyboard driver (entry, serving, leaving) with no key needed', seenA.sg.join().includes('entry,serving,leaving') || seenA.sg.join().includes('queued,entry,serving,leaving'), { sg: seenA.sg, owedNow: A.sgOwed, offencesNow: A.offences, note: 'later stops come from real contacts by the scripted drivers' });
  const queued = [...seenA.sg, ...seenA.wait, ...seenB.sg, ...seenB.wait].some((x) => x === 'queued' || x === 'bay' || x === 'bayWait' || x === 'exit');
  c.ok('Shared pit queue: a driver waited for the box, a bay or the exit (seen in the HUD state)', queued, { queuedWith, a: seenA.wait, b: seenB.wait, sgA: seenA.sg, sgB: seenB.sg });
  c.ok('Own-bay refuelling: service in the driver\'s own bay, then a fresh Throttle press releases the car', [seenA, seenB].some((x) => x.bayOwn && (x.sg.includes('ready') || x.sg.includes('release')) && x.modes.includes('bayOut')), { a: [seenA.sg, seenA.modes], b: [seenB.sg, seenB.modes] });
  run.evidence.service = { aSg: seenA.sg, bSg: seenB.sg, aWait: seenA.wait, bWait: seenB.wait, r1 };
  // DQ and DNF in the shared standings. The scripted drivers are too slow on SwiftShader to reach lap 13 inside the AI's finish
  // window. Here the touch driver owes a stop
  // with a latched breach and is retired by the server (DQ deadline: leaving never escapes a DQ), the keyboard driver retires
  // (DNF), and the AI field runs on to the flag; both browsers must show the same server standings with DQ and DNF spelled out.
  for (let k = 0; k < 3; k++) room.race.offence(B, A, 'rear');
  B.svcBreach = 'stopGo';
  room.race.retire(idb);
  // #135: a driver whose race is over spectates (no card over the race); its Standings button opens the pending card
  await waitFor(b.page, () => window.__game.spec?.active && window.__game.screen === 'race', undefined, 15000).catch(() => null);
  await b.page.locator('#s-stand').tap().catch(() => null);
  const dqSeen = await waitFor(b.page, () => window.__game.screen === 'netwait' && document.querySelector('.netwait .place')?.textContent, undefined, 15000).then((h) => h.jsonValue()).catch(() => '');
  // the pending card is updated by every snapshot: its buttons must stay the same elements, and keep the keyboard focus
  const kept = await read(b.page, async () => {
    const watch = document.getElementById('w-watch'), leave = document.getElementById('w-leave');
    leave?.focus();
    const tick0 = window.__game.net.tick;
    await new Promise((r) => setTimeout(r, 1500));
    return { snaps: window.__game.net.tick - tick0, same: !!watch && watch.isConnected && document.getElementById('w-watch') === watch && document.getElementById('w-leave') === leave, focus: document.activeElement?.id ?? '' };
  });
  c.ok('Pending card: Watch and Leave stay mounted and keep focus while snapshots update the standings', kept.snaps > 5 && kept.same && kept.focus === 'w-leave', kept);
  room.race.retire(ida);
  for (const s of both) await waitFor(s.page, () => window.__game.screen === 'netres', undefined, 150000);
  const res = await Promise.all(both.map((s) => read(s.page, () => ({ r: window.__game.net.result, rows: [...document.querySelectorAll('.netres tbody tr')].map((x) => `${x.dataset.status}|${x.children[2].textContent}|${x.children[5].textContent}`) }))));
  const rowB = res[0].r.classification.find((x) => x.id === idb), rowA = res[0].r.classification.find((x) => x.id === ida);
  c.ok('DQ and DNF are explicit in the pending card and the final standings, identical on both browsers', dqSeen.startsWith(STRINGS['res.youDq']) && rowB.status === 'dq' && rowA.status === 'dnf' && res[0].r.digest === res[1].r.digest && JSON.stringify(res[0].rows) === JSON.stringify(res[1].rows.map((r) => r)) && res[0].rows.some((r) => r.startsWith('dq|DQ')) && res[0].rows.some((r) => r.startsWith('dnf|DNF')), { dqSeen, rows: res[0].rows });
  run.evidence.serviceResult = res[0].r.classification.map((x) => `${x.pos ?? '-'}:${x.status}${x.dqReason ? '/' + x.dqReason : ''}${x.dnfReason ? '/' + x.dnfReason : ''}`);
  await snapshotOf(b.page, 'results-phone-landscape-dq.png');
  return [a, b];
}

/** Real time through the latency proxy: responsiveness and snapshots, reverse, focus/background, disconnects, reload and expiry. */
async function connection(run, c) {
  const url = run.realUrl;
  const P = run.proxy.ctl;
  // ---- the protocol path alone (no rendering): a headless client with the browser's client module, through the same proxy
  const proto = async (label) => {
    const cl = new run.qa.OnlineClient(`ws://127.0.0.1:${run.proxy.port}/ws`, run.qa.WebSocket, { headers: { origin: 'http://localhost:4182' } });
    await cl.connect();
    const j = await cl.request({ t: 'create', name: 'Probe', mode: 'solo', settings: { track: 'circuit-1' } });
    cl.send({ t: 'start' });
    let snap = null, recovered = 0, maxStallT = 0;
    const me = () => snap.cars.find((c) => c.id === j.you);
    cl.onMessage = (m) => {
      if (m.t !== 'state') return;
      snap = m.snap;
      recovered += m.ev.filter((e) => e.type === 'recover' && e.car === j.you).length;
      maxStallT = Math.max(maxStallT, me().stallT ?? 0);
    };
    await waitUntil(() => snap && snap.phase === 'racing', 20000);
    cl.startHeartbeat();
    const out = [];
    for (let k = 0; k < 15; k++) {
      // A car that sits still on the racing lane for 3 s is recovered to its bay (#69), where Brake no longer shows, so the
      // probe must never wait at a standstill: before each press it drives on under Throttle at least as far and as fast as
      // ends a stopped-on-track episode (STALL.goDist 4 m at goV 3 m/s), so every count starts again from zero. The speed
      // stays low (about 4-6 m/s, under any corner limit) and the press stops it within a fraction of a second.
      const u0 = me().u;
      cl.setHeld(true, false);
      await waitUntil(() => me().mode === 'race' && me().v >= 4 && me().u - u0 >= 6, 5000);
      const t0 = performance.now();
      cl.setHeld(false, true);
      await waitUntil(() => me().brake > 0, 3000);
      out.push(performance.now() - t0);
      cl.setHeld(false, false);
      await waitUntil(() => me().brake === 0, 3000);
    }
    cl.send({ t: 'leave' }); cl.close();
    const v = out.sort((x, y) => x - y);
    // `recovered` 0 and `maxStallT` under the 3 s grace: the probe measured the protocol, never the stopped-on-track rule
    const r = { label, n: v.length, medianMs: +v[Math.floor(v.length / 2)].toFixed(1), p90Ms: +v[Math.floor(v.length * 0.9)].toFixed(1), maxMs: +v.at(-1).toFixed(1), recovered, maxStallT: +maxStallT.toFixed(2) };
    run.evidence.protocolLatency = [...(run.evidence.protocolLatency ?? []), r];
    return r;
  };
  const pl0 = await proto('loopback');
  c.ok('Protocol path, loopback: press -> server step -> next 20 Hz snapshot (headless client, no rendering)', pl0.medianMs < 120 && pl0.recovered === 0, pl0);
  P.delayMs = 60; P.jitterMs = 30;
  const pl1 = await proto('+60 ms each way, 0-30 ms jitter');
  c.ok('Protocol path, induced latency: confirmation grows by about the added round trip only', pl1.medianMs < pl0.medianMs + 220 && pl1.recovered === 0, pl1);
  P.delayMs = 0; P.jitterMs = 0;
  const a = await openPage(run, url, 'small', { name: 'keys' });
  // ---- Escape while a create is still unanswered (stalled link) cancels it: no seat is kept and no room is entered later
  await goOnline(a, 'Cancel');
  const creates0 = run.real.log.lines.filter((l) => l.includes('room.create')).length;
  // long enough for an unthrottled software-rendered page to reach the Escape while the link is still held
  P.stallUntil = Date.now() + 15000;
  await a.page.click('#n-solo');
  await waitFor(a.page, () => window.__game.net && window.__game.net.conn === 'connecting', undefined, 2000);
  await read(a.page, () => document.activeElement?.blur());   // Escape typed into the name field belongs to the field
  await a.page.keyboard.press('Escape');
  const cancelled = await read(a.page, () => ({ screen: window.__game.screen, mode: window.__game.mode, net: !!window.__game.net }));
  await sleep(Math.max(0, P.stallUntil - Date.now()) + 4000);
  P.stallUntil = 0;
  const after = await read(a.page, () => ({ screen: window.__game.screen, mode: window.__game.mode, net: !!window.__game.net, seat: sessionStorage.getItem('srgp.seat') }));
  const creates = run.real.log.lines.filter((l) => l.includes('room.create')).length - creates0;
  c.ok('Escape while connecting cancels the create: back on the title, and the late reply does not open a lobby or keep a seat', cancelled.screen === 'title' && !cancelled.net && after.screen === 'title' && after.mode === 'race' && !after.net && after.seat === null && a.errors.length === 0, { cancelled, after, creates });
  const b = await openPage(run, url, 'phoneLo', { touch: true, name: 'phone', fpsCap: CAP });
  const code = await createRoom(a, 'Keys');
  await joinRoom(b, 'Phone', code);
  await waitFor(b.page, () => window.__game.screen === 'lobby');
  await b.page.locator('#l-ready').tap();
  await waitFor(a.page, () => window.__game.net.room.participants.every((p) => p.ready || p.host));
  await a.page.click('#l-start');
  for (const s of [a, b]) await waitFor(s.page, () => window.__game.screen === 'race' && window.__game.race.phase === 'racing', undefined, 30000);
  const room = run.real.room(code);
  const [ida, idb] = await Promise.all([a, b].map((s) => read(s.page, () => window.__game.localId)));
  const A = room.race.car(ida), B = room.race.car(idb);
  const seat = (id) => room.parts.find((p) => p.id === id);

  // ---- responsiveness: press-to-drawn time and snapshot buffer, ordinary then induced latency, then a stall
  const measure = async (label) => {
    await read(a.page, () => { window.__lat.net = []; window.__lat.drawn = []; });
    const t0 = await read(a.page, () => ({ ...window.__game.net.buf })), p0 = await read(a.page, () => ({ ...window.__game.net.pred }));
    const w0 = Date.now();
    for (let k = 0; k < 8; k++) {
      await driveFor(a, 1200);
      await a.keys.release();
      await waitFor(a.page, () => window.__game.race.car(window.__game.localId).brake === 0, undefined, 3000).catch(() => null);
      await read(a.page, () => { window.__lat.arm = true; });
      await a.page.keyboard.down('KeyS'); await sleep(350); await a.page.keyboard.up('KeyS');
      await sleep(250);
    }
    const r = await read(a.page, () => ({ net: window.__lat.net, drawn: window.__lat.drawn, buf: { ...window.__game.net.buf }, pred: { ...window.__game.net.pred }, lag: window.__game.net.lagMs, stateFrames: { n: window.__lat.stateN, avgBytes: Math.round(window.__lat.stateBytes / Math.max(1, window.__lat.stateN)) } }));
    const stat = (xs) => { const v = [...xs].sort((x, y) => x - y); const q = (p) => (v.length ? v[Math.min(v.length - 1, Math.floor(p * v.length))] : null); return { n: v.length, median: q(0.5), p90: q(0.9), max: v.at(-1) ?? null }; };
    const frames = r.buf.frames - t0.frames, wall = (Date.now() - w0) / 1000;
    const out = { label, toServerState: stat(r.net), toDrawnFrame: stat(r.drawn), fps: +(frames / wall).toFixed(1), starvedFrames: r.buf.starved - t0.starved, frames, reanchors: r.buf.reanchors - t0.reanchors, maxGapMs: Math.round(r.buf.maxGapMs), depth: r.buf.depth, staleSnaps: r.buf.stale - t0.stale, stateFrames: r.stateFrames,
      // #202: frames the own car was drawn from its prediction, re-seed error (m), largest offset drawn (m), held from stepping back
      pred: { frames: r.pred.frames - p0.frames, predicted: r.pred.predicted - p0.predicted, reseeds: r.pred.reseeds - p0.reseeds, errMax: +r.pred.errMax.toFixed(2), leadMax: +r.pred.leadMax.toFixed(2), held: r.pred.held - p0.held, snaps: r.pred.snaps - p0.snaps } };
    run.evidence.latency = [...(run.evidence.latency ?? []), out];
    return out;
  };
  const driveFor = (s, ms) => { const end = Date.now() + ms; return driveUntil(s, (st) => Date.now() > end || done(st), { budgetMs: ms + 5000, opts: { pace: PACE } }); };
  const m0 = await measure('loopback (no added delay)');
  c.ok('Browser, loopback: Brake press -> server state -> drawn frame recorded (SwiftShader frame rate shown; diagnostic)', m0.toServerState.n >= 4 && m0.staleSnaps === 0, m0);
  P.delayMs = 60; P.jitterMs = 30;
  const m1 = await measure('+60 ms each way, 0-30 ms jitter');
  c.ok('Browser, +60 ms/0-30 ms jitter: presses confirmed, buffer bounded, no stale snapshot applied (diagnostic)', m1.toServerState.n >= 4 && m1.depth <= 24 && m1.staleSnaps === 0, m1);
  // #202: the own car is drawn from its local prediction while it races, re-seeded from the snapshots, its offset bounded.
  // Judged only at PRED_MIN_FPS or more: below that most frame gaps near the 300 ms jump and the link reads as stale, so
  // falling back (and jumping) is the designed behaviour on a slow software-rendered page, not a defect
  const predCheck = 'Own-car prediction: in use while driving under induced latency, re-seeded from snapshots, offset bounded (no snap)';
  if (m1.fps >= PRED_MIN_FPS) c.ok(predCheck, m1.pred.predicted > m1.pred.frames * 0.3 && m1.pred.reseeds > 20 && m1.pred.leadMax < 6 && m1.pred.snaps === 0, { fps: m1.fps, ...m1.pred });
  else c.unavailable(predCheck, `page drew at ${m1.fps} fps, under ${PRED_MIN_FPS}: prediction falls back by design there (${JSON.stringify(m1.pred)})`);
  P.delayMs = 0; P.jitterMs = 0;
  const rt0 = A.raceTime ?? room.race.raceTime;
  const laps0 = await read(a.page, () => window.__game.race.car(window.__game.localId).lapsDone);
  const evBefore = await read(a.page, () => window.__game.net.buf.reanchors);
  // rolling into the stall: the measurements above end at a standstill, and a car still for 3 s is recovered to its bay (#69)
  await driveFor(a, 1500);
  P.stallUntil = Date.now() + 1500;
  // #177: a stalled stream (no snapshot for ~0.5 s) silences the looping voices while the link is still open
  const stallQuiet = await waitFor(a.page, () => { const l = window.__game.sound; return !!l && !l.net && [...l.motors, l.squeal, l.refuel, l.crowd].every((g) => g < 1e-3); }, undefined, 1500).then(() => true, () => false);
  await sleep(Math.max(0, P.stallUntil - Date.now()) + 1000);
  const st = await read(a.page, () => ({ buf: { ...window.__game.net.buf }, laps: window.__game.race.car(window.__game.localId).lapsDone, conn: window.__game.net.conn }));
  const stall = { serverAdvancedS: +(room.race.raceTime - rt0).toFixed(2), maxGapMs: st.buf.maxGapMs, reanchors: st.buf.reanchors - evBefore, lapsBefore: laps0, lapsAfter: st.laps, conn: st.conn };
  run.evidence.stall = stall;
  // the page notes an arrival when its main thread gets to the message: at SwiftShader's 2-3 fps that is up to one frame late
  // on either side of the stall, so the gap it sees is the 1.5 s stall within one frame (100 ms at a usable frame rate)
  stall.frameMs = Math.round(1000 / Math.max(1, m1.fps));
  c.ok('1.5 s stall: the looping audio fades to 0 while no snapshots arrive, and the link flag is back once they flow (#177)', stallQuiet && (await read(a.page, () => window.__game.sound?.net)) === true, { stallQuiet, sound: await read(a.page, () => window.__game.sound) });
  c.ok('1.5 s stall: the shared race keeps running on the server, the client holds then re-anchors, no lap replayed', stall.serverAdvancedS > 2 && stall.maxGapMs >= 1500 - Math.max(100, stall.frameMs) && stall.conn === 'connected' && st.laps >= laps0 && st.laps <= laps0 + 1, stall);
  // the stalled link let the car stand (its held pedals time out on the server): drive on first, so the standstill before
  // reverse engages starts a fresh stopped-on-track count (#69, 3 s) instead of adding to the one the stall began
  // ...and on the racing lane with no pit request: the driver asks for a stop when fuel is low, and holding Brake on the
  // way in would end in the bay, not in reverse
  for (const end = Date.now() + 20000; Date.now() < end;) {
    await driveFor(a, 400);
    if (await read(a.page, () => { const g = window.__game, p = g.race.car(g.localId); return p.mode === 'race' && p.v > 3 && !p.pitReq && !p.fuelReq && !p.change; })) break;
  }
  await a.keys.release();

  // ---- deliberate reverse (keyboard): stop, keep holding Brake
  await a.page.keyboard.down('KeyS');
  // judged on the server's car: the mirror car's `v` is the drawn (delayed, #200) speed, which can still read 0 here.
  // The values are the ones the wait saw, so a later step cannot change them before they are checked
  let srv = null;
  await waitUntil(() => { if (A.revOn && A.v < -0.2) srv = { revOn: A.revOn, v: +A.v.toFixed(2) }; return !!srv; }, 6000).catch(() => null);
  // the HUD chip follows the snapshot that carries revOn: give it a moment to arrive
  await waitFor(a.page, (s) => document.getElementById('h-chips').textContent.includes(s), str('hud.reverse'), 2000).catch(() => null);
  const rev = { revOn: srv?.revOn ?? false, v: srv?.v ?? 0, chips: await read(a.page, () => document.getElementById('h-chips').textContent) };
  await a.page.keyboard.up('KeyS');
  await sleep(400);
  const revOff = A.revOn;
  c.ok('Deliberate reverse online: holding Brake at a standstill reverses (server state), release ends it', rev.revOn && rev.v < 0 && rev.chips.includes(str('hud.reverse')) && !revOff, rev);

  // ---- menu and lost focus: controls released, server informed, race not paused
  await a.page.keyboard.down('KeyW');
  await waitFor(a.page, () => window.__game.race.car(window.__game.localId).throttle > 0.3, undefined, 3000);
  await a.page.keyboard.press('Escape');
  const t1 = room.race.raceTime;
  await sleep(400);
  const menu = { screen: await read(a.page, () => window.__game.screen), serverHeld: { ...seat(ida).held }, raceAdvanced: +(room.race.raceTime - t1).toFixed(2), title: await a.page.locator('.overlay h2').textContent() };
  c.ok('Menu online: this client\'s Throttle is released on the server at once; the race keeps running', menu.screen === 'pause' && !menu.serverHeld.up && menu.raceAdvanced > 0.3 && menu.title === STRINGS['net.menuTitle'], menu);
  await a.page.click('#o-resume');
  await sleep(500);
  const stale = { held: { ...seat(ida).held }, local: await read(a.page, () => window.__game.input.held('throttle')) };
  c.ok('Returning from the menu does not restore the held key (fresh press needed)', !stale.held.up && !stale.local, stale);
  await a.page.keyboard.up('KeyW');

  // ---- mobile background with a finger on Throttle
  const finger = await b.fingers.put('#t-throttle');
  await waitFor(b.page, () => window.__game.race.car(window.__game.localId).throttle > 0.2, undefined, 3000);
  await read(b.page, () => { Object.defineProperty(document, 'hidden', { value: true, configurable: true }); Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
  const t2 = room.race.raceTime;
  await sleep(500);
  const bg = { screen: await read(b.page, () => window.__game.screen), serverHeld: { ...seat(idb).held }, raceAdvanced: +(room.race.raceTime - t2).toFixed(2) };
  c.ok('Mobile background: controls released and the server told at once; the shared race is not paused', bg.screen === 'pause' && !bg.serverHeld.up && bg.raceAdvanced > 0.3, bg);
  await read(b.page, () => { Object.defineProperty(document, 'hidden', { value: false, configurable: true }); Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
  await b.page.locator('#o-resume').tap();
  await sleep(700);
  const ret = { screen: await read(b.page, () => window.__game.screen), held: { ...seat(idb).held }, local: await read(b.page, () => window.__game.input.held('throttle')) };
  c.ok('Back from background: the finger still on the glass does not count until it presses again', ret.screen === 'race' && !ret.held.up && !ret.local, ret);
  await b.fingers.lift(finger);

  // ---- disconnect while accelerating, then the automatic reconnect
  await a.page.keyboard.down('KeyW');
  await waitFor(a.page, () => window.__game.race.car(window.__game.localId).throttle > 0.3, undefined, 3000);
  const lapsA = A.lapsDone;
  // #177: motors sounding before the drop; an in-page watcher notes when every looping voice is silent after it
  const sndBefore = await waitFor(a.page, () => { const l = window.__game.sound; return !!l && l.state === 'running' && l.net && l.motors.some((g) => g > 0.01) && l; }, undefined, 5000).then((h) => h.jsonValue(), () => read(a.page, () => window.__game.sound));
  await read(a.page, () => {
    const w = (window.__sndDrop = { t0: performance.now(), quietMs: -1, conn: '' });
    const id = setInterval(() => { const l = window.__game.sound; if (l && [...l.motors, l.squeal, l.refuel, l.crowd].every((g) => g < 1e-3)) { w.quietMs = Math.round(performance.now() - w.t0); w.conn = window.__game.net?.conn ?? ''; w.screen = window.__game.screen; w.net = l.net; clearInterval(id); } }, 20);
    // reconnects are held off (__qaBlockWs) until the silence is seen: on loopback the first resume can land within a frame
    window.__qaBlockWs = true;
    window.__game.netDrop();
  });
  await sleep(120);
  const drop = { held: { ...seat(ida).held }, connected: !!seat(ida).peer };
  drop.banner = await waitFor(a.page, () => document.getElementById('net-banner').textContent, undefined, 3000).then((h) => h.jsonValue()).catch(() => '');
  await waitFor(a.page, () => window.__sndDrop.quietMs >= 0, undefined, 3000).catch(() => {});
  await read(a.page, () => { window.__qaBlockWs = false; });
  await waitFor(a.page, () => window.__game.net && window.__game.net.conn === 'connected', undefined, 15000);
  await sleep(500);
  const rec = await read(a.page, () => ({ me: window.__game.net.me, reconnects: window.__game.net.reconnects, held: window.__game.input.held('throttle') }));
  c.ok('Disconnect while accelerating: the server neutralizes that car at once; the banner says reconnecting', !drop.held.up && drop.banner.startsWith(str('net.reconnecting')), drop);
  c.ok('Reconnect restores the same car and progress; the held key needs a fresh press', rec.me === ida && rec.reconnects > 0 && !rec.held && !seat(ida).held.up && A.lapsDone >= lapsA && A.status === 'running', { rec, laps: [lapsA, A.lapsDone] });
  await a.page.keyboard.up('KeyW');
  // #177: silent within ~0.5 s of the drop (plus a frame or two of SwiftShader's slow frames, as the stall check allows),
  // still on the race screen while reconnecting; after the reconnect a fresh press is heard again
  const sndDrop = await read(a.page, () => window.__sndDrop);
  const quietBy = 500 + 2 * Math.max(100, stall.frameMs);
  c.ok(`Disconnect: the motors were sounding and every looping voice is at 0 within ${quietBy} ms, on the race screen while reconnecting (#177)`, sndBefore?.net === true && sndBefore.motors.some((g) => g > 0.01) && sndDrop.quietMs >= 0 && sndDrop.quietMs <= quietBy && sndDrop.screen === 'race' && sndDrop.conn === 'reconnecting', { quietBy, sndBefore, sndDrop });
  await a.page.keyboard.down('KeyW');
  const sndBack = await waitFor(a.page, () => { const l = window.__game.sound; return !!l && l.state === 'running' && l.live && l.net && l.crowd > 1e-3 && l.motors.some((g) => g > 0.01) && l; }, undefined, 8000).then((h) => h.jsonValue(), () => read(a.page, () => window.__game.sound));
  await a.page.keyboard.up('KeyW');
  c.ok('Reconnected: the link flag is back and the motors and crowd sound again on a fresh press (#177)', !!sndBack && sndBack.net && sndBack.motors.some((g) => g > 0.01) && sndBack.crowd > 1e-3, sndBack);

  // ---- reload the phone mid-race: Rejoin from the title within the grace period
  await b.page.reload();
  await waitFor(b.page, booted);
  await waitOnline(b.page);
  await b.page.locator('#o-rejoin').tap();
  await waitFor(b.page, () => window.__game.screen === 'race' && window.__game.net && window.__game.net.me, undefined, 15000).catch(async (e) => { throw new Error(`${e.message} ${JSON.stringify(await read(b.page, () => ({ screen: window.__game.screen, msg: document.getElementById('n-msg')?.textContent, net: window.__game.net && window.__game.net.conn })))} ${run.real.log.lines.slice(-10).join(' ')}`); });
  c.ok('Page reload: Rejoin from the title resumes the same seat before expiry', (await read(b.page, () => window.__game.localId)) === idb);

  // ---- expiry: the phone cannot reconnect for longer than the grace period
  // blocked inside the page's own WebSocket class, not with page.routeWebSocket: see __qaBlockWs in openPage (#78)
  await read(b.page, () => { window.__qaBlockWs = true; window.__game.netDrop(); });
  await waitFor(b.page, () => window.__game.screen === 'online', undefined, (run.real.cfg.graceS + 15) * 1000).catch(async (e) => { throw new Error(`${e.message} ${JSON.stringify(await read(b.page, () => ({ screen: window.__game.screen, net: window.__game.net && { conn: window.__game.net.conn, state: window.__game.net.room?.state }, me: window.__game.race.car(window.__game.localId)?.status, card: document.querySelector('.overlay.show .card')?.textContent?.slice(0, 160) })))}`); });
  const exp = await read(b.page, () => ({ msg: document.getElementById('n-msg').textContent, seat: sessionStorage.getItem('srgp.seat') }));
  // a multiplayer car still racing when its seat expires names the room and says the car was retired (net.end.disconnectedRace,
  // docs/online-client.md "Reconnect"), not the room-less net.end.expired this check once expected while it never got this far
  c.ok('Seat expiry: the phone is told its seat in this room expired and its car retired; the stored seat is gone', exp.msg === STRINGS['net.end.disconnectedRace'].replace('{code}', code) && exp.seat === null, exp);
  await read(b.page, () => { window.__qaBlockWs = false; });
  await b.page.fill('#n-code', code);
  await b.page.locator('#n-join').tap();
  await waitFor(b.page, () => document.getElementById('n-msg').textContent.startsWith('That race'));
  c.ok('An expired seat cannot be re-claimed as a new driver through the UI (join refused: race started)', B.status !== 'running', { status: B.status, reason: B.dnfReason ?? B.dqReason });
  // the creator's car retires on Leave; the room has nobody left racing, so it closes without a result
  await a.page.keyboard.press('Escape');
  await a.page.click('#o-leave');
  await waitFor(a.page, () => window.__game.screen === 'title' && window.__game.net === null);
  c.ok('Leave race from the menu ends this seat and returns to the title', A.status !== 'running', { status: A.status, reason: A.dnfReason });
  return [a, b];
}

/** Menus and race HUD at phone, tablet and desktop sizes, with the online pieces in place. */
async function layout(run, c) {
  const pages = [];
  for (const view of ['phoneNarrow', 'phonePortrait', 'phoneLandscape', 'tablet', 'tabletPortrait', 'desktop']) {
    const s = await openPage(run, run.fastUrl, view, { touch: !!VIEWS[view].hasTouch, feedback: view === 'phoneNarrow' });
    pages.push(s);
    const { page } = s;
    await waitOnline(page);
    await snapshotOf(page, `title-${view}.png`);
    await page.click('#o-online');
    const menu = await layoutFacts(page);
    await snapshotOf(page, `online-menu-${view}.png`);
    c.ok(`${view}: online menu fits (no sideways scroll); every control is at least 40 px`, menu.fitsWidth && !menu.docScrollX && menu.small.length === 0, menu);
    await page.fill('#n-name', 'Layout');
    await page.click('#n-solo');
    await waitFor(page, () => window.__game.screen === 'lobby');
    const lob = await layoutFacts(page);
    await snapshotOf(page, `lobby-solo-${view}.png`);
    const label = await page.locator('.lobby .lbl2').first().textContent();
    c.ok(`${view}: connected-solo lobby fits and is labelled as connected solo`, lob.fitsWidth && !lob.docScrollX && lob.small.length === 0 && label.startsWith(STRINGS['net.modeSolo']), { ...lob, label });
    // #199: the lobby's ping reading (the first ping goes 1 s after the handshake)
    const lping = await waitVal(page, () => { const e = document.querySelector('.lobby [data-netq]'); return e && /^\d+ ms$/.test(e.textContent.trim()) && e.dataset.level !== 'none' ? { text: e.textContent.trim(), level: e.dataset.level } : null; }, 10000);
    c.ok(`${view}: the lobby shows a measured ping with its quality level (#199)`, !!lping, lping);
    await page.click('#l-start');
    await waitFor(page, () => window.__game.screen === 'race');
    await sleep(800);
    // #199: the HUD's ping indicator, measured while racing, on screen and clear of every other HUD part and control
    const nq = await waitVal(page, () => {
      const e = document.getElementById('h-net');
      if (!e || e.hidden || !/^\d+ ms$/.test(e.textContent.trim())) return null;
      const r = (x) => { const b = x.getBoundingClientRect(); return { x: b.x, y: b.y, r: b.right, b: b.bottom }; };
      const me = r(e), hit = (a, b) => a.x < b.r - 0.5 && b.x < a.r - 0.5 && a.y < b.b - 0.5 && b.y < a.b - 0.5;
      const others = [...document.querySelectorAll('.tc, .tr .btn, #h-mini, #h-status, .tbtn, .bl')].filter((x) => x.getClientRects().length && getComputedStyle(x).visibility !== 'hidden');
      const tl = r(document.querySelector('.tl'));
      return { text: e.textContent.trim(), level: e.dataset.level, tip: e.title, rect: me, font: parseFloat(getComputedStyle(e).fontSize), inTl: me.x >= tl.x && me.r <= tl.r && me.y >= tl.y && me.b <= tl.b, onScreen: me.x >= 0 && me.y >= 0 && me.r <= innerWidth && me.b <= innerHeight, overlaps: others.filter((x) => hit(me, r(x))).map((x) => x.id || x.className), ping: window.__game.net.ping };
    }, 10000);
    c.ok(`${view}: race HUD shows the ping indicator (ms and level, 12 px text) on screen inside its panel, overlapping nothing (#199)`, !!nq && ['good', 'fair', 'poor'].includes(nq.level) && nq.onScreen && nq.inTl && nq.overlaps.length === 0 && nq.font >= 12 && nq.ping.samples > 0, nq);
    await snapshotOf(page, `race-${view}.png`);
    const hud = await read(page, () => { const r = (id) => document.getElementById(id)?.getBoundingClientRect(); const pad = !document.getElementById('t-pad').hidden; const b = r('t-throttle'); return { pad, throttle: b && { w: Math.round(b.width), h: Math.round(b.height), right: Math.round(b.right), bottom: Math.round(b.bottom) }, vw: innerWidth, vh: innerHeight, me: window.__game.localId.startsWith('p_') }; });
    c.ok(`${view}: online race HUD follows the server seat; touch pad ${VIEWS[view].hasTouch ? 'shown and on screen' : 'hidden'}`, hud.me && (VIEWS[view].hasTouch ? hud.pad && hud.throttle.right <= hud.vw && hud.throttle.bottom <= hud.vh : !hud.pad), hud);
    if (s.fingers) await s.fingers.tap('#t-pause'); else await page.keyboard.press('Escape');
    await waitFor(page, () => window.__game.screen === 'pause', undefined, 5000).catch(() => null);
    const pm = await layoutFacts(page);
    c.ok(`${view}: race menu fits`, pm.fitsWidth && !pm.docScrollX, pm);
    if (view === 'phoneNarrow') {
      // #199: a bug report sent from the race carries the connection numbers (in `online`, a field every server accepts)
      await page.locator('.fb-pause-link').click();
      const ctx = await waitVal(page, () => document.querySelector('.fb-ctx pre')?.textContent || null, 10000);
      const line = /^online: (.*)$/m.exec(ctx ?? '')?.[1] ?? '';
      c.ok(`${view}: the feedback form's context names RTT, jitter, starved frames, the interpolation delay (#200) and reconnects (#199)`, /^available; rtt \d+ms \(\d+-\d+, n\d+\), jitter \d+ms, lost \d+, starved \d+\/\d+ \([\d.]+%\), maxgap \d+ms, delay \d+ms, reconnects 0$/.test(line) && line.length <= 300, { line, ctx });
      await page.keyboard.press('Escape');
      await waitFor(page, () => !document.querySelector('.fb-modal'), undefined, 5000).catch(() => null);
    }
    await page.locator('#o-leave').click();
    await waitFor(page, () => window.__game.screen === 'title');
    await s.context.close();
  }
  return [];
}


/**
 * Accounts and driver profiles (#24) against a room server with the local test database: create an account (loading and
 * error states), restore it in a clean second browser, rename, race as a signed-in driver beside a guest with an HTML-like
 * name rendered as text in the lobby, HUD and results, then sign out without losing local saves. Phone sizes get a simulated
 * on-screen keyboard (the layout viewport shrinks, as Android Chrome does): the focused field must stay visible.
 */
async function accounts(run, c) {
  if (!run.acctUrl) { c.unavailable('Accounts in the browser', 'SLOTRUSH_TEST_DATABASE_URL not set: no local database for the account server'); return []; }
  const NAME = '<b>Zed</b>&amp;';
  const USER = `zed_${Date.now().toString(36).slice(-6)}`, PASS = 'zed browser pw 1';
  const fixtures = { 'srgp.champ': JSON.stringify({ v: 1, car: 'blaze', initials: 'QA', rounds: [], startedAt: 1 }), 'srgp.lb.race.circuit-1': '[{"id":"x","initials":"QA","car":"blaze","ms":61000,"at":1}]', 'srgp.ghost.circuit-1.blaze.QA': '{"v":1}' };
  const a = await openPage(run, run.acctUrl, 'phonePortrait', { touch: true, name: 'phone A' });
  await read(a.page, (f) => { for (const [k, v] of Object.entries(f)) localStorage.setItem(k, v); }, fixtures);
  await a.page.reload();
  await waitFor(a.page, booted, undefined, 120000);
  await waitOnline(a.page);
  await waitFor(a.page, () => window.__game.auth.state === 'guest', undefined, 15000);
  c.ok('Health reports accounts: the title offers Sign in, the browser restores as a guest', (await a.page.locator('#o-account').textContent()) === STRINGS['acct.signIn'], await read(a.page, () => window.__game.auth));
  await a.page.click('#o-account');
  await a.page.click('#a-tab-register');
  // simulated on-screen keyboard: the layout viewport loses about 40% of its height while a field has focus
  const kb = async (page, view, fieldSel) => {
    const full = VIEWS[view].viewport;
    await page.focus(fieldSel);
    await page.setViewportSize({ width: full.width, height: Math.round(full.height * 0.58) });
    await sleep(300);
    const f = await read(page, (sel) => { const e = document.querySelector(sel); const r = e.getBoundingClientRect(); const card = document.querySelector('.overlay.show .card'); return { top: Math.round(r.top), bottom: Math.round(r.bottom), vh: innerHeight, vw: innerWidth, focused: document.activeElement === e, cardScrolls: card.scrollHeight > card.clientHeight, docScrollX: document.documentElement.scrollWidth > innerWidth + 1, fontPx: parseFloat(getComputedStyle(e).fontSize) }; }, fieldSel);
    await page.setViewportSize(full);
    return { ...f, visible: f.top >= 0 && f.bottom <= f.vh, okFont: f.fontPx >= 16 };
  };
  const k1 = await kb(a.page, 'phonePortrait', '#a-pass');
  c.ok('Phone portrait, keyboard up: the focused password field stays in view, no sideways scroll, 16 px+ text (no iOS zoom)', k1.visible && k1.focused && !k1.docScrollX && k1.okFont, k1);
  await a.page.fill('#a-user-in', 'x');
  await a.page.fill('#a-pass', PASS);
  await a.page.locator('#a-submit').tap();
  const e1 = await read(a.page, () => ({ msg: document.getElementById('a-msg').textContent, invalid: document.getElementById('a-user-in').getAttribute('aria-invalid') }));
  c.ok('Invalid username: a plain error and the field is marked invalid, nothing sent', e1.msg === STRINGS['acct.err.invalid_username'] && e1.invalid === 'true', e1);
  await a.page.fill('#a-user-in', USER);
  await a.page.fill('#a-pass', PASS);
  await a.page.fill('#a-name', NAME);
  // loading state: hold the register response for a moment
  let release;
  const held = new Promise((r) => { release = r; });
  await a.page.route('**/api/auth/register', async (route) => { await held; await route.continue(); });
  await a.page.locator('#a-submit').tap();
  await sleep(300);
  const busy = await read(a.page, () => ({ msg: document.getElementById('a-msg').textContent, disabled: document.getElementById('a-submit').disabled, ariaBusy: document.getElementById('a-form').getAttribute('aria-busy'), auth: window.__game.auth }));
  c.ok('Creating: a loading message, the form is busy and its buttons are disabled', busy.msg === STRINGS['acct.creating'] && busy.disabled && busy.ariaBusy === 'true' && busy.auth.busy, busy);
  release();
  await waitFor(a.page, () => window.__game.auth.state === 'signed-in', undefined, 15000);
  await a.page.unroute('**/api/auth/register');
  const prof = await read(a.page, () => ({ user: document.getElementById('a-user')?.textContent, name: document.getElementById('a-name')?.value, msg: document.getElementById('a-msg').textContent, injected: document.querySelectorAll('.account b b, .account #a-msg b').length }));
  c.ok('Signed in after creating: the profile shows the private username to its owner and the saved driver name as text', prof.user === USER && prof.name === NAME && prof.injected === 0 && prof.msg.includes(NAME), prof);
  await snapshotOf(a.page, 'account-profile-phonePortrait.png');
  const cookies = await a.context.cookies();
  const sc = cookies.find((x) => x.name === 'srsid');
  c.ok('Session cookie: HttpOnly, SameSite=Strict, not readable by page scripts', !!sc && sc.httpOnly && sc.sameSite === 'Strict' && !(await read(a.page, () => document.cookie)).includes('srsid'), sc && { httpOnly: sc.httpOnly, sameSite: sc.sameSite, secure: sc.secure });

  // a clean second browser (desktop): sign in, same profile; duplicate registration and wrong password are explained
  const b = await openPage(run, run.acctUrl, 'laptop', { name: 'desktop B' });
  await waitOnline(b.page);
  await waitFor(b.page, () => window.__game.auth.state === 'guest', undefined, 15000);
  await b.page.click('#o-account');
  await b.page.click('#a-tab-register');
  await b.page.fill('#a-user-in', USER.toUpperCase()); await b.page.fill('#a-pass', 'another password 1');
  await b.page.click('#a-submit');
  await waitFor(b.page, () => !window.__game.auth.busy && document.getElementById('a-msg').textContent.length > 0 && !document.getElementById('a-submit').disabled, undefined, 10000);
  const dup = await read(b.page, () => document.getElementById('a-msg').textContent);
  c.ok('Second browser: registering the same username (other case) is refused as taken', dup === STRINGS['acct.err.username_taken'], dup);
  await b.page.click('#a-tab-login');
  await b.page.fill('#a-user-in', USER); await b.page.fill('#a-pass', 'wrong password 1');
  await b.page.click('#a-submit');
  await waitFor(b.page, () => !window.__game.auth.busy && !document.getElementById('a-submit').disabled && document.getElementById('a-msg').textContent.length > 0, undefined, 10000);
  const wrong = await read(b.page, () => ({ msg: document.getElementById('a-msg').textContent, pass: document.getElementById('a-pass').value }));
  c.ok('Wrong password: one generic error (no hint which part was wrong), password field cleared', wrong.msg === STRINGS['acct.err.invalid_credentials'] && wrong.pass === '', wrong);
  await b.page.fill('#a-pass', PASS);
  await b.page.click('#a-submit');
  await waitFor(b.page, () => window.__game.auth.state === 'signed-in', undefined, 15000);
  const bName = await read(b.page, () => window.__game.auth.displayName);
  c.ok('Clean second browser restores the same driver profile after sign-in', bName === NAME, bName);
  await b.page.fill('#a-name', '   ');
  await b.page.click('#a-submit');
  const blank = await read(b.page, () => document.getElementById('a-msg').textContent);
  c.ok('Blank driver name is refused with a plain message', blank === STRINGS['acct.err.name.blank'], blank);
  const NAME2 = '<i>Zed</i> 2';
  await b.page.fill('#a-name', NAME2);
  await b.page.click('#a-submit');
  await waitFor(b.page, () => window.__game.auth.displayName === '<i>Zed</i> 2' && !window.__game.auth.busy, undefined, 10000);
  await a.page.reload();
  await waitFor(a.page, () => window.__game && window.__game.auth.state === 'signed-in', undefined, 120000);
  const aName = await read(a.page, () => ({ name: window.__game.auth.displayName, btn: document.querySelector('#o-account .nm')?.textContent, injected: document.querySelectorAll('#o-account i').length }));
  c.ok('Renamed in browser B: browser A restores its session on reload and shows the new name as text', aName.name === NAME2 && aName.btn === NAME2 && aName.injected === 0, aName);

  // signed-in A hosts, a guest joins: names as text in the lobby, HUD and results
  await a.page.click('#o-online');
  const nm = await read(a.page, () => ({ value: document.getElementById('n-name').value, ro: document.getElementById('n-name').readOnly }));
  c.ok('Online menu: a signed-in driver races under the saved profile name (read-only here)', nm.value === NAME2 && nm.ro, nm);
  await a.page.locator('#n-create').tap();
  await waitFor(a.page, () => window.__game.screen === 'lobby');
  const code = (await netOf(a.page)).room.code;
  const g = await openPage(run, run.acctUrl, 'phoneLandscape', { touch: true, name: 'guest phone' });
  await joinRoom(g, '<img src=x>', code);
  await waitFor(g.page, () => window.__game.screen === 'lobby');
  await waitFor(a.page, () => window.__game.net.room.participants.length === 2);
  const lob = await read(a.page, () => ({ names: [...document.querySelectorAll('.lobby td .nm')].map((e) => e.textContent), scripts: document.querySelectorAll('.lobby script, .lobby img, .lobby td i:not([style]), .lobby td b').length, guest: window.__game.net.room.participants.map((p) => p.guest) }));
  c.ok('Lobby: account and guest drivers share the room; HTML-like names are shown as text, never as markup', lob.names.includes(NAME2) && lob.names.includes('<img src=x>') && lob.scripts === 0 && lob.guest.join() === 'false,true', lob);
  const pub = JSON.stringify(await netOf(g.page));
  c.ok('The guest browser receives no username, session or account id for the signed-in driver', !pub.includes(USER) && !pub.includes('srsid'), { bytes: pub.length });
  if (g.fingers) await g.fingers.tap('#l-ready'); else await g.page.click('#l-ready');
  await waitFor(a.page, () => window.__game.net.room.participants.every((p) => p.host || p.ready));
  await a.page.locator('#l-start').tap();
  await waitFor(a.page, () => window.__game.screen === 'race', undefined, 30000);
  await waitFor(g.page, () => window.__game.screen === 'race', undefined, 30000);
  await sleep(1500);
  const hud = await read(g.page, () => ({ text: document.getElementById('h-stand').textContent, injected: document.querySelectorAll('#h-stand i:not([style]), #h-stand script').length }));
  c.ok('HUD standings (guest view): the account driver\'s HTML-like name is text', hud.text.includes(NAME2) && hud.injected === 0, hud);
  // the server retires both human cars (seeded authoritative state), so the race classifies and both see the results
  const room = run.accts.room(code);
  for (const p of room.publicRoom().participants) room.race.retire(p.id);
  await waitFor(g.page, () => window.__game.screen === 'netres', undefined, 60000);
  const res = await read(g.page, () => ({ text: document.querySelector('.netres tbody')?.textContent ?? '', injected: document.querySelectorAll('.netres tbody i:not([style]), .netres tbody script').length }));
  c.ok('Results (guest view): the account driver\'s name is text', res.text.includes(NAME2) && res.injected === 0, res);
  let stored = [];
  for (let i = 0; i < 50 && !stored.length; i++) { stored = (await run.accts.pool.query('SELECT envelope FROM race_results WHERE room_id = $1', [room.id])).rows; if (!stored.length) await sleep(100); }
  const parts = stored[0]?.envelope.participants.filter((p) => p.control === 'human') ?? [];
  const acctId = (await run.accts.pool.query('SELECT id::text FROM accounts WHERE username_key = $1', [USER])).rows[0]?.id;
  c.ok('Stored result: the signed-in seat carries the account id, the guest seat none', parts.length === 2 && parts.some((p) => p.accountId === acctId && p.name === NAME2) && parts.some((p) => p.accountId === null), parts.map((p) => ({ name: p.name, account: p.accountId ? 'set' : null })));
  await a.page.locator('#r-leave').tap();
  await waitFor(a.page, () => window.__game.screen === 'title' && window.__game.net === null);

  // sign out: account state gone, guest again, local saves kept
  await read(a.page, () => { localStorage.setItem('srgp.acct.pending-test', '1'); sessionStorage.setItem('srgp.seat', '{"room":"x","participant":"p","token":"t","code":"ABCDEF"}'); });
  await a.page.click('#o-account');
  await a.page.locator('#a-logout').tap();
  await waitFor(a.page, () => window.__game.auth.state === 'guest', undefined, 10000);
  const after = await read(a.page, (keys) => ({ seat: sessionStorage.getItem('srgp.seat'), pending: localStorage.getItem('srgp.acct.pending-test'), saves: keys.map((k) => localStorage.getItem(k) !== null), msg: document.getElementById('a-msg')?.textContent }), Object.keys(fixtures));
  c.ok('Sign-out: guest again, pending account data and the seat are cleared; local records, ghosts and championship kept', !after.seat && !after.pending && after.saves.every(Boolean) && after.msg === STRINGS['acct.signedOut'], after);
  // browser B's session is unaffected by A's sign-out; then B's session is revoked and B is told on restore
  await run.accts.pool.query('DELETE FROM sessions');
  await b.page.reload();
  await waitFor(b.page, () => window.__game && window.__game.auth.state === 'guest', undefined, 120000);
  await b.page.click('#o-account');
  const exp = await read(b.page, () => document.getElementById('a-msg').textContent);
  c.ok('Revoked session: the second browser restores as a guest and is told its sign-in expired', exp === STRINGS['acct.expired'], exp);

  // the finished pages are closed first (four software-rendered pages at once starve a new page's health probe)
  for (const s of [b, g]) { c.ok(`No page errors (${s.name})`, s.errors.length === 0, s.errors.slice(0, 5)); await s.context.close(); run.contexts.delete(s.context); }
  // layouts with errors and a keyboard, phone landscape
  const l = await openPage(run, run.acctUrl, 'phoneLandscape', { touch: true, name: 'phone landscape' });
  await waitOnline(l.page);
  await waitFor(l.page, () => window.__game.auth.state === 'guest', undefined, 15000);
  await l.page.click('#o-account');
  await l.page.fill('#a-user-in', USER); await l.page.fill('#a-pass', 'nope nope nope');
  await l.page.locator('#a-submit').tap();
  await waitFor(l.page, (want) => !window.__game.auth.busy && document.getElementById('a-msg').textContent === want, STRINGS['acct.err.invalid_credentials'], 10000);
  const k2 = await kb(l.page, 'phoneLandscape', '#a-pass');
  const lf = await layoutFacts(l.page);
  await snapshotOf(l.page, 'account-error-phoneLandscape.png');
  c.ok('Phone landscape with an error and the keyboard up: the field stays in view, the card fits, controls are 40 px+', k2.visible && !k2.docScrollX && lf.fitsWidth && lf.small.length === 0, { k2, small: lf.small });
  await a.page.click('#a-back');
  await a.page.click('#o-account');
  const pf = await layoutFacts(a.page);
  await snapshotOf(a.page, 'account-signin-phonePortrait.png');
  c.ok('Phone portrait sign-in form fits; every control is at least 40 px', pf.fitsWidth && !pf.docScrollX && pf.small.length === 0, pf.small);
  return [a, l];
}

/**
 * Career (#25): a signed-in connected solo race scored by the server, pending sync while storage is down then saved, the
 * profile's points/podiums/best/history, the same career on a second browser, a rename keeping history, and an account
 * switch showing nothing of the previous account. The finish is seeded on the server (the AI cars retire and the driver's
 * car is placed just short of the line on its final lap), so no 13-lap SwiftShader race is needed: diagnostics only.
 */
async function career(run, c) {
  if (!run.acctUrl) { c.unavailable('Career in the browser', 'SLOTRUSH_TEST_DATABASE_URL not set: no local database for the account server'); return []; }
  const USER = `kai_${Date.now().toString(36).slice(-6)}`, PASS = 'kai browser pw 1';
  const a = await openPage(run, run.acctUrl, 'laptop', { name: 'desktop A' });
  await waitOnline(a.page);
  await waitFor(a.page, () => window.__game.auth.state === 'guest', undefined, 15000);
  await a.page.click('#o-account');
  await a.page.click('#a-tab-register');
  await a.page.fill('#a-user-in', USER); await a.page.fill('#a-pass', PASS); await a.page.fill('#a-name', 'Kai');
  await a.page.click('#a-submit');
  await waitFor(a.page, () => window.__game.auth.state === 'signed-in', undefined, 15000);
  await waitFor(a.page, () => !document.querySelector('#a-career[aria-busy]'), undefined, 10000);
  const empty = await read(a.page, () => ({ points: document.querySelector('#a-career [data-k="points"] b')?.textContent, text: document.getElementById('a-career').textContent }));
  c.ok('New account: the profile shows a career of 0 points and no races or bests yet', empty.points === '0' && empty.text.includes(STRINGS['career.noRaces']), empty);
  await a.page.click('#a-back');
  await a.page.click('#o-online');
  const menu = await read(a.page, () => ({ champ: !!document.getElementById('n-champ'), note: document.querySelector('.online')?.textContent ?? '' }));
  c.ok('Online menu (signed in): connected championship round offered and the verified-points rule stated', menu.champ && menu.note.includes(str('career.onlineNote')), { champ: menu.champ });
  await a.page.click('#n-solo');
  await waitFor(a.page, () => window.__game.screen === 'lobby');
  const code = (await netOf(a.page)).room.code;
  await a.page.click('#l-start');
  await waitFor(a.page, () => window.__game.screen === 'race', undefined, 30000);
  const room = run.accts.room(code);
  await waitUntil(() => room.race && room.race.phase === 'racing', 30000);
  // seed the finish: AI cars retire, the driver's car is just short of the line on its final lap at speed, with a valid lap
  const me = (await netOf(a.page)).me;
  run.accts.storage.down = true;
  const r = room.race;
  for (const car of r.cars) if (car.id !== me) r.retire(car.id);
  const car = r.car(me);
  car.crossed = LAPS; car.lapsDone = LAPS - 1; car.sectors = 7; car.lapValid = true; car.lapStartT = r.raceTime - 8.4; car.revMark = null;
  car.u = r.T.FINISH_S + LAPS * r.T.L + 0.3; car.hiU = car.u; car.v = 12; car.mode = 'race'; car.change = null;
  // the race core's own lap counting for this position: the final-lap event and the finish, exactly as a crossing makes them
  r.laps(car);
  const fin = { status: car.status, lapsDone: car.lapsDone };
  c.ok('Seeded finish: the server classified the driver as finished on lap 13', fin.status === 'finished' && fin.lapsDone === LAPS, fin);
  await waitFor(a.page, () => window.__game.screen === 'netres', undefined, 60000);
  await waitFor(a.page, () => document.querySelector('#r-awards .sync')?.dataset.sync === 'pending', undefined, 15000);
  const pend = await read(a.page, () => ({ sync: document.querySelector('#r-awards .sync').textContent, pts: [...document.querySelectorAll('#r-awards tr[data-pts]')].map((x) => x.dataset.pts), place: document.querySelector('.netres .place')?.textContent }));
  c.ok('Storage down at the finish: the result says P1, +10 career points and "pending sync"', pend.sync === STRINGS['career.sync.pending'] && pend.pts.join() === '10', pend);
  await snapshotOf(a.page, 'career-pending-laptop.png');
  const before = (await run.accts.pool.query('SELECT count(*)::int AS n FROM career_awards')).rows[0].n;
  run.accts.storage.down = false;
  await run.accts.durable.drain();
  await waitFor(a.page, () => document.querySelector('#r-awards .sync')?.dataset.sync === 'saved', undefined, 15000);
  const saved = await read(a.page, () => document.querySelector('#r-awards .sync').textContent);
  const after = (await run.accts.pool.query('SELECT count(*)::int AS n FROM career_awards')).rows[0].n;
  c.ok('Storage back: the same screen turns to saved, and the ledger gained exactly one row', saved === STRINGS['career.sync.saved'] && after === before + 1, { saved, before, after });
  await run.accts.durable.drain();   // a second drain changes nothing
  c.ok('A repeated drain does not add another award', (await run.accts.pool.query('SELECT count(*)::int AS n FROM career_awards')).rows[0].n === after, null);
  await a.page.click('#r-leave');
  await waitFor(a.page, () => window.__game.screen === 'title' && window.__game.net === null);
  await a.page.click('#o-account');
  await waitFor(a.page, () => !document.querySelector('#a-career[aria-busy]'), undefined, 10000);
  const prof = await read(a.page, () => { const k = (n) => document.querySelector(`#a-career [data-k="${n}"] b`)?.textContent; return { points: k('points'), wins: k('wins'), races: k('races'), bests: [...document.querySelectorAll('#a-career tr[data-mode]')].map((x) => x.textContent), recent: document.querySelectorAll('#a-career tr[data-race]').length }; });
  c.ok('Profile after the race: 10 points, 1 win, 1 race, a verified solo best with lap number, one recent result', prof.points === '10' && prof.wins === '1' && prof.races === '1' && prof.bests.length === 1 && /0:0?8\.\d{3}/.test(prof.bests[0]) && prof.recent === 1, prof);
  await snapshotOf(a.page, 'career-profile-laptop.png');

  // second browser (phone): same career after sign-in; renaming there keeps history
  const b = await openPage(run, run.acctUrl, 'phonePortrait', { touch: true, name: 'phone B' });
  await waitOnline(b.page);
  await waitFor(b.page, () => window.__game.auth.state === 'guest', undefined, 15000);
  await b.page.click('#o-account');
  await b.page.fill('#a-user-in', USER); await b.page.fill('#a-pass', PASS);
  await b.page.locator('#a-submit').tap();
  await waitFor(b.page, () => window.__game.auth.state === 'signed-in', undefined, 15000);
  await waitFor(b.page, () => document.querySelector('#a-career [data-k="points"]') !== null, undefined, 10000);
  const html = (page) => read(page, () => [...document.querySelectorAll('#a-career .tile b, #a-career tr')].map((x) => x.textContent).join('|'));
  const ha = await html(a.page), hb = await html(b.page);
  c.ok('Second browser (phone): the same points, podiums, best and history', ha === hb && ha.length > 0, { same: ha === hb });
  const lf = await layoutFacts(b.page);
  await snapshotOf(b.page, 'career-profile-phonePortrait.png');
  c.ok('Phone portrait profile with career fits the width without sideways scroll', lf.fitsWidth && !lf.docScrollX, lf.card);
  await b.page.fill('#a-name', 'Kai Renamed');
  await b.page.locator('#a-submit').tap();
  await waitFor(b.page, () => window.__game.auth.displayName === 'Kai Renamed' && !window.__game.auth.busy, undefined, 10000);
  await waitFor(b.page, () => document.querySelector('#a-career [data-k="points"]') !== null, undefined, 10000);
  const hb2 = await html(b.page);
  c.ok('Rename keeps the career and history unchanged', hb2.replace('Kai Renamed', 'Kai') === hb.replace('Kai Renamed', 'Kai') && (await read(b.page, () => document.querySelector('#a-career h3')?.textContent)).includes('Kai Renamed'), null);
  // account switch on the phone: another account sees none of this career
  await b.page.locator('#a-logout').tap();
  await waitFor(b.page, () => window.__game.auth.state === 'guest', undefined, 10000);
  await b.page.click('#a-tab-register');
  await b.page.fill('#a-user-in', `${USER}x`); await b.page.fill('#a-pass', PASS);
  await b.page.locator('#a-submit').tap();
  await waitFor(b.page, () => window.__game.auth.state === 'signed-in', undefined, 15000);
  await waitFor(b.page, () => document.querySelector('#a-career [data-k="points"]') !== null, undefined, 10000);
  const other = await read(b.page, () => ({ points: document.querySelector('#a-career [data-k="points"] b').textContent, rows: document.querySelectorAll('#a-career tr[data-race], #a-career tr[data-mode]').length }));
  c.ok('Switching to another account shows its own empty career: nothing leaks or transfers', other.points === '0' && other.rows === 0, other);
  return [a, b];
}

/**
 * Each page's `state` frames since `resetFrames`: count, average size in UTF-8 bytes as received, and the rate over the time
 * from the first to the last (#67). Counted in the page's own WebSocket wrapper (openPage), before the game decodes them.
 */
const resetFrames = (page) => read(page, () => { const q = window.__lat; q.stateN = 0; q.stateBytes = 0; q.stateT0 = 0; q.stateT1 = 0; });
const frameStats = (page) => read(page, () => {
  const q = window.__lat, s = (q.stateT1 - q.stateT0) / 1000;
  return { n: q.stateN, avgBytes: Math.round(q.stateBytes / Math.max(1, q.stateN)), perS: s > 0 ? +((q.stateN - 1) / s).toFixed(1) : null };
});

/**
 * Two browsers race one multiplayer room with AI fill (four cars) to the finish: matching results, and what each received
 * (#67: average `state` frame size and rate). Runs on the time-scaled local server, or alone against a deployed site
 * (--url): one room, two sockets, so it stays inside the production per-address limits.
 */
async function race2(run, c) {
  const url = run.remoteUrl ?? run.fastUrl;
  const a = await openPage(run, url, 'small', { name: 'keys', fpsCap: CAP });
  const b = await openPage(run, url, 'small', { name: 'keys2', fpsCap: CAP });
  const code = await createRoom(a, 'Check A', { ai: true });
  await joinRoom(b, 'Check B', code);
  await waitFor(b.page, () => window.__game.screen === 'lobby');
  await b.page.click('#l-ready');
  await waitFor(a.page, () => window.__game.net.room.participants.length === 2 && window.__game.net.room.participants.every((p) => p.ready || p.host));
  await a.page.click('#l-start');
  for (const s of [a, b]) await waitFor(s.page, () => window.__game.screen === 'race' && window.__game.net.raceId, undefined, 30000);
  for (const s of [a, b]) await resetFrames(s.page);
  const cars = await read(a.page, () => window.__game.race.cars.length);
  const fin = await driveAll([a, b], done, 10 * 60000);
  for (const s of [a, b]) await waitFor(s.page, () => window.__game.screen === 'netres', undefined, 180000);
  const frames = await Promise.all([a, b].map((s) => frameStats(s.page)));
  const res = await Promise.all([a, b].map((s) => read(s.page, () => window.__game.net.result)));
  c.ok('2-player race (AI fill, 4 cars): both browsers drove to their finish', cars === 4 && fin.every((x) => !x.error), { cars, fin });
  c.ok('2-player race: both browsers show the same final server standings (same result digest)', res[0].outcome === 'completed' && res[0].digest === res[1].digest && res[0].classification.length === 4, res[0].classification.map((x) => `${x.pos ?? '-'}:${x.status}`));
  // 20 a second of race time: the local server runs at time x2, so 40 a wall second there
  const hz = 20 * (run.remoteUrl ? 1 : run.fast.cfg.timeScale);
  c.ok(`2-player race: each browser received the v2 stream at about ${hz} states/s averaging under 1.5 KB (#67)`, frames.every((f) => f.n > 200 && f.avgBytes < 1500 && f.perS > hz * 0.75 && f.perS < hz * 1.25), { hz, frames });
  run.evidence.race2 = { classification: res[0].classification.map((x) => `${x.pos ?? '-'}:${x.status}`), digest: res[0].digest, stateFrames: frames };
  for (const s of [a, b]) { const l = s.page.locator('#r-leave'); if (await l.count()) await l.click(); }
  return [a, b];
}

/**
 * Race-length presets online (#132), two browsers against the time-scaled local server: the online menu's selector (the
 * server lists presets), a Sprint room whose host's lobby has the selector and whose guest's shows the label, a page older
 * than presets refused from it, the host switching to Endurance (seen by the guest, Ready cleared) and back, then a Sprint
 * race flagged on lap 5 for both with the results naming it, and a rematch keeping the length.
 */
async function lengths(run, c) {
  const url = run.fastUrl;
  const tag = (id, n) => STRINGS['len.tag'].replace('{name}', STRINGS[`len.${id}`]).replace('{n}', n);
  const host = await openPage(run, url, 'small', { name: 'host', fpsCap: CAP });
  const phone = await openPage(run, url, 'phoneLo', { touch: true, name: 'phone', fpsCap: CAP });
  await goOnline(host, 'Len Host');
  const menu = await read(host.page, () => ({ lengths: window.__game.online.lengths, opts: [...document.querySelectorAll('[data-nrlen]')].map((b) => `${b.dataset.nrlen}:${b.getAttribute('aria-checked')}`), old: !!document.querySelector('.len-old') }));
  c.ok('Online menu: the server lists the presets, so the Race length selector is offered (Standard by default)', menu.lengths.join() === 'sprint,standard,endurance' && menu.opts.join() === 'sprint:false,standard:true,endurance:false' && !menu.old, menu);
  await host.page.click('[data-nrlen="sprint"]');
  await host.page.click('#n-create');
  await waitFor(host.page, () => window.__game.screen === 'lobby');
  const lob = await read(host.page, () => ({ code: window.__game.net.room.code, length: window.__game.net.room.settings.length, on: [...document.querySelectorAll('[data-nlen]')].filter((b) => b.getAttribute('aria-checked') === 'true').map((b) => b.dataset.nlen).join() }));
  c.ok('Create: the room races Sprint, and the host\'s lobby shows the length selector on Sprint', lob.length === 'sprint' && lob.on === 'sprint', lob);
  // a page from before presets sends no `lengths`: the server refuses it from a Sprint room rather than seat a HUD counting to 13
  const oldJoin = await read(host.page, ([wsUrl, v, code]) => new Promise((resolve) => {
    const ws = new WebSocket(wsUrl);
    const out = { msgs: [] };
    const done = () => { try { ws.close(); } catch { /* closed */ } resolve(out); };
    setTimeout(done, 10000);
    ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', v, proto: 'slotrush' }));
    ws.onmessage = (e) => { const m = JSON.parse(e.data); out.msgs.push(m.t); if (m.t === 'welcome') { out.welcome = m.lengths; ws.send(JSON.stringify({ t: 'join', code, name: 'Old page' })); } if (m.t === 'nack' || m.t === 'joined') { out.reply = m; done(); } };
  }), [await read(host.page, () => window.__game.online.wsUrl), PROTOCOL, lob.code]);
  c.ok('A page older than presets (no `lengths` on join) is refused from the Sprint room with a reason', oldJoin.reply?.t === 'nack' && oldJoin.reply.code === 'bad_settings' && /reload/.test(oldJoin.reply.detail ?? '') && oldJoin.welcome?.join() === 'sprint,standard,endurance', oldJoin);
  await joinRoom(phone, 'Len Phone', lob.code);
  await waitFor(phone.page, () => window.__game.screen === 'lobby');
  const guest = await read(phone.page, () => ({ text: document.getElementById('l-len')?.textContent ?? null, radios: document.querySelectorAll('[data-nlen]').length }));
  c.ok('Guest (touch) lobby: "Sprint · 5 laps" shown before Ready, no selector', guest.text === tag('sprint', 5) && guest.radios === 0, guest);
  await phone.page.locator('#l-ready').tap();
  await waitFor(host.page, () => window.__game.net.room.participants.filter((p) => p.ready).length === 1);
  await host.page.click('[data-nlen="endurance"]');
  await waitFor(phone.page, () => window.__game.net.room.settings.length === 'endurance');
  const sw = await read(phone.page, () => ({ text: document.getElementById('l-len')?.textContent ?? null, ready: window.__game.net.room.participants.find((p) => p.id === window.__game.net.me).ready, btn: document.getElementById('l-ready')?.textContent ?? null }));
  c.ok('Host switches to Endurance: the guest sees "Endurance · 26 laps" at once and its Ready is cleared', sw.text === tag('endurance', 26) && sw.ready === false && sw.btn === STRINGS['net.readyBtn'], sw);
  await host.page.click('[data-nlen="sprint"]');
  await waitFor(phone.page, () => window.__game.net.room.settings.length === 'sprint');
  await phone.page.locator('#l-ready').tap();
  await waitFor(host.page, () => window.__game.net.room.participants.filter((p) => p.ready).length === 1);
  await host.page.click('#l-start');
  for (const s of [host, phone]) await waitFor(s.page, () => window.__game.screen === 'race' && window.__game.net.raceId, undefined, 30000);
  const hud = await Promise.all([host, phone].map((s) => read(s.page, () => ({ lap: document.getElementById('h-lap').textContent, laps: window.__game.race.targetLaps }))));
  c.ok('Both browsers race to 5: the mirror\'s target and the HUD (1/5) follow the server', hud.every((h) => h.lap === '1/5' && h.laps === 5), hud);
  // the lobby taps above were the touch part; the race itself is driven by keyboard on both (the pad under four drawn frames a
  // second is what lobby and service exercise), so only the length rules decide this race
  phone.keys = new Keys(phone.page);
  const fin = await driveAll([host, phone], done, 6 * 60000, { laps: 5 });
  for (const s of [host, phone]) await waitFor(s.page, () => window.__game.screen === 'netres', undefined, 180000);
  const res = await Promise.all([host, phone].map((s) => read(s.page, () => ({ r: window.__game.net.result, head: document.querySelector('.netres .lbl2')?.textContent ?? '' }))));
  const cls = res[0].r.classification;
  // the scripted SwiftShader drivers (4 drawn frames a second) are slow, so the second may run out of finish window: the flag
  // itself is what is checked here (finishers on lap 5, nobody past it); full fields at every length are the server tests'
  c.ok('Sprint race: the flag falls on lap 5 (every finisher classified at 5 laps, nobody past it), identical results on both naming the length', fin.every((x) => !x.error) && res[0].r.settings.length === 'sprint' && res[0].r.digest === res[1].r.digest && cls.length === 2 && cls.some((x) => x.status === 'finished') && cls.every((x) => x.laps <= 5 && (x.status !== 'finished' || x.laps === 5)) && res.every((x) => x.head.includes(tag('sprint', 5))), { fin, cls: cls.map((x) => `${x.pos ?? '-'}:${x.status}:${x.laps}`), heads: res.map((x) => x.head) });
  await host.page.click('#r-rematch');
  for (const s of [host, phone]) await waitFor(s.page, () => window.__game.screen === 'lobby');
  const again = await Promise.all([host, phone].map((s) => read(s.page, () => window.__game.net.room.settings.length)));
  c.ok('Rematch: back in the same room, still Sprint', again.every((x) => x === 'sprint'), again);
  for (const s of [host, phone]) { const l = s.page.locator('#l-leave'); if (await l.count()) await l.click(); }
  return [host, phone];
}

/**
 * Car setups (#133) with two browsers on the local time-scaled server: the online menu's selector, each driver's own choice
 * reaching the room, everyone seeing every setup, a change clearing only that driver's Ready, an older page refused once a
 * setup is chosen, a Sprint race with each car on its setup in both mirrors and the result envelope, and rematch keeping them.
 */
async function setups(run, c) {
  const url = run.fastUrl;
  const name = (id) => STRINGS[`setup.${id}`];
  const host = await openPage(run, url, 'small', { name: 'host', fpsCap: CAP });
  const phone = await openPage(run, url, 'phoneLo', { touch: true, name: 'phone', fpsCap: CAP });
  await goOnline(host, 'Setup Host');
  const menu = await read(host.page, () => ({ setups: window.__game.online.setups, opts: [...document.querySelectorAll('[data-nrsetup]')].map((b) => `${b.dataset.nrsetup}:${b.getAttribute('aria-checked')}`), old: !!document.querySelector('.setup-old'), desc: document.getElementById('o-nrsetup-desc')?.textContent ?? '' }));
  c.ok('Online menu: the server lists the setups, so the Car setup selector is offered (Balanced by default), strength and cost in words', menu.setups.join() === 'balanced,speed,grip' && menu.opts.join() === 'balanced:true,speed:false,grip:false' && !menu.old && menu.desc === STRINGS['setup.balanced.desc'], menu);
  await host.page.click('[data-nrsetup="speed"]');
  await host.page.click('[data-nrlen="sprint"]');
  await host.page.click('#n-create');
  await waitFor(host.page, () => window.__game.screen === 'lobby');
  const lob = await read(host.page, () => ({ code: window.__game.net.room.code, mine: window.__game.net.room.participants[0].setup, on: document.querySelector('[data-nsetup][aria-checked="true"]')?.dataset.nsetup }));
  c.ok('Create: the host\'s seat is Speed, and the lobby\'s own selector shows it', lob.mine === 'speed' && lob.on === 'speed', lob);
  // a page from before setups sends no `setups`: the server refuses it from a room with a Speed car
  const oldJoin = await read(host.page, ([wsUrl, v, code]) => new Promise((resolve) => {
    const ws = new WebSocket(wsUrl);
    const out = {};
    const done = () => { try { ws.close(); } catch { /* closed */ } resolve(out); };
    setTimeout(done, 10000);
    ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', v, proto: 'slotrush' }));
    ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.t === 'welcome') { out.welcome = m.setups; ws.send(JSON.stringify({ t: 'join', code, name: 'Old page', lengths: 1 })); } if (m.t === 'nack' || m.t === 'joined') { out.reply = m; done(); } };
  }), [await read(host.page, () => window.__game.online.wsUrl), PROTOCOL, lob.code]);
  c.ok('A page older than setups (no `setups` on join) is refused from the room with a Speed car, told to reload', oldJoin.reply?.t === 'nack' && oldJoin.reply.code === 'bad_settings' && /reload/.test(oldJoin.reply.detail ?? '') && oldJoin.welcome?.join() === 'balanced,speed,grip', oldJoin);
  // the phone picks Grip in its own online menu (a tap), then joins
  await goOnline(phone, 'Setup Phone');
  await phone.page.locator('[data-nrsetup="grip"]').tap();
  await phone.page.fill('#n-code', lob.code);
  await phone.page.click('#n-join');
  await waitFor(phone.page, () => window.__game.screen === 'lobby');
  await waitFor(host.page, () => window.__game.net.room.participants.length === 2);
  const rows = (s) => read(s.page, () => [...document.querySelectorAll('.lobby tbody tr[data-pid]')].map((r) => `${r.querySelector('.nm').textContent}:${r.dataset.setup}`).join());
  const seen = await Promise.all([host, phone].map(rows));
  c.ok('Both lobbies show both drivers\' setups before the start (host Speed, phone Grip)', seen.every((x) => x === 'Setup Host:speed,Setup Phone:grip'), seen);
  await phone.page.locator('#l-ready').tap();
  await waitFor(host.page, () => window.__game.net.room.participants.filter((p) => p.ready).length === 1);
  await phone.page.locator('[data-nsetup="balanced"]').tap();
  await waitFor(host.page, () => window.__game.net.room.participants[1].setup === 'balanced');
  const sw = await Promise.all([host, phone].map((s) => read(s.page, () => window.__game.net.room.participants.map((p) => `${p.setup}:${p.ready}`).join())));
  c.ok('The phone changes to Balanced: both pages see it at once, and only the phone\'s Ready is cleared', sw.every((x) => x === 'speed:false,balanced:false'), sw);
  await phone.page.locator('[data-nsetup="grip"]').tap();
  await waitFor(host.page, () => window.__game.net.room.participants[1].setup === 'grip');
  await phone.page.locator('#l-ready').tap();
  await waitFor(host.page, () => window.__game.net.room.participants.filter((p) => p.ready).length === 1);
  await host.page.click('#l-start');
  for (const s of [host, phone]) await waitFor(s.page, () => window.__game.screen === 'race' && window.__game.net.raceId, undefined, 30000);
  const mir = await Promise.all([host, phone].map((s) => read(s.page, () => window.__game.race.cars.map((x) => x.setup.id).join())));
  c.ok('Race: both mirrors hold the server\'s setups (Speed, Grip)', mir.every((x) => x === 'speed,grip'), mir);
  await snapshotOf(phone.page, 'setups-race-phone.png');
  phone.keys = new Keys(phone.page);
  const fin = await driveAll([host, phone], done, 6 * 60000, { laps: 5 });
  for (const s of [host, phone]) await waitFor(s.page, () => window.__game.screen === 'netres', undefined, 180000);
  const res = await Promise.all([host, phone].map((s) => read(s.page, () => ({ r: window.__game.net.result, chips: [...document.querySelectorAll('.netres tbody tr')].map((r) => r.querySelector('.setup-chip')?.dataset.setup) }))));
  const parts = res[0].r.participants.map((p) => `${p.setup}@${p.tuning}`).join();
  c.ok('Result: identical on both, the envelope names each car\'s setup and tuning, and both results cards label each row', fin.every((x) => !x.error) && res[0].r.digest === res[1].r.digest && parts === 'speed@1,grip@1' && res.every((x) => x.chips.join() === res[0].r.classification.map((k) => res[0].r.participants.find((p) => p.id === k.id).setup).join()), { fin, parts, chips: res.map((x) => x.chips) });
  await host.page.click('#r-rematch');
  for (const s of [host, phone]) await waitFor(s.page, () => window.__game.screen === 'lobby');
  const again = await Promise.all([host, phone].map((s) => read(s.page, () => window.__game.net.room.participants.map((p) => p.setup).join())));
  c.ok('Rematch: back in the same room, every seat keeps its setup', again.every((x) => x === 'speed,grip'), again);
  for (const s of [host, phone]) { const l = s.page.locator('#l-leave'); if (await l.count()) await l.click(); }
  return [host, phone];
}

/**
 * Post-race debrief (#134) with two browsers on the local time-scaled server: a Sprint race, then each page's results card
 * shows its own driver's debrief from the server's envelope (never from the events the page received): the card's figures
 * are the envelope's, the phone's is folded under its takeaway and expands on a tap, and Rematch / Leave stay reachable.
 */
async function debrief(run, c) {
  const url = run.fastUrl;
  const host = await openPage(run, url, 'small', { name: 'host', fpsCap: CAP });
  const phone = await openPage(run, url, 'phoneLo', { touch: true, name: 'phone', fpsCap: CAP });
  await goOnline(host, 'Deb Host');
  await host.page.click('[data-nrlen="sprint"]');
  await host.page.click('#n-create');
  await waitFor(host.page, () => window.__game.screen === 'lobby');
  const code = await read(host.page, () => window.__game.net.room.code);
  await joinRoom(phone, 'Deb Phone', code);
  await waitFor(phone.page, () => window.__game.screen === 'lobby');
  await phone.page.locator('#l-ready').tap();
  await waitFor(host.page, () => window.__game.net.room.participants.filter((p) => p.ready).length === 1);
  await host.page.click('#l-start');
  for (const s of [host, phone]) await waitFor(s.page, () => window.__game.screen === 'race' && window.__game.net.raceId, undefined, 30000);
  phone.keys = new Keys(phone.page);
  // each page reads its own card the moment its driver is done: a driver done before the race is sees the pending card, which
  // says the debrief comes with the final classification
  const both = await Promise.all([host, phone].map(async (s) => {
    const st = await driveUntil(s, done, { budgetMs: 6 * 60000, opts: { pace: PACE, laps: 5 } }).catch((e) => ({ error: String(e.message ?? e) }));
    // #135: a driver done before the race is spectates; Standings (T) opens the pending card, whose note is read
    if (await read(s.page, () => window.__game.spec?.active && window.__game.screen === 'race').catch(() => false)) { await s.page.keyboard.press('KeyT').catch(() => null); await sleep(300); }
    const v = await read(s.page, () => ({ scr: window.__game.screen, t: document.querySelector('.netwait .deb-pending')?.textContent ?? null }));
    return { st, scr: v.scr, t: v.t };
  }));
  const fin = both.map((x) => x.st);
  const pend = both.map((x) => (x.scr === 'netwait' ? x.t ?? '' : null));
  run.evidence.debriefScreens = both.map((x) => x.scr);
  for (const s of [host, phone]) await waitFor(s.page, () => window.__game.screen === 'netres', undefined, 180000);
  await sleep(800);
  const view = (s) => read(s.page, () => {
    const el = document.querySelector('.netres .debrief');
    const me = window.__game.net.me, env = window.__game.net.result;
    const rows = Object.fromEntries([...(el?.querySelectorAll('.deb-row') ?? [])].map((r) => [r.dataset.k, r.querySelector('dd').textContent.replace(/\s+/g, ' ').trim()]));
    const btns = [...document.querySelectorAll('.netres > .row button')].map((b) => { b.scrollIntoView({ block: 'nearest' }); const r = b.getBoundingClientRect(); const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return { id: b.id, ok: r.y >= 0 && r.bottom <= innerHeight + 0.5 && !!top && (top === b || b.contains(top)) }; });
    const compact = matchMedia('(max-width: 700px), (max-height: 500px)').matches;
    return { me, compact, d: env.debrief?.drivers.find((x) => x.driver === me) ?? null, v: env.debrief?.v, n: env.debrief?.drivers.length, digest: env.digest, kind: el?.dataset.debrief ?? null, open: el?.hasAttribute('open') ?? null, tk: el?.querySelector('.deb-tk')?.dataset.tk ?? null, rows, btns, cls: env.classification.find((x) => x.id === me) };
  });
  const [vh, vp] = await Promise.all([host, phone].map(view));
  c.ok('Result: identical envelopes carry one debrief per human (model 1), each page showing its own driver\'s', fin.every((x) => !x.error) && vh.digest === vp.digest && vh.v === 1 && vh.n === 2 && vh.d && vp.d && vh.d.driver !== vp.d.driver && vh.kind === 'ok' && vp.kind === 'ok', { fin, vh: { me: vh.me, kind: vh.kind }, vp: { me: vp.me, kind: vp.kind } });
  const matches = (v) => !!v.d && v.d.laps === v.cls.laps && v.rows.inc?.startsWith(STRINGS['deb.incDeslots'].replace('{n}', v.d.deslots)) && (v.d.best === null ? v.rows.pace?.startsWith('—') : v.rows.pace?.includes(v.d.best.toFixed(3))) && (v.d.sd === null ? v.rows.cons?.startsWith('—') : v.rows.cons?.includes(v.d.sd.toFixed(3)));
  c.ok('Each card\'s figures are the server\'s (laps as classified, pace, consistency, de-slots); the takeaway is shown', matches(vh) && matches(vp) && !!vh.tk && !!vp.tk, { host: { d: vh.d, rows: vh.rows, tk: vh.tk }, phone: { d: vp.d, rows: vp.rows, tk: vp.tk } });
  c.ok('Each card expanded on a wide window and folded under its takeaway on a compact one (phone); Rematch (host) and Leave visible and on top', vh.open === !vh.compact && vp.compact && vp.open === false && vh.btns.some((b) => b.id === 'r-rematch') && vh.btns.every((b) => b.ok) && vp.btns.every((b) => b.ok), { host: vh.btns, phone: vp.btns, open: [vh.open, vp.open], compact: [vh.compact, vp.compact] });
  await snapshotOf(phone.page, 'debrief-netres-phone-folded.png');
  await phone.page.locator('.netres .debrief summary').tap();
  await sleep(800);
  const vp2 = await view(phone);
  c.ok('Phone: a tap expands the breakdown; Leave stays visible and on top', vp2.open === true && Object.keys(vp2.rows).length >= 6 && vp2.btns.every((b) => b.ok), { open: vp2.open, rows: Object.keys(vp2.rows), btns: vp2.btns });
  if (pend.some((x) => x !== null)) c.ok('A driver finished first saw the pending card say its debrief comes with the final classification', pend.filter((x) => x !== null).every((x) => x === STRINGS['deb.pending']), pend);
  else c.unavailable('Pending card note', `no page was on the pending card when its driver was done (screens ${run.evidence.debriefScreens.join(' | ')})`);
  await snapshotOf(phone.page, 'debrief-netres-phone-open.png');
  await host.page.click('#r-rematch');
  for (const s of [host, phone]) await waitFor(s.page, () => window.__game.screen === 'lobby');
  c.ok('Rematch: back in the lobby', true);
  for (const s of [host, phone]) { const l = s.page.locator('#l-leave'); if (await l.count()) await l.click(); }
  return [host, phone];
}

/**
 * Post-finish spectating online (#135, docs/spectating.md), two browsers on the time-scaled local server (x2): a Sprint room
 * with AI fill. The keyboard driver is put on the line ending lap 5 with Throttle held across it: it spectates (nothing held on
 * the server), follows the leader, switches to the touch driver still racing, who keeps racing at normal speed; it opens and
 * closes the standings, and reconnects while watching. Then the touch driver finishes too, both humans ahead of the AI: the AI
 * field races on at normal speed (not the accelerated run-on) while they are connected. The touch driver leaves after its
 * flag (its finish stays a finish), and the result arrives while the keyboard driver has the race menu open.
 */
async function spectate(run, c) {
  const url = run.fastUrl;
  const a = await openPage(run, url, 'small', { name: 'keys', fpsCap: CAP });
  const b = await openPage(run, url, 'phoneLo', { touch: true, name: 'touch', fpsCap: CAP });
  await goOnline(a, 'Spec Keys');
  await a.page.check('#n-ai');
  await a.page.click('[data-nrlen="sprint"]');
  await a.page.click('#n-create');
  await waitFor(a.page, () => window.__game.screen === 'lobby');
  const code = await read(a.page, () => window.__game.net.room.code);
  await joinRoom(b, 'Spec Touch', code);
  await waitFor(b.page, () => window.__game.screen === 'lobby');
  await b.page.locator('#l-ready').tap();
  await waitFor(a.page, () => window.__game.net.room.participants.filter((p) => p.ready).length === 1);
  await a.page.click('#l-start');
  for (const s of [a, b]) await waitFor(s.page, () => window.__game.screen === 'race' && window.__game.race.phase === 'racing', undefined, 30000);
  const room = run.fast.room(code);
  const race = room.race;
  const [ida, idb] = await Promise.all([a, b].map((s) => read(s.page, () => window.__game.localId)));
  const A = race.car(ida), B = race.car(idb), T = race.T;
  const laps = race.targetLaps;
  // seeded for the check's length (the steps below take minutes of race time on SwiftShader pages): a long finish window, so the
  // window does not classify the field before the checks are done; the AI field is brought to the flag by hand at the end
  race.finishWindow = 900;
  // Sprint laps take this AI field about 15 s of race time: the AI cars are put back a couple of laps now and then, so they
  // are still racing when both humans have flagged (every checked phase needs cars left to watch)
  const holdBack = () => { for (const x of race.cars) if (!x.human && x.status === 'running' && x.lapsDone >= 2) { x.u -= 2 * T.L; x.hiU = x.u; x.crossed -= 2; x.lapsDone -= 2; } };
  const toLine = (car) => { car.u = T.FINISH_S + laps * T.L - 3; car.hiU = car.u; car.crossed = laps; car.lapsDone = laps - 1; car.sectors = 7; car.v = 16; car.mode = 'race'; car.lapValid = true; };
  // a little racing first, both drivers on their own controls
  await driveAll([a, b], (st) => st.raceTime > 8 || st.finished, 60000, { laps });
  // the keyboard driver to its flag with Throttle held across the line
  await a.keys.set('KeyW', true);
  toLine(A);
  await waitFor(a.page, () => window.__game.spec?.active, undefined, 20000);
  await sleep(600);
  let va = await read(a.page, () => { const g = window.__game, r = g.race; return { screen: g.screen, spec: g.spec, me: g.net.me, localId: g.localId, held: g.net.held, lead: r.order().find((x) => x.status === 'running')?.id, running: r.order().filter((x) => x.status === 'running').map((x) => x.id), panel: !document.getElementById('h-spec').hidden, leave: !document.getElementById('s-leave').hidden, skip: !document.getElementById('s-skip').hidden, card: document.querySelector('.overlay.show .card')?.className ?? null }; });
  const heldA = room.participant(ida).held;
  c.ok('Online: the first finisher spectates with no card over the race; it follows a running car (the leader when it came up; kept stable since); Leave offered, no Skip',
    va.screen === 'race' && va.spec.active && va.panel && va.card === null && !!va.lead && va.running.includes(va.spec.target) && va.spec.target !== ida && va.leave && !va.skip && va.me === ida && va.localId === ida && A.status === 'finished', va);
  c.ok('Online: Throttle still held across the flag sends nothing: the server holds neutral pedals for that seat', !heldA.up && !heldA.down && !va.held.up, { server: heldA, page: va.held });
  // switch to the touch driver (still racing) with Next
  for (let k = 0; k < 4; k++) {
    if ((await read(a.page, () => window.__game.spec.target)) === idb) break;
    await a.keys.tap('ArrowRight'); await sleep(150);
  }
  va = await read(a.page, () => ({ spec: window.__game.spec, who: document.getElementById('h-spec-who').textContent, lap: document.getElementById('h-spec-lap').textContent, me: window.__game.net.me }));
  c.ok('Online: Next reaches the other human, labelled with their name and lap of the actual 5; the viewer is still its own seat', va.spec.target === idb && va.who.includes('Spec Touch') && /\/5$/.test(va.lap) && va.me === ida, va);
  // the touch driver keeps racing at normal speed while being watched
  holdBack();
  const t0 = { race: race.raceTime, wall: Date.now(), u: B.u };
  await driveUntil(b, (st) => st.raceTime > t0.race + 10 || st.finished, { budgetMs: 60000, opts: { pace: PACE, laps } });
  const rate = (race.raceTime - t0.race) / ((Date.now() - t0.wall) / 1000);
  const heldB = room.participant(idb).held;
  c.ok('Online: the second driver keeps racing at normal speed (race time x2 on this time-scaled server) while watched, on its own controls', room.pace === 'live' && rate > 1.6 && rate < 2.4 && B.status === 'running', { pace: room.pace, rate: +rate.toFixed(2), du: B.u - t0.u, heldB });
  // the watcher's stream stays at the configured rate
  await resetFrames(a.page);
  await sleep(3000);
  const fa = await frameStats(a.page);
  const hz = 20 * run.fast.cfg.timeScale;
  c.ok(`Online: the spectator's stream is the ordinary ~${hz} states/s`, fa.perS > hz * 0.75 && fa.perS < hz * 1.25, fa);
  // standings and back
  await a.keys.tap('KeyT');
  await waitFor(a.page, () => window.__game.screen === 'netwait');
  const card = await read(a.page, () => ({ picks: [...document.querySelectorAll('#w-rows [data-watch]')].map((x) => x.dataset.watch), btns: [...document.querySelectorAll('.netwait > .row button')].map((x) => x.id) }));
  await a.keys.tap('Escape');
  await waitFor(a.page, () => window.__game.screen === 'race');
  c.ok('Online: T opens the pending standings (Watch per running car, Watch the race, Leave); Escape returns to spectating', card.picks.includes(idb) && !card.picks.includes(ida) && card.btns.join() === 'w-watch,w-leave' && (await read(a.page, () => window.__game.spec.active)), card);
  // reconnect while watching
  holdBack();
  const rec0 = await read(a.page, () => window.__game.net.reconnects);
  await read(a.page, () => window.__game.netDrop());
  await waitFor(a.page, (n) => window.__game.net.reconnects > n && window.__game.net.conn === 'connected', rec0, 30000);
  await sleep(800);
  va = await read(a.page, () => ({ conn: window.__game.net.conn, spec: window.__game.spec, me: window.__game.net.me, screen: window.__game.screen, lost: document.getElementById('h-spec-lost').textContent }));
  c.ok('Online: a dropped link while watching resumes the same seat and the spectator view carries on (no frozen scene, no lost-contact line once back)', va.conn === 'connected' && va.spec.active && va.me === ida && va.screen === 'race' && va.lost === '' && A.status === 'finished', va);
  // the touch driver finishes too (a finger on Throttle across the line): both humans are done, the AI field is still racing
  const finger = await b.fingers.put('#t-throttle');
  holdBack();
  toLine(B);
  await waitFor(b.page, () => window.__game.spec?.active, undefined, 20000);
  const padHidden = await read(b.page, () => document.getElementById('t-pad').hidden && !window.__game.input.held('throttle'));
  await b.fingers.lift(finger);
  await sleep(1000);
  const t1 = { race: race.raceTime, wall: Date.now() };
  await sleep(4000);
  const rate2 = (race.raceTime - t1.race) / ((Date.now() - t1.wall) / 1000);
  c.ok('Online: both humans done ahead of the AI and still connected: the AI field races on at normal speed (not the accelerated run-on); the touch page spectates with its pad gone and nothing held',
    race.humansDoneT >= 0 && race.cars.some((x) => !x.human && x.status === 'running') && room.pace === 'live' && rate2 > 1.6 && rate2 < 2.4 && padHidden, { pace: room.pace, rate: +rate2.toFixed(2), padHidden, state: room.state, raceT: race.raceTime, flagT: race.firstFlagT, win: race.finishWindow, cars: race.cars.map((x) => `${x.id}:${x.status}:${x.dnfReason ?? x.dqReason ?? ''}:${x.lapsDone}`), outcome: room.result?.outcome ?? null, abort: room.result?.abortReason ?? null });
  // the touch driver leaves after its flag: its finish stays a finish, the other still watches at normal speed
  await b.page.locator('#s-leave').tap();
  await waitFor(b.page, () => window.__game.screen === 'title' || window.__game.screen === 'online', undefined, 20000);
  await sleep(500);
  c.ok('Online: leaving after the flag keeps the finish (never retired); the seat is given up; the watcher keeps normal pace', B.status === 'finished' && B.dnfReason === null && room.participant(idb)?.left === true && room.pace === 'live', { status: B.status, dnf: B.dnfReason, left: room.participant(idb)?.left, pace: room.pace });
  // the result arrives while the keyboard driver has the race menu open: the AI field is brought to its last stretch
  await a.keys.release();
  await a.keys.tap('Escape');
  await waitFor(a.page, () => window.__game.screen === 'pause');
  for (const x of race.cars) if (!x.human && x.status === 'running') { x.u = T.FINISH_S + laps * T.L - 12 - x.idx * 3; x.hiU = x.u; x.crossed = laps; x.lapsDone = laps - 1; x.sectors = 7; x.v = 14; x.mode = 'race'; x.lapValid = true; }
  await waitFor(a.page, () => window.__game.screen === 'netres', undefined, 60000);
  const res = await read(a.page, () => ({ r: window.__game.net.result, spec: window.__game.spec.active, mine: document.querySelector('.netres tr.me')?.textContent ?? '', place: document.querySelector('.netres .place')?.textContent ?? '' }));
  const rowA = res.r.classification.find((x) => x.id === ida), rowB = res.r.classification.find((x) => x.id === idb);
  c.ok('Online: the final result replaces the race menu; spectating ends; both humans classified as finishers (the leaver too); the viewer\'s own row and place',
    res.r.outcome === 'completed' && !res.spec && rowA.status === 'finished' && rowB.status === 'finished' && res.mine.includes(STRINGS['hud.you']) && res.place.startsWith(STRINGS['res.youPlace'].split('{')[0]), { cls: res.r.classification.map((x) => `${x.pos}:${x.status}`), place: res.place });
  await snapshotOf(a.page, 'spectate-online-result.png');
  // rematch: back in the lobby in driving mode
  await a.page.click('#r-rematch').catch(() => null);
  await waitFor(a.page, () => window.__game.screen === 'lobby', undefined, 20000).catch(() => null);
  c.ok('Online: rematch from the result goes back to the lobby with no spectator state left', (await read(a.page, () => window.__game.screen === 'lobby' && !window.__game.spec.active)));
  const l = a.page.locator('#l-leave'); if (await l.count()) await l.click();
  return [a, b];
}

const SCENARIOS = { gate, lobby, service, connection, layout, accounts, career, race2, lengths, setups, debrief, spectate };

/** `race2` alone against a deployed site: no build, no local servers, one room (see the header). */
async function remote(url, origin, names) {
  const u = new URL(url);
  if (origin && origin !== u.origin) throw new Error(`--origin ${origin} is not the origin of ${url} (${u.origin})`);
  if (names.some((n) => n !== 'race2')) throw new Error('--url runs only race2: the other scenarios read the local servers\' state');
  const browser = await chromium.launch({ headless: true });
  const run = { contexts: new Set(), browser, remoteUrl: u.origin + '/', evidence: {} };
  const c = new Checks();
  console.log(`Chromium ${browser.version()} against ${u.origin}\n\nrace2`);
  let sessions = [];
  try { sessions = await race2(run, c); } catch (e) { c.ok('Scenario ran to the end', false, String(e.stack ?? e).split('\n').slice(0, 3).join(' | ')); }
  for (const s of sessions) { c.ok(`No page errors (${s.name})`, s.errors.length === 0, s.errors.slice(0, 5)); await s.context.close().catch(() => null); }
  for (const ctx of run.contexts) await ctx.close().catch(() => null);
  await browser.close();
  const failed = c.list.filter((x) => x.status === 'failed').length;
  writeFileSync(path.join(OUT, 'report.json'), JSON.stringify({ url: u.origin, browser: `chromium ${browser.version()}`, checks: c.list, evidence: run.evidence }, null, 2));
  console.log(`\n${c.list.length - failed} passed, ${failed} failed\nEvidence: ${JSON.stringify(run.evidence)}\nReport: ${OUT}`);
  process.exit(failed ? 1 : 0);
}

async function main() {
  const argv = process.argv.slice(2);
  const flag = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv.splice(i, 2)[1] : null; };
  const remoteUrl = flag('--url'), origin = flag('--origin');
  const names = argv.length ? argv : remoteUrl ? ['race2'] : Object.keys(SCENARIOS);
  for (const n of names) if (!SCENARIOS[n]) throw new Error(`unknown scenario ${n}: ${Object.keys(SCENARIOS).join(' ')}`);
  const limit = setTimeout(() => { console.error(`Time limit of ${MAX_MIN} minutes reached.`); process.exit(2); }, MAX_MIN * 60000);
  limit.unref();
  mkdirSync(OUT, { recursive: true });
  if (remoteUrl) return remote(remoteUrl, origin, names);
  if (origin) throw new Error('--origin needs --url');
  console.log('Building the online-enabled client (VITE_ONLINE=1) into dist-online/ …');
  execFileSync('npx', ['vite', 'build', '--outDir', 'dist-online', '--emptyOutDir'], { cwd: ROOT, env: { ...process.env, VITE_ONLINE: '1' }, stdio: 'ignore' });
  const qaFile = path.join(ROOT, '.qa/qa-server.mjs');
  await build({ entryPoints: [path.join(ROOT, 'scripts/qa-server.ts')], outfile: qaFile, bundle: true, platform: 'node', target: 'node22', format: 'esm', packages: 'external', logLevel: 'warning' });
  const { startQaServer } = await import(pathToFileURL(qaFile).href);
  const origins = ['http://localhost:4181', 'http://localhost:4182', 'http://localhost:4183', 'http://localhost:4184'];
  const common = { allowedOrigins: origins, maxConnections: 100, maxConnectionsPerIp: 60, msgRate: 120, msgBurst: 200, graceS: 8, roomCap: 20, roomsPerIp: 50, roomCreates: 1000 };   // every browser is one local address (#52)
  const fast = await startQaServer({ ...common, timeScale: 2, maxCatchUpSteps: 12 });
  // 40 s grace here (production default 20): a SwiftShader page reload alone can take longer than 20 s on this host
  const real = await startQaServer({ ...common, graceS: 40 });
  const proxy = await latencyProxy(real);
  const dead = 'http://127.0.0.1:9';   // nothing listens: the service is "down"
  const pv = [await startPreview(4181, fast.url), await startPreview(4182, `http://127.0.0.1:${proxy.port}`), await startPreview(4183, dead)];
  // accounts: a third server with the local test database (its own schema, recreated each run); needs SLOTRUSH_TEST_DATABASE_URL
  const dbUrl = process.env.SLOTRUSH_TEST_DATABASE_URL;
  const accts = (names.includes('accounts') || names.includes('career')) && dbUrl ? await startQaServer({ ...common, timeScale: 2, maxCatchUpSteps: 12 }, { url: dbUrl, schema: 't_browser' }) : null;
  if (accts) pv.push(await startPreview(4184, accts.url));
  const browser = await chromium.launch({ headless: true });
  const run = { contexts: new Set(), qa: await import(pathToFileURL(qaFile).href), browser, fast, real, proxy, accts, fastUrl: pv[0].url, realUrl: pv[1].url, deadUrl: pv[2].url, acctUrl: accts ? pv[3].url : null, evidence: {} };
  console.log(`Chromium ${browser.version()}; fast server :${fast.port} (time x2), real-time server :${real.port} behind proxy :${proxy.port}`);
  const report = { commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(), browser: `chromium ${browser.version()}`, scenarios: [] };
  let failed = false;
  try {
    for (const name of names) {
      console.log(`\n${name}`);
      const c = new Checks();
      const t0 = Date.now();
      let sessions = [];
      try { sessions = await SCENARIOS[name](run, c); } catch (e) { c.ok('Scenario ran to the end', false, String(e.stack ?? e).split('\n').slice(0, 3).join(' | ')); }
      for (const s of sessions) {
        c.ok(`No page errors (${s.name})`, s.errors.length === 0, s.errors.slice(0, 5));
        if (!report.environment) report.environment = await environment({ machine: 'build host', commit: report.commit, revision: null, url: run.fastUrl, browser, headed: false }, s.page).catch(() => null);
        await s.context.close().catch(() => null);
      }
      // a scenario that stopped early must not leave pages rendering into the next one
      for (const ctx of run.contexts) await ctx.close().catch(() => null);
      run.contexts.clear();
      const status = c.list.some((x) => x.status === 'failed') ? 'failed' : 'passed';
      failed ||= status === 'failed';
      report.scenarios.push({ name, status, seconds: Math.round((Date.now() - t0) / 1000), checks: c.list });
      report.evidence = run.evidence;
      writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
    }
    console.log('\n| Scenario | Status | Passed | Failed | Seconds |\n| --- | --- | --- | --- | --- |');
    for (const s of report.scenarios) console.log(`| ${s.name} | ${s.status} | ${s.checks.filter((x) => x.status === 'passed').length} | ${s.checks.filter((x) => x.status === 'failed').length} | ${s.seconds} |`);
    console.log(`\nEvidence: ${JSON.stringify(run.evidence)}`);
    console.log(`Report and screenshots: ${OUT}`);
  } finally {
    await browser.close();
    for (const p of pv) await p.close();
    proxy.close();
    await fast.close(); await real.close(); await accts?.close();
  }
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e.stack ?? e.message); process.exit(1); });
