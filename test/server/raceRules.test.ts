// Optional race rules online (#212): the host sets stop-and-go penalties and fuel in the lobby, every driver sees them, the
// server applies them to every car (AI included) and records them in the result; a page never sends them to a server older
// than them. In-process rooms (the harness) plus a fake socket for the browser's session.
import { describe, it, expect } from 'vitest';
import { LENGTH_SET } from '../../src/raceLength';
import { RULES_VERSION, parseClientMessage, type PublicRoom, type RoomSettings } from '../../src/net/protocol';
import type { SocketCtor } from '../../src/net/client';
import { NetSession } from '../../src/net/session';
import { mirrorRace } from '../../src/net/mirror';
import type { Room } from '../../server/room';
import { BotClient, FakePeer, harness } from './harness';

type H = ReturnType<typeof harness>;

function lobby(h: H, n: number, settings: Partial<RoomSettings> = {}, mode: 'multiplayer' | 'solo' = 'multiplayer') {
  const peers = [new FakePeer()];
  const c = h.mgr.create(peers[0], { name: 'P0', accountId: null, mode, settings, lengths: LENGTH_SET });
  if (!c.ok) throw new Error(`${c.code} ${c.detail}`);
  const ids = [c.participant];
  for (let k = 1; k < n; k++) {
    const p = new FakePeer();
    const j = h.mgr.join(p, `10.0.0.${k}`, { code: c.room.code, name: `P${k}`, accountId: null, lengths: LENGTH_SET });
    if (!j.ok) throw new Error(`${j.code} ${j.detail}`);
    peers.push(p); ids.push(j.participant);
  }
  return { room: c.room, peers, ids };
}
function start(h: H, room: Room, ids: string[]): void {
  for (const id of ids.slice(1)) expect(room.handle(id, { t: 'ready', ready: true }, h.now)).toBe(null);
  expect(room.handle(ids[0], { t: 'start' }, h.now)).toBe(null);
  expect(room.state).toBe('race');
}
const pub = (p: FakePeer): PublicRoom => p.lastRoom();

describe('the wire', () => {
  const msg = (m: object) => parseClientMessage(JSON.stringify(m));
  it('settings may carry stopGo and fuel as booleans; any other type is malformed', () => {
    expect(msg({ t: 'settings', settings: { stopGo: false } })).toMatchObject({ ok: true });
    expect(msg({ t: 'settings', settings: { fuel: false, stopGo: true } })).toMatchObject({ ok: true });
    expect(msg({ t: 'create', name: 'a', mode: 'solo', settings: { track: 'circuit-1', fuel: false } })).toMatchObject({ ok: true });
    for (const bad of [
      { t: 'settings', settings: { stopGo: 'off' } },
      { t: 'settings', settings: { fuel: 0 } },
      { t: 'settings', settings: { fuel: null } },
      { t: 'settings', settings: { penalties: false } },
      { t: 'create', name: 'a', mode: 'solo', settings: { stopGo: {} } },
    ]) expect(msg(bad)).toMatchObject({ ok: false, code: 'malformed' });
  });
});

describe('room settings', () => {
  it('both on unless asked; the creator may ask; only the host changes them, everyone sees them, Ready is cleared', () => {
    const h = harness();
    expect(lobby(h, 1).room.publicRoom().settings).toMatchObject({ stopGo: true, fuel: true });
    expect(lobby(h, 1, { fuel: false }).room.publicRoom().settings).toMatchObject({ stopGo: true, fuel: false });
    const { room, peers, ids } = lobby(h, 3, { aiFill: true });
    expect(room.handle(ids[1], { t: 'settings', settings: { stopGo: false } }, h.now)).toMatchObject({ code: 'forbidden' });
    room.handle(ids[1], { t: 'ready', ready: true }, h.now);
    expect(room.handle(ids[0], { t: 'settings', settings: { stopGo: false } }, h.now)).toBe(null);
    for (const p of peers) expect(pub(p).settings).toMatchObject({ stopGo: false, fuel: true });
    expect(pub(peers[0]).participants.find((p) => p.id === ids[1])!.ready).toBe(false);
    // one rule at a time: the other keeps its value
    expect(room.handle(ids[0], { t: 'settings', settings: { fuel: false } }, h.now)).toBe(null);
    expect(room.handle(ids[0], { t: 'settings', settings: { track: 'circuit-2' } }, h.now)).toBe(null);
    expect(room.publicRoom().settings).toMatchObject({ track: 'circuit-2', stopGo: false, fuel: false });
  });

  it('frozen once the race starts, applied to every car (AI included), carried to every page, recorded in the result', () => {
    const h = harness();
    const { room, peers, ids } = lobby(h, 2, { aiFill: true, length: 'sprint', stopGo: false, fuel: false });
    start(h, room, ids);
    expect(room.handle(ids[0], { t: 'settings', settings: { fuel: true } }, h.now)).toMatchObject({ code: 'bad_state' });
    const race = room.race!;
    expect(race.rules).toEqual({ stopGo: false, fuel: false });
    expect(race.cars.filter((c) => !c.human).length).toBe(2);
    h.advance(3000, 50);
    const snap = peers[1].lastSnap()!;
    expect(snap.rules).toEqual({ stopGo: false, fuel: false });
    expect(mirrorRace(snap).rules).toEqual({ stopGo: false, fuel: false });
    // bots drive both seats to the flag: no car burns fuel, nobody is judged for contact
    const bots = ids.map((id, k) => new BotClient(peers[k], id, 1 - k * 0.03));
    for (const b of bots) b.ctl = room.participant(b.id)?.ctlSeq ?? 0;
    h.advance(1_500_000, 50, () => {
      if (room.state !== 'race') return;
      for (const c of room.race!.cars) expect([c.fuel, c.offences, c.sgOwed, c.timePen]).toEqual([1, 0, 0, 0]);
      for (const b of bots) {
        const o = b.controls(); if (!o) continue;
        room.handle(b.id, { t: 'ctl', seq: ++b.ctl, up: o.up, down: o.down }, h.now);
        if (o.pit) room.handle(b.id, { t: 'act', seq: ++b.act, type: 'pit' }, h.now);
      }
    }, () => room.state !== 'race');
    const env = room.result!;
    expect(env.outcome).toBe('completed');
    expect(env.settings).toMatchObject({ length: 'sprint', stopGo: false, fuel: false });
    expect(env.classification!.every((s) => s.status === 'finished' && s.timePen === 0)).toBe(true);
    // a rematch keeps the rules, and the host may change them again in the results lobby
    expect(room.handle(ids[0], { t: 'settings', settings: { fuel: true } }, h.now)).toBe(null);
    expect(room.publicRoom().settings).toMatchObject({ stopGo: false, fuel: true });
  });

  it('a default room races with both on: the snapshot carries no rules field', () => {
    const h = harness();
    const { room, peers, ids } = lobby(h, 1, {}, 'solo');
    start(h, room, ids);
    expect(room.race!.rules).toEqual({ stopGo: true, fuel: true });
    h.advance(2000, 50);
    expect(peers[0].lastSnap()).not.toHaveProperty('rules');
  });
});

describe('the browser session and the server it reaches', () => {
  /** A fake server; `toggles` lists the rules its welcome names (none: older than #212, which refuses unknown settings). */
  function server(toggles?: string[]) {
    const sent: Record<string, unknown>[] = [];
    class Fake {
      readyState = 0;
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      constructor() { setTimeout(() => { this.readyState = 1; this.onopen?.({}); }, 1); }
      deliver(m: unknown): void { setTimeout(() => this.onmessage?.({ data: JSON.stringify(m) }), 1); }
      send(data: string): void {
        const m = JSON.parse(data) as Record<string, unknown>;
        sent.push(m);
        if (m.t === 'hello') { this.deliver({ t: 'welcome', v: 2, server: 'x', rules: RULES_VERSION, now: 0, ...(toggles ? { toggles } : {}) }); return; }
        const s = (m.settings ?? {}) as Record<string, unknown>;
        if (Object.keys(s).some((k) => !['track', 'aiFill', ...(toggles ?? [])].includes(k))) { this.deliver({ t: 'nack', ref: m.t, code: 'malformed' }); return; }
        if (m.t === 'create') this.deliver({ t: 'joined', you: 'p0', token: 't', ctlSeq: 0, actSeq: 0, resumed: false,
          room: { id: 'r', code: 'ABCDEF', mode: 'solo', state: 'lobby', rev: 1, hostId: 'p0', settings: { track: 'circuit-1', aiFill: true }, championship: null, participants: [], ai: [], raceId: null, maxHumans: 1, minHumans: 1, graceS: 20 } });
      }
      close(): void { this.readyState = 3; }
    }
    return { Ctor: Fake as unknown as SocketCtor, sent };
  }

  it('an older server never gets the rules (it would refuse the room); a current one gets them on create and in settings', async () => {
    const old = server();
    const s = new NetSession('ws://old', old.Ctor, {}, null);
    expect(await s.create('Me', 'solo', { track: 'circuit-1', stopGo: false, fuel: false })).toEqual({ ok: true });
    expect(old.sent.find((m) => m.t === 'create')!.settings).toEqual({ track: 'circuit-1' });
    s.settings({ fuel: true });
    s.settings({ fuel: false, track: 'circuit-2' });
    expect(old.sent.filter((m) => m.t === 'settings')).toEqual([{ t: 'settings', settings: { track: 'circuit-2' } }]);

    const cur = server(['stopGo', 'fuel']);
    const c = new NetSession('ws://cur', cur.Ctor, {}, null);
    expect(await c.create('Me', 'solo', { track: 'circuit-1', stopGo: false, fuel: true })).toEqual({ ok: true });
    expect(c.toggles).toEqual(['stopGo', 'fuel']);
    expect(cur.sent.find((m) => m.t === 'create')!.settings).toEqual({ track: 'circuit-1', stopGo: false, fuel: true });
    c.settings({ fuel: false });
    expect(cur.sent.filter((m) => m.t === 'settings')).toEqual([{ t: 'settings', settings: { fuel: false } }]);
  });
});
