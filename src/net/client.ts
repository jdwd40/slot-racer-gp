// A protocol client for the room server: the browser uses the global WebSocket, headless clients (tests, the smoke check)
// pass the `ws` package's class. It keeps the private reconnect token in memory only (never in a URL or log), numbers held
// controls and actions, and resends held controls as a heartbeat so the server's input timeout never fires while a pedal
// is really held. An app-level ping and a receive watchdog notice a socket that died without a close event (half-open TCP
// behind a proxy, a sleeping phone, a NAT timeout): the server has hung up, but nothing tells the browser.
import { PROTOCOL_NAME, PROTOCOL_VERSION, RULES_VERSION, type ClientMsg, type PublicRoom, type ServerMsg } from './protocol';
import type { ActionType } from '../race';
import { SnapDecoder, type WireStateMsg } from './snapwire';
import { PingMeter } from './quality';

export interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}
export type SocketCtor = new (url: string, protocols?: string | string[], opts?: never) => SocketLike;

export const HEARTBEAT_MS = 250;
export const CONNECT_TIMEOUT_MS = 8000;
/** An app-level ping this often while any socket is open, so an idle lobby or results screen still hears from the server. */
export const PING_MS = 5000;
/**
 * While racing a ping goes this often instead (#199), so the HUD's ping reading keeps up: one tiny message every 2 s beside the
 * 4 Hz ctl heartbeat. The first ping on a new socket goes PING_FIRST_MS after the handshake, so the lobby has a reading soon.
 */
export const PING_RACE_MS = 2000;
export const PING_FIRST_MS = 1000;
/** Silence that means the socket is dead: snapshots come at 20 Hz in a race; elsewhere a pong is due every PING_MS. */
export const WATCHDOG_RACE_MS = 4000;
export const WATCHDOG_IDLE_MS = 12000;
/** How often the keepalive looks at the clock; a tick this much later than due means this page itself was suspended. */
export const KEEPALIVE_TICK_MS = 1000;
export const SUSPEND_GAP_MS = 3000;

/**
 * Message history policy (#50). Keeping every decoded message (once capped at 20,000) cost ~4 KB of heap per four-car
 * snapshot: 60-80 MB after ~15 min of racing, held across rematches, for nothing the page ever read. So:
 * - By default (the browser, NetSession) no message is kept. `rx` counts what arrived and `latest` holds the newest message
 *   of each type, so retention is one message per type however long the session runs.
 * - A test or diagnostic opts in with `recordHistory()`. `received` then keeps the newest messages, never more than
 *   HISTORY_MAX (oldest dropped first and counted in `rx.dropped`, so a consumer that needs a complete record can check it
 *   lost nothing). It is never cleared by a reconnect or a rematch; `clearHistory()` empties it.
 * Budget: default mode retains O(1), ~0 MB measured after 20,001 snapshots and rematches. HISTORY_DEFAULT_CAP covers the
 * longest test race over real sockets (~2,250 messages) with margin, about 3.3 min of 20 Hz snapshots and ~17 MB of Node
 * heap at four cars. HISTORY_MAX is the hard ceiling for any opt-in, ~35 MB.
 */
export const HISTORY_OFF = 0;
export const HISTORY_DEFAULT_CAP = 4000;
export const HISTORY_MAX = 8000;

/** The protocol's server message types: per-type counters and `latest` only ever key on these, so they cannot grow. */
const SERVER_TYPES: Record<ServerMsg['t'], true> = { welcome: true, joined: true, room: true, state: true, ack: true, nack: true, result: true, awards: true, pong: true, bye: true };

/**
 * Receive counters: kept in every mode, constant size. `undecodable`: state messages not delivered because they could not
 * be decoded (a delta without its base state, see SnapDecoder); never expected over one ordered connection.
 */
export interface RxStats { total: number; byType: Partial<Record<ServerMsg['t'], number>>; dropped: number; undecodable: number; }

/** The close code the server gives a hello it refused for its protocol (server/app.ts, unchanged since protocol 1). */
export const CLOSE_PROTOCOL = 4002;

/**
 * The server refused this page's hello, or this page refused the server's welcome. `code` is the refusal's typed nack code
 * (`protocol` when the server speaks another protocol version); callers branch on it, never on the message text. One code
 * is the client's own (#142): `rules`, a `welcome` whose race rules are not this page's. The server never sends it (on
 * protocol 2 it cannot know the page's rules: the hello carries none), so it is additive and older servers are unaffected;
 * `detail` is then the server's rules string. The message keeps its historic wording (`hello refused: <code>`) for logs
 * and older tests only.
 */
export class HelloRefused extends Error {
  constructor(readonly code: string, readonly detail?: string) {
    super(`hello refused: ${code}`);
    this.name = 'HelloRefused';
  }
}

/** Whether a failed connect() was the server refusing this page's protocol (a newer or older server). */
export function isProtocolRefusal(e: unknown): boolean {
  return e instanceof HelloRefused && e.code === 'protocol';
}

/**
 * Whether a failed connect() means this page and the server are on different versions: `protocol` (the server refused the
 * hello) or `rules` (the welcome named other race rules, #142). Null for anything else (unreachable, another refusal).
 * Either way the page must not race there, and asks /api/health whether to say Reload or Retry.
 */
export function versionRefusal(e: unknown): 'protocol' | 'rules' | null {
  return e instanceof HelloRefused && (e.code === 'protocol' || e.code === 'rules') ? e.code : null;
}

export class OnlineClient {
  ws: SocketLike | null = null;
  room: PublicRoom | null = null;
  me: string | null = null;
  /** private reconnect credential: memory only */
  private token: string | null = null;
  ctlSeq = 0; actSeq = 0;
  held = { up: false, down: false };
  /** Decoded messages, oldest first: empty unless recordHistory() opted in (see the policy above). */
  readonly received: ServerMsg[] = [];
  /** How many messages `received` may hold: HISTORY_OFF until recordHistory(). */
  historyCap = HISTORY_OFF;
  readonly rx: RxStats = { total: 0, byType: {}, dropped: 0, undecodable: 0 };
  /**
   * Turns v2 keyframes and deltas back into full snapshots (#67), so `received`, `latest`, onMessage and every waiter see a
   * `state` with the whole RaceSnapshot in `snap`, as in v1. One per connection: a new socket starts from its resume state.
   */
  readonly snaps = new SnapDecoder();
  /** The newest message of each type (bounded by the number of message types). */
  readonly latest: Partial<Record<ServerMsg['t'], ServerMsg>> = {};
  closed: { code: number; reason: string } | null = null;
  /**
   * The race rules a `welcome` must name for connect() to succeed (#142): this build's RULES_VERSION. Only a test changes
   * it, to stand for a page built with other rules.
   */
  expectRules: string = RULES_VERSION;
  /** the current connection's `welcome` (null until a hello is answered): what this server says it supports (#132 `lengths`) */
  welcome: Extract<ServerMsg, { t: 'welcome' }> | null = null;
  private waiters: { pred: (m: ServerMsg) => boolean; res: (m: ServerMsg) => void; rej: (e: Error) => void; timer: ReturnType<typeof setTimeout> }[] = [];
  private hb: ReturnType<typeof setInterval> | null = null;
  private ka: ReturnType<typeof setInterval> | null = null;
  private pingId = 0;
  /** round-trip time and jitter of this client's pings (#199; src/net/quality.ts), kept across reconnects */
  readonly pings = new PingMeter();
  /** when the current socket last delivered a message, when the last ping went out and when the keepalive last ran */
  lastRxAt = 0;
  private lastPingAt = 0;
  private lastTickAt = 0;
  /** the current socket's create/join/resume has been answered: until then `room` is still the last connection's room */
  private answered = false;
  onMessage: ((m: ServerMsg) => void) | null = null;
  /** the open socket closed (after a completed connect) */
  onClose: ((e: { code: number; reason: string }) => void) | null = null;

  constructor(private url: string, private Ctor: SocketCtor, private opts?: unknown, private now = () => Date.now()) {}

  /**
   * Opt in to keeping decoded messages in `received` (tests and diagnostics only; the browser never calls this). The cap is
   * clamped to 0..HISTORY_MAX, and lowering it trims the oldest at once. Returns the client, for `new OnlineClient(...).recordHistory()`.
   */
  recordHistory(cap = HISTORY_DEFAULT_CAP): this {
    this.historyCap = Math.max(HISTORY_OFF, Math.min(HISTORY_MAX, Math.floor(cap)));
    this.trimHistory();
    return this;
  }
  /** Empty the recorded history (counters and `latest` are kept). */
  clearHistory(): void { this.received.length = 0; }
  private trimHistory(): void {
    const over = this.received.length - this.historyCap;
    if (over > 0) { this.received.splice(0, over); this.rx.dropped += over; }
  }

  /**
   * Open the socket and complete the versioned hello. Rejects with HelloRefused on a protocol mismatch (`protocol`), and on
   * a welcome whose race rules are not `expectRules` (`rules`, #142): that socket is closed before any room is asked for.
   */
  async connect(version = PROTOCOL_VERSION): Promise<void> {
    this.closed = null;
    this.welcome = null;
    // never leave the previous socket open behind a new one (a failed reconnect attempt): each holds a server connection slot
    this.drop();
    const ws = new this.Ctor(this.url, undefined, this.opts as never);
    this.ws = ws;
    this.snaps.reset();
    await new Promise<void>((res, rej) => {
      // a socket that neither opens nor fails (a dead network path) is given up, so a reconnect loop can try again
      const timer = setTimeout(() => { rej(new Error('connect timeout')); try { ws.close(); } catch { /* not open */ } }, CONNECT_TIMEOUT_MS);
      ws.onopen = () => { clearTimeout(timer); res(); };
      ws.onerror = () => { clearTimeout(timer); rej(new Error('connect failed')); };
      ws.onclose = (e) => { clearTimeout(timer); rej(new Error(`closed ${e.code}`)); };
    });
    // a replaced socket (a reconnect) is ignored from here on: its late close or messages never touch the new connection
    ws.onmessage = (ev) => { if (this.ws === ws) this.receive(String(ev.data)); };
    ws.onclose = (e) => this.lost(ws, e);
    ws.onerror = () => undefined;
    this.send({ t: 'hello', v: version, proto: PROTOCOL_NAME });
    let m: ServerMsg;
    try { m = await this.wait((x) => x.t === 'welcome' || (x.t === 'nack' && x.ref === 'hello')); } catch (e) {
      // the server closed this socket with its protocol-refusal code before a nack was read: the same refusal, typed
      // (`closed` is set by lost() meanwhile: TypeScript still narrows it to the null assigned at the top of connect())
      const closed = this.closed as { code: number } | null;
      const refused = this.ws === null && closed?.code === CLOSE_PROTOCOL;
      this.drop();
      throw refused ? new HelloRefused('protocol') : e;
    }
    // a refused hello is closed by the server (CLOSE_PROTOCOL for a protocol mismatch). Every server since protocol 1 sends
    // `{ t: 'nack', ref: 'hello', code, detail? }`; a nack without a string code is still a refusal, never a welcome.
    if (m.t !== 'welcome') {
      const n = m as { code?: unknown; detail?: unknown };
      throw new HelloRefused(typeof n.code === 'string' ? n.code : 'unknown', typeof n.detail === 'string' ? n.detail : undefined);
    }
    // the same protocol on other race rules (#142): the HUD, lobby and results would disagree with the server about which
    // rules this is, so this page never enters a room there. A welcome without a rules string is not a match either.
    const rules = (m as { rules?: unknown }).rules;
    if (rules !== this.expectRules) {
      this.drop();
      throw new HelloRefused('rules', typeof rules === 'string' ? rules.slice(0, 64) : undefined);
    }
    this.welcome = m;
    if (this.ws === ws) { this.answered = false; this.startKeepalive(ws); }
  }

  /** The open socket `ws` is gone (closed, or declared dead by the watchdog): reported once through onClose. */
  private lost(ws: SocketLike, e: { code: number; reason: string }): void {
    // a replaced or already-lost socket's late close never reports a second time, so only one reconnect loop ever runs
    if (this.ws !== ws) return;
    this.ws = null;
    this.closed = { code: e.code, reason: e.reason };
    this.stopHeartbeat();
    this.stopKeepalive();
    for (const w of this.waiters.splice(0)) { clearTimeout(w.timer); w.rej(new Error(`closed ${e.code}`)); }
    this.onClose?.(e);
  }

  private startKeepalive(ws: SocketLike): void {
    this.stopKeepalive();
    const t = this.now();
    this.lastRxAt = t; this.lastPingAt = t - PING_MS + PING_FIRST_MS; this.lastTickAt = t;
    this.pings.forget();
    this.ka = setInterval(() => {
      if (this.ws !== ws) return;
      const now = this.now();
      // A tick far later than due means this page was not running (a background tab's throttled timers, a frozen iOS page,
      // a stalled machine), not that the server went quiet: messages sent meanwhile may still be waiting to be delivered.
      // So the silence is not held against the socket. It gets a fresh window and a ping to prove itself; if it really
      // died, the next window runs out and the normal resume follows, once.
      if (now - this.lastTickAt > SUSPEND_GAP_MS) { this.wake(); return; }
      this.lastTickAt = now;
      // A reconnect attempt still holds the old room, seen racing. Snapshots only flow once the server has answered the
      // resume, and a signed-in resume waits on a database check that can take longer than the race window, so until the
      // handshake is answered the idle window applies (pongs still come every PING_MS) or every attempt would be cut off.
      const racing = this.answered && this.room?.state === 'race';
      if (now - this.lastRxAt > (racing ? WATCHDOG_RACE_MS : WATCHDOG_IDLE_MS)) { this.abandon('no traffic'); return; }
      if (now - this.lastPingAt >= (racing ? PING_RACE_MS : PING_MS)) this.ping();
    }, KEEPALIVE_TICK_MS);
  }
  private stopKeepalive(): void { if (this.ka) { clearInterval(this.ka); this.ka = null; } }
  private ping(): void {
    this.lastPingAt = this.now();
    if (this.ws?.readyState !== 1) return;
    this.pings.sent(++this.pingId, this.lastPingAt);
    this.send({ t: 'ping', id: this.pingId });
  }

  /**
   * Give up on the open socket as dead and report it through onClose exactly as a close would (the session then resumes
   * once). Used by the watchdog and by a screen that has heard nothing it expected for too long (#43). Closing a half-open
   * socket may take minutes to report; its late close is ignored, since lost() runs once per socket.
   */
  abandon(reason: string): void {
    const ws = this.ws;
    if (!ws) return;
    try { ws.close(4000, reason); } catch { /* not open */ }
    this.lost(ws, { code: 4000, reason });
  }

  /** This page is running again after being suspended (or shown again): restart the silence window and ping at once. */
  wake(): void {
    if (!this.ka) return;
    const t = this.now();
    this.lastRxAt = t; this.lastTickAt = t;
    // a ping sent before the suspension would time the suspension, not the network
    this.pings.forget();
    this.ping();
  }

  /** Close the current socket, if any, without reporting it through onClose: the caller has already given up on it. */
  drop(): void {
    const ws = this.ws;
    if (!ws) return;
    this.ws = null;
    this.stopHeartbeat();
    this.stopKeepalive();
    for (const w of this.waiters.splice(0)) { clearTimeout(w.timer); w.rej(new Error('dropped')); }
    try { ws.close(1000, 'bye'); } catch { /* not open yet */ }
  }

  private receive(s: string): void {
    let m: ServerMsg;
    this.lastRxAt = this.now();
    try { m = JSON.parse(s) as ServerMsg; } catch { return; }
    this.rx.total++;
    if (m?.t === 'state') {
      const snap = this.snaps.decode(m as unknown as WireStateMsg);
      // not delivered at all: a consumer only ever sees whole states, and the next keyframe (at most 1 s) recovers. Its events
      // are lost with it, as they would be with the message itself
      if (!snap) { this.rx.undecodable++; return; }
      m = { t: 'state', tick: m.tick, now: m.now, lagMs: m.lagMs, snap, ev: m.ev };
    }
    if (Object.hasOwn(SERVER_TYPES, m?.t)) { this.rx.byType[m.t] = (this.rx.byType[m.t] ?? 0) + 1; this.latest[m.t] = m; }
    if (this.historyCap > 0) { this.received.push(m); if (this.received.length > this.historyCap) { this.received.shift(); this.rx.dropped++; } }
    if (m.t === 'joined') { this.room = m.room; this.me = m.you; this.token = m.token; this.ctlSeq = Math.max(this.ctlSeq, m.ctlSeq); this.actSeq = Math.max(this.actSeq, m.actSeq); }
    if (m.t === 'room') this.room = m.room;
    if (m.t === 'pong') this.pings.pong(m.id, this.lastRxAt);
    if (m.t === 'joined' || (m.t === 'nack' && (m.ref === 'resume' || m.ref === 'join' || m.ref === 'create'))) this.answered = true;
    this.onMessage?.(m);
    for (const w of [...this.waiters]) if (w.pred(m)) { clearTimeout(w.timer); this.waiters.splice(this.waiters.indexOf(w), 1); w.res(m); }
  }

  send(m: ClientMsg | Record<string, unknown>): void { if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(m)); }
  sendRaw(s: string): void { if (this.ws && this.ws.readyState === 1) this.ws.send(s); }

  wait(pred: (m: ServerMsg) => boolean, ms = 10000): Promise<ServerMsg> {
    return new Promise((res, rej) => {
      const w = { pred, res, rej, timer: setTimeout(() => { const i = this.waiters.indexOf(w); if (i >= 0) this.waiters.splice(i, 1); rej(new Error('timeout')); }, ms) };
      this.waiters.push(w);
    });
  }

  /** Send a request and wait for its private reply (joined) or its refusal (a nack for that message type). */
  async request(m: ClientMsg): Promise<ServerMsg> {
    const p = this.wait((x) => x.t === 'joined' || (x.t === 'nack' && x.ref === m.t));
    this.send(m);
    return p;
  }

  /** The reconnect credential for this seat, for the caller to keep for the session (e.g. sessionStorage in the browser). */
  credential(): { room: string; participant: string; token: string } | null {
    return this.room && this.me && this.token ? { room: this.room.id, participant: this.me, token: this.token } : null;
  }

  setHeld(up: boolean, down: boolean): void {
    this.held = { up, down };
    this.send({ t: 'ctl', seq: ++this.ctlSeq, up, down });
  }
  action(type: ActionType): number { const seq = ++this.actSeq; this.send({ t: 'act', seq, type }); return seq; }

  startHeartbeat(ms = HEARTBEAT_MS): void {
    this.stopHeartbeat();
    this.hb = setInterval(() => this.send({ t: 'ctl', seq: ++this.ctlSeq, up: this.held.up, down: this.held.down }), ms);
  }
  stopHeartbeat(): void { if (this.hb) { clearInterval(this.hb); this.hb = null; } }

  close(): void { this.stopHeartbeat(); this.stopKeepalive(); this.ws?.close(1000, 'bye'); }
}
