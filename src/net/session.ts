// One browser's online seat: the connection, the room it is in, reconnection within the server's grace period and the
// result of each race. No race logic and no DOM: main.ts renders what this reports, and tests drive it with the `ws` package.
// The private reconnect token is kept in memory and in sessionStorage (this tab only), never in a URL, log or the page.
import { OnlineClient, versionRefusal, type SocketCtor } from './client';
import type { AwardsView, ChampionshipTag, ClientMsg, ErrorCode, LiveryId, Mode, PublicRoom, RoomSettings, ServerMsg } from './protocol';
import type { ActionType, DriverId, Standing } from '../race';
import { LENGTH_SET, isRaceLengthId, type RaceLengthId } from '../raceLength';
import { SETUP_SET, isSetupId, type SetupId } from '../carSetup';
import { RULE_IDS, type RuleId } from '../raceRules';

export type Conn = 'offline' | 'connecting' | 'connected' | 'reconnecting';
/**
 * Why a session ended for good. `expired`: the seat can no longer be resumed (it is never re-claimed as a new driver).
 * `outdated`: a reconnect's hello was refused for its protocol, or its welcome named other race rules (#142): the server
 * was upgraded or rolled back meanwhile; the page asks /api/health which, #80. The end's detail is `protocol` or `rules`.
 */
export type EndReason = 'left' | 'expired' | 'closed' | 'shutdown' | 'superseded' | 'outdated';

export interface Seat { room: string; participant: string; token: string; code: string; }

/** The parts of the server's result envelope (server/envelope.ts) the client shows. */
export interface ResultView {
  raceId: string; roomId: string; mode: Mode; championship?: ChampionshipTag | null; outcome: 'completed' | 'aborted' | 'ended'; abortReason: string | null;
  /** `version` and `rules`: the circuit layout and race rules the race ran under (a personal-best comparison needs both to match) */
  track: { id: string; version?: string };
  rules?: { version: string };
  /** the room settings the race ran with; `length` (#132) is absent from a server older than presets (Standard) */
  settings?: { length?: RaceLengthId; stopGo?: boolean; fuel?: boolean };
  /** `setup` / `tuning` (#133): each car's setup as the race ran it; absent from a server older than setups (Balanced) */
  participants: { id: string; control: 'human' | 'ai'; slot: number; num: number; name: string; livery: string; setup?: SetupId; tuning?: number }[];
  classification: Standing[] | null; digest: string;
  /** #134: each human's debrief (src/debrief.ts readDebrief); absent from a server older than debriefs, shown as unavailable */
  debrief?: unknown;
}

export interface NetHooks {
  room?(room: PublicRoom): void;
  /** an authoritative state message, with the local time it arrived */
  state?(m: Extract<ServerMsg, { t: 'state' }>, at: number): void;
  /** `fresh` is false for a result this tab has already seen (a resend after a reconnect, or a duplicate message) */
  result?(r: ResultView, fresh: boolean): void;
  /** the server's career awards for the last result and whether they are stored yet (saving, saved, pending, unsaved, failed) */
  awards?(a: AwardsView): void;
  conn?(c: Conn): void;
  end?(why: EndReason, detail?: string): void;
  nack?(m: Extract<ServerMsg, { t: 'nack' }>): void;
}

/**
 * `rules` (#142) is this page's own refusal, never a server nack: the server's welcome named other race rules, so nothing
 * was entered (`detail`: the server's rules string, when it sent one).
 */
export type Outcome = { ok: true } | { ok: false; code: ErrorCode | 'unreachable' | 'rules'; detail?: string };

const SEAT_KEY = 'srgp.seat';
const SEEN_KEY = 'srgp.netResults';
const SEEN_MAX = 32;

/** Minimal storage (sessionStorage in the browser, a Map in tests). Failures are ignored: the seat then lasts this page only. */
export interface KV { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void; }

export function loadSeat(kv: KV | null): Seat | null {
  try {
    const s = JSON.parse(kv?.getItem(SEAT_KEY) ?? 'null') as Seat | null;
    return s && typeof s.room === 'string' && typeof s.participant === 'string' && typeof s.token === 'string' && typeof s.code === 'string' ? s : null;
  } catch { return null; }
}

export class NetSession {
  conn: Conn = 'offline';
  room: PublicRoom | null = null;
  me: DriverId | null = null;
  result: ResultView | null = null;
  awards: AwardsView | null = null;
  ended: EndReason | null = null;
  readonly client: OnlineClient;
  private seat: Seat | null = null;
  private closing = false;
  private held = { up: false, down: false };
  private seen: string[];
  /** reconnection attempts made (diagnostics) */
  reconnects = 0;

  constructor(url: string, Ctor: SocketCtor, private hooks: NetHooks = {}, private kv: KV | null = null, opts?: unknown, private now = () => Date.now()) {
    this.client = new OnlineClient(url, Ctor, opts);
    this.client.onMessage = (m) => this.receive(m);
    this.client.onClose = () => this.dropped();
    try { this.seen = (JSON.parse(kv?.getItem(SEEN_KEY) ?? '[]') as string[]).filter((x) => typeof x === 'string').slice(-SEEN_MAX); } catch { this.seen = []; }
  }

  get inRace(): boolean { return this.room?.state === 'race'; }
  get host(): boolean { return !!this.room && this.room.hostId === this.me; }

  private setConn(c: Conn): void { if (this.conn !== c) { this.conn = c; this.hooks.conn?.(c); } }

  /** Create a room (any mode), join one by code, or resume a stored seat. */
  /** `expectAccount`: who the page shows ('' = guest, an account id when signed in); a socket signed in otherwise is refused. */
  /** `setup` (#133): this driver's own car setup, sent only to a server that runs setups (forServer). */
  create(name: string, mode: Mode, settings: Partial<RoomSettings>, livery?: LiveryId, expectAccount?: string, championship?: ChampionshipTag, setup?: SetupId): Promise<Outcome> {
    return this.begin({ t: 'create', name, mode, settings, ...(livery ? { livery } : {}), ...(expectAccount !== undefined ? { expectAccount } : {}), ...(championship ? { championship } : {}), ...(setup ? { setup } : {}) });
  }
  join(code: string, name: string, livery?: LiveryId, expectAccount?: string, setup?: SetupId): Promise<Outcome> {
    return this.begin({ t: 'join', code: code.trim().toUpperCase(), name, ...(livery ? { livery } : {}), ...(expectAccount !== undefined ? { expectAccount } : {}), ...(setup ? { setup } : {}) });
  }
  resume(seat: Seat): Promise<Outcome> { this.seat = seat; return this.begin({ t: 'resume', room: seat.room, participant: seat.participant, token: seat.token }); }

  private async begin(req: ClientMsg): Promise<Outcome> {
    this.closing = false; this.ended = null;
    this.setConn('connecting');
    try { await this.client.connect(); } catch (e) {
      // a refused hello leaves its socket open until the server closes it: give it up now, or that close would look like a
      // dropped seat and start a reconnect nobody asked for (and lose the stored seat)
      this.client.drop();
      this.setConn('offline');
      const v = versionRefusal(e);
      if (v === 'rules') { const d = (e as { detail?: string }).detail; return { ok: false, code: 'rules', ...(d ? { detail: d } : {}) }; }
      return v === 'protocol' ? { ok: false, code: 'protocol' } : { ok: false, code: 'unreachable' };
    }
    let r: ServerMsg;
    try { r = await this.client.request(this.forServer(req)); } catch { this.client.drop(); this.setConn('offline'); return { ok: false, code: 'unreachable' }; }
    if (r.t !== 'joined') {
      const n = r as Extract<ServerMsg, { t: 'nack' }>;
      this.closing = true; this.client.close(); this.setConn('offline');
      if (req.t === 'resume' && (n.code === 'expired' || n.code === 'forbidden' || n.code === 'not_found')) this.forgetSeat();
      return { ok: false, code: n.code, detail: n.detail };
    }
    this.adopt(r);
    return { ok: true };
  }

  /**
   * Fit a create or join to the server it is going to (#132). A server whose `welcome` lists race-length presets is told
   * which preset list this page can show (`lengths`), and gets the preset asked for if it runs it. An older server would
   * refuse both fields as malformed, so it gets neither: the room is Standard, which is all it races.
   */
  private forServer(req: ClientMsg): ClientMsg {
    if (req.t !== 'create' && req.t !== 'join') return req;
    // car setups (#133), the same way: `setups` (this page's preset list) and the driver's own `setup` go only to a server
    // whose welcome lists setups, and only a setup it runs; an older server gets neither, and every car there is Balanced
    const { setup, setups: _s, ...base } = req;
    void _s;
    const has = this.client.welcome?.setups;
    const carSetups = Array.isArray(has) && has.length > 0;
    const withSetup = carSetups ? { ...base, setups: SETUP_SET, ...(setup !== undefined && isSetupId(setup) && has.includes(setup) ? { setup } : {}) } : base;
    const runs = this.client.welcome?.lengths;
    const presets = Array.isArray(runs) && runs.length > 0;
    if (withSetup.t === 'join') return presets ? { ...withSetup, lengths: LENGTH_SET } : withSetup;
    const { length, ...rest } = this.withToggles(withSetup.settings);
    const keep = presets && length !== undefined && isRaceLengthId(length) && runs.includes(length);
    return { ...withSetup, settings: keep ? { ...rest, length } : rest, ...(presets ? { lengths: LENGTH_SET } : {}) };
  }

  /** The race rules this server takes (#212): those its `welcome` lists `toggles` for. An older server refuses the fields. */
  get toggles(): readonly RuleId[] { return this.client.welcome?.toggles ?? []; }
  /** Settings without the optional rules this server does not take (it would refuse the whole message as malformed). */
  private withToggles(s: Partial<RoomSettings>): Partial<RoomSettings> {
    const out = { ...s };
    for (const k of RULE_IDS) if (!this.toggles.includes(k)) delete out[k];
    return out;
  }

  /** The car setups the connected server accepts (#133): none from a server older than setups (its cars are all Balanced). */
  get setups(): readonly SetupId[] { return this.client.welcome?.setups ?? []; }

  /** Whether the server this session is connected to runs race-length presets (its `welcome` lists them). */
  get lengths(): readonly RaceLengthId[] { return this.client.welcome?.lengths ?? []; }

  private adopt(r: Extract<ServerMsg, { t: 'joined' }>): void {
    this.room = r.room; this.me = r.you;
    const cred = this.client.credential();
    if (cred) { this.seat = { ...cred, code: r.room.code }; try { this.kv?.setItem(SEAT_KEY, JSON.stringify(this.seat)); } catch { /* storage unavailable */ } }
    this.setConn('connected');
    this.syncHeartbeat();
    this.hooks.room?.(r.room);
  }

  private receive(m: ServerMsg): void {
    switch (m.t) {
      case 'room': this.room = m.room; this.syncHeartbeat(); this.hooks.room?.(m.room); break;
      case 'state': this.hooks.state?.(m, this.now()); break;
      case 'result': {
        const r = m.envelope as ResultView;
        const fresh = !this.seen.includes(r.raceId);
        if (fresh) { this.seen.push(r.raceId); this.seen = this.seen.slice(-SEEN_MAX); try { this.kv?.setItem(SEEN_KEY, JSON.stringify(this.seen)); } catch { /* ignore */ } }
        this.result = r;
        this.hooks.result?.(r, fresh);
        break;
      }
      case 'awards':
        // the latest word wins; an earlier race's awards never replace the current result's
        if (this.result && m.awards.raceId !== this.result.raceId) break;
        this.awards = m.awards;
        this.hooks.awards?.(m.awards);
        break;
      case 'nack': this.hooks.nack?.(m); break;
      case 'bye': {
        const why: EndReason | null = m.code === 'left' ? 'left' : m.code === 'closed' ? 'closed' : m.code === 'shutdown' ? 'shutdown' : m.code === 'superseded' ? 'superseded' : null;
        if (why) this.finish(why, m.detail);
        break;
      }
      default: break;
    }
  }

  private syncHeartbeat(): void {
    if (this.inRace && this.conn === 'connected') this.client.startHeartbeat(); else this.client.stopHeartbeat();
  }

  /** The socket closed without a goodbye: hold the seat and try to resume it within the server's grace period. */
  private dropped(): void {
    this.client.stopHeartbeat();
    if (this.conn === 'reconnecting') return;   // the reconnect loop owns this
    if (this.closing || this.ended || !this.seat) { this.setConn('offline'); return; }
    void this.reconnect();
  }

  private async reconnect(): Promise<void> {
    const seat = this.seat!;
    this.setConn('reconnecting');
    // the server may already have dropped this seat (or will when its grace runs out): until a resume is answered the lobby
    // shows it as reconnecting and not ready, never as a confirmed Ready seat
    if (this.room) {
      this.room = { ...this.room, participants: this.room.participants.map((p) => p.id === this.me ? { ...p, connected: false, ready: false } : p) };
      this.hooks.room?.(this.room);
    }
    const graceMs = (this.room?.graceS ?? 20) * 1000;
    const deadline = this.now() + graceMs + 3000;
    let wait = 500;
    while (!this.closing && !this.ended) {
      this.reconnects++;
      try {
        await this.client.connect();
        // given up while connecting (page closing, seat expired): never ask for the seat back
        if ((this.closing || this.ended) && this.ended !== 'left') break;
        const r = await this.client.request({ t: 'resume', room: seat.room, participant: seat.participant, token: seat.token });
        if (this.closing || this.ended) {
          // the driver pressed Leave while this attempt was under way: hand the seat back now, so the car retires (or the lobby
          // seat goes) at once instead of being held through the grace period as if the link had only dropped
          if (r.t === 'joined' && this.ended === 'left') this.client.send({ t: 'leave' });
          break;
        }
        if (r.t === 'joined') { this.held = { up: false, down: false }; this.adopt(r); return; }
        const n = r as Extract<ServerMsg, { t: 'nack' }>;
        if (n.code === 'expired' || n.code === 'forbidden' || n.code === 'not_found') { this.client.drop(); this.finish('expired', n.detail); return; }
      } catch (e) {
        // the server now speaks another protocol or races other rules (#142): retrying cannot succeed, and the page must
        // never race on it
        const v = versionRefusal(e);
        if (v) { this.client.drop(); this.finish('outdated', v); return; }
        /* otherwise not reachable yet */
      }
      // a refused or failed attempt gives its socket up before the next one, or each retry would hold another server connection
      this.client.drop();
      if (this.now() > deadline) { this.finish('expired', 'reconnect window passed'); return; }
      await new Promise((res) => setTimeout(res, wait));
      wait = Math.min(2000, wait * 1.5);
    }
    this.client.drop();
  }

  private finish(why: EndReason, detail?: string): void {
    if (this.ended) return;
    this.ended = why;
    this.closing = true;
    this.client.stopHeartbeat();
    this.forgetSeat();
    this.setConn('offline');
    this.hooks.end?.(why, detail);
  }

  private forgetSeat(): void { this.seat = null; try { this.kv?.removeItem(SEAT_KEY); } catch { /* ignore */ } }

  // ------------------------------------------------------------------------------------------------ commands
  /** This browser's held pedals for its own seat. Sent at once on any change; the heartbeat repeats them while racing. */
  setHeld(up: boolean, down: boolean): void {
    if (up === this.held.up && down === this.held.down) return;
    this.held = { up, down };
    if (this.conn === 'connected' && this.inRace) this.client.setHeld(up, down);
    else this.client.held = { up: false, down: false };
  }
  /** Let go of everything now (menu, lost focus, backgrounded) and tell the server, even if nothing seemed held. */
  release(): void {
    this.held = { up: false, down: false };
    if (this.conn === 'connected' && this.inRace) this.client.setHeld(false, false);
  }
  action(type: ActionType): void { if (this.conn === 'connected' && this.inRace) this.client.action(type); }
  // lobby commands go only over a resumed seat: a reconnect attempt's socket is not in the room yet
  private command(m: ClientMsg): void { if (this.conn === 'connected') this.client.send(m); }
  ready(on: boolean): void { this.command({ t: 'ready', ready: on }); }
  /** A host's settings change. A length goes only to a server that runs presets (an older one refuses the field, #132). */
  settings(s: Partial<RoomSettings>): void {
    const { length, ...rest } = this.withToggles(s);
    const send = length !== undefined && this.lengths.includes(length) ? { ...rest, length } : rest;
    if (Object.keys(send).length) this.command({ t: 'settings', settings: send });
  }
  livery(l: LiveryId): void { this.command({ t: 'livery', livery: l }); }
  /** This seat's own car setup (#133), in the lobby. Sent only to a server that runs setups (an older one refuses the message). */
  setup(s: SetupId): void { if (this.setups.includes(s)) this.command({ t: 'setup', setup: s }); }
  start(): void { this.command({ t: 'start' }); }
  rematch(): void { this.command({ t: 'rematch' }); }
  /** Give the seat up on purpose (the car retires if racing); no reconnection follows. */
  leave(): void {
    const was = this.conn;
    if (was === 'connected') this.client.send({ t: 'leave' });
    this.finish('left');
    // a reconnect attempt under way is not cut short: it hands a resumed seat back with `leave` and then gives its socket
    // up itself (reconnect()), however long its resume takes to answer
    if (was !== 'reconnecting') setTimeout(() => this.client.close(), 200);
  }
  /**
   * The page has heard nothing it expected for too long (#43): treat the socket as dead and resume, through the same
   * drop path as a close or the watchdog. Does nothing unless connected, so a reconnect already under way (the watchdog
   * may have got there first) is never doubled.
   */
  reconnectNow(): void { if (this.conn === 'connected' && !this.closing && !this.ended) this.client.abandon('no news'); }
  /** Stop without leaving (page teardown): the seat waits out its grace on the server. */
  close(): void { this.closing = true; this.client.close(); this.setConn('offline'); }
}

/** Plain-language reason for a refused request; the caller shows it with a way back. */
export function refusalText(code: string): string {
  return `net.err.${['not_found', 'full', 'started', 'expired', 'protocol', 'unavailable', 'overloaded', 'rate', 'unreachable', 'already_joined', 'malformed', 'forbidden', 'bad_settings'].includes(code) ? code : 'other'}`;
}
