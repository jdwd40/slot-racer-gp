// One private room: its lobby, its roster and the single authoritative race it owns. The room is pure logic driven by
// `pump(now)`: no sockets, timers or clocks of its own, so tests run whole races in milliseconds with a manual clock.
// Rules and their reasons: docs/online-server.md.
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { DRIVERS, Race, type DriverId, type Input, type RosterEntry, type WireEvent } from '../src/race';
import { isTrackId, trackById, TRACK_IDS } from '../src/track';
import { STEP } from '../src/timing';
import {
  LIMITS, LIVERIES, cleanName, neutral,
  type ChampionshipTag, type ClientMsg, type ErrorCode, type LiveryId, type Mode, type PublicAi, type PublicParticipant,
  type AwardsView, type AwardSync, type PublicRoom, type RoomSettings, type RoomState, type ServerMsg,
} from '../src/net/protocol';
import { SnapEncoder } from '../src/net/snapwire';
import { CHAMP_TRACKS } from '../src/records';
import { DEFAULT_RULES } from '../src/raceRules';
import { DEFAULT_LENGTH, LENGTH_SET, isRaceLengthId, knowsLength, raceLength, type RaceLengthId } from '../src/raceLength';
import { DEFAULT_SETUP, SETUP_IDS, SETUP_SET, carSetup, isSetupId, knowsSetup, type SetupId } from '../src/carSetup';
import { DEBRIEF_VERSION, type DriverDebrief } from '../src/debrief';
import { computeAwards, makeScoring, type Scoring } from './career';
import type { Config } from './config';
import type { Logger } from './log';
import { buildEnvelope, type EnvelopeLap, type EnvelopeParticipant, type ResultEnvelope } from './envelope';
import { ResultConflict, type ResultSink } from './results';

/** A connected client as the room sees it. The WebSocket layer implements it; tests use an in-memory double. */
export interface Peer {
  send(data: string): void;
  close(code: number, reason: string): void;
  readonly bufferedAmount: number;
}

export interface RoomDeps {
  cfg: Config;
  log: Logger;
  sink: ResultSink;
  /** career points policy (server/career.ts); the default is 10/6/4 */
  scoring?: Scoring;
  /** a seed for each new race (tests fix it; the default is cryptographically random) */
  seed?: () => number;
  onClose?: (room: Room) => void;
}

interface Participant {
  id: string; name: string; accountId: string | null;
  slot: number; livery: LiveryId; liveryRequested: LiveryId | null;
  ready: boolean; joinOrder: number;
  /** SHA-256 of the private reconnect token; null once the seat may no longer be resumed */
  tokenHash: Buffer | null;
  peer: Peer | null;
  /** wall time the connection was lost (null while connected) */
  lostAt: number | null;
  held: Input; ctlSeq: number; ctlAt: number; actSeq: number;
  /** left or retired: the seat is no longer this person's to drive and is never reassigned during the race */
  left: boolean;
  /** drives a car in the current race (roster locked at the start) */
  inRace: boolean;
  /**
   * the race-length preset list this seat's page can show (#132: `lengths` on create/join; 0 for a page older than presets,
   * which knows Standard only). Kept for the seat, so a resume never has to repeat it.
   */
  lengths: number;
  /**
   * #133: this seat's own car setup (an allowlisted id: only the seat's own `setup` message or its create/join ever sets it;
   * no numbers), kept through rematches and resumes, and frozen into the race's roster at the start
   */
  setup: SetupId;
  /** the car-setup preset list this seat's page can show (`setups` on create/join; 0 for a page older than setups) */
  setups: number;
}

export interface ModeRules { maxHumans: number; minHumans: number; joinable: boolean; aiFill: 'setting' | 'always' | 'never'; practice: boolean; }
export const MODE_RULES: Record<Mode, ModeRules> = {
  multiplayer: { maxHumans: LIMITS.maxHumans, minHumans: 2, joinable: true, aiFill: 'setting', practice: false },
  solo: { maxHumans: 1, minHumans: 1, joinable: false, aiFill: 'always', practice: false },
  championship: { maxHumans: 1, minHumans: 1, joinable: false, aiFill: 'always', practice: false },
  practice: { maxHumans: 1, minHumans: 1, joinable: false, aiFill: 'never', practice: true },
};

/** AI fill names, by slot: never 'YOU' (DRIVERS[0].name), and always marked as AI. */
const AI_NAMES = ['Gold Flash', 'Red Comet', 'Blue Arrow', 'Green Viper'];
/**
 * Run-on speed once every human is terminal and none of them is still connected (#135): nobody is watching or waiting on wall
 * time, so the AI field is finished faster. While a terminal driver is connected (spectating, or on the standings card) the
 * race keeps wall-clock pace instead, so the remaining cars can be watched at normal speed.
 */
export const RUNON_STEPS = 8;
// The finish window (multiplayer and one-human) and the race time limit come from the race's length preset
// (src/raceLength.ts): Standard's are the 90 s / 120 s / 1200 s every race used before presets (#132).
/**
 * An in-race seat is "away" (#74) when its connection is gone (in the reconnect hold) or when no `ctl` has arrived for longer
 * than this. The second case is the common mobile drop: the socket dies silently and the server only notices on its next ws
 * ping (25 s) or when the client's watchdog reconnects, so the seat still has a peer. The client sends `ctl` at least every
 * HEARTBEAT_MS (250 ms); this sits above LIMITS.inputTimeoutMs (1000 ms, when held pedals go neutral) with a margin for a
 * browser that throttles timers in the background, so a live but briefly slow client is never taken for a lost one. An
 * away car is held where it stopped, out of traffic and exempt from the stopped-on-track rule, until the seat resumes, its
 * first `ctl` arrives, or the hold expires and the car retires (docs/online-server.md, docs/auto-bay.md).
 */
export const LINK_AWAY_MS = 1500;
/**
 * A gap between two pumps of this room longer than this is the server's own stall (GC, an overloaded event loop), not the
 * clients': the room is normally pumped every 10 ms, and controls that arrived during the stall are only read after it. The
 * time beyond this is not counted against any seat's control clock (`ctlAt`), so a server stall never makes every driver
 * away at once, nor brings a silent seat's hold expiry closer. Controls that were already late before the stall still count.
 */
export const PUMP_STALL_MS = 250;

export type JoinOk = { ok: true; participant: string; token: string };
export type Fail = { ok: false; code: ErrorCode; detail?: string };

const hashToken = (t: string): Buffer => createHash('sha256').update(t, 'utf8').digest();

export class Room {
  readonly id = randomUUID();
  readonly createdAt: number;
  readonly mode: Mode;
  readonly rules: ModeRules;
  readonly championship: ChampionshipTag | null;
  settings: RoomSettings;
  state: RoomState = 'lobby';
  rev = 0;
  hostId: string | null = null;
  private parts: Participant[] = [];
  private joins = 0;
  private lastActivity: number;
  /** the latest wall time the room was given (by pump, handle, join...), for work done outside those calls */
  private clock: number;
  private resultsAt = 0;
  /** wall time of the previous pump (null before the first): see PUMP_STALL_MS */
  private lastPumpAt: number | null = null;
  // ---- the current race (state 'race'); everything here is reset on start
  race: Race | null = null;
  raceId: string | null = null;
  private roster: (RosterEntry & { slot: number; livery: LiveryId; accountId: string | null; setup: SetupId })[] = [];
  private baseWall = 0;
  private stepsDone = 0;
  private lagSteps = 0;
  private startedAt = 0;
  private greenAt: number | null = null;
  private laps: EnvelopeLap[] = [];
  private evBuf: WireEvent[] = [];
  /** wall ms between ordinary state broadcasts (1000 / SLOTRUSH_SNAPSHOT_HZ) */
  private snapMs: number;
  /** wall-clock snapshot slot (see publish) of the last state broadcast, and the step it carried */
  private snapSlot = 0;
  private snapTick = -1;
  /** #135: how the race is being stepped: wall-clock pace ('live') or the accelerated AI run-on ('runon'); for logs and tests */
  pace: 'live' | 'runon' = 'live';
  /** this race's snapshot encoder (#67): holds the last broadcast state every member has, which deltas are relative to */
  private enc: SnapEncoder | null = null;
  /** the finalized envelope of the last race (state 'results'); built once per race */
  result: Readonly<ResultEnvelope> | null = null;
  /** the last race's career awards and where their storage stands (sent to every member, replayed on resume) */
  awards: AwardsView | null = null;
  /** every envelope this room produced, in order (one per race) */
  readonly results: Readonly<ResultEnvelope>[] = [];

  constructor(readonly code: string, mode: Mode, settings: Partial<RoomSettings>, championship: ChampionshipTag | null, private deps: RoomDeps, now: number) {
    this.mode = mode;
    this.rules = MODE_RULES[mode];
    this.championship = mode === 'championship' ? championship : null;
    this.createdAt = now; this.lastActivity = now; this.clock = now;
    this.settings = { track: TRACK_IDS[0], aiFill: this.rules.aiFill === 'always', length: DEFAULT_LENGTH, ...DEFAULT_RULES };
    const next = this.nextSettings(settings, true);
    if (typeof next === 'string') throw new Error(next);
    this.settings = next;
    this.snapMs = 1000 / deps.cfg.snapshotHz;
  }

  private get log(): Logger { return this.deps.log; }
  private get cfg(): Config { return this.deps.cfg; }

  /**
   * The settings a request would give the room, or an error detail. Nothing is applied here. `length` (#132) must be an
   * allowlisted preset id; a championship round's length is chosen when its room is created and fixed from then on.
   */
  private nextSettings(s: Partial<RoomSettings>, creating = false): RoomSettings | string {
    if (s.track !== undefined && !isTrackId(s.track)) return 'unknown track';
    if (s.aiFill !== undefined && this.rules.aiFill !== 'setting' && s.aiFill !== (this.rules.aiFill === 'always')) return `aiFill is fixed for ${this.mode}`;
    if (s.length !== undefined && !isRaceLengthId(s.length)) return 'unknown race length';
    const length: RaceLengthId = s.length ?? this.settings.length ?? DEFAULT_LENGTH;
    // #212 the optional rules: each kept until the host changes it, and the same for every car of the next race
    const stopGo = s.stopGo ?? this.settings.stopGo ?? true, fuel = s.fuel ?? this.settings.fuel ?? true;
    // practice never ends on a lap count, so it has no length to choose: it stays the Standard default
    if (this.rules.practice && length !== DEFAULT_LENGTH) return 'practice has no race length';
    if (this.mode === 'championship') {
      // a connected championship round runs on that round's circuit (the local championship calendar)
      const c = this.championship;
      if (!c || c.round > CHAMP_TRACKS.length) return `championship round 1-${CHAMP_TRACKS.length} required`;
      const want = CHAMP_TRACKS[c.round - 1];
      if (s.track !== undefined && s.track !== want) return `round ${c.round} runs on ${want}`;
      if (!creating && length !== this.settings.length) return 'a championship round keeps the length it was created with';
      return { track: want, aiFill: true, length, stopGo, fuel };
    }
    return { track: s.track ?? this.settings.track, aiFill: s.aiFill ?? this.settings.aiFill, length, stopGo, fuel };
  }

  /** The race length this room's next race will have (always set on a current server; Standard if somehow absent). */
  get length(): RaceLengthId { return this.settings.length ?? DEFAULT_LENGTH; }

  // ------------------------------------------------------------------------------------------------ seats
  private active(): Participant[] { return this.parts.filter((p) => !p.left); }
  /**
   * #133: whether a setup may be chosen in this room now: every seated page (and `also`, a joiner's) can show it. A page older
   * than setups knows only Balanced, so while one is seated every car stays Balanced.
   */
  private setupAllowed(id: SetupId, also?: number): boolean { return (also === undefined || knowsSetup(also, id)) && this.active().every((p) => knowsSetup(p.setups, id)); }
  /** The setups a driver may choose here now (PublicRoom.setups) */
  private allowedSetups(): SetupId[] { return SETUP_IDS.filter((id) => this.setupAllowed(id)); }
  participant(id: string): Participant | undefined { return this.parts.find((p) => p.id === id); }
  get humans(): number { return this.active().length; }

  /** The lowest free livery, starting from `want`, else from the slot's own colour; never one another car has. */
  private pickLivery(want: LiveryId | undefined, slot: number, taken: Set<LiveryId>): LiveryId {
    if (want && !taken.has(want)) return want;
    const start = LIVERIES.findIndex((l) => l.color === DRIVERS[slot].color);
    for (let k = 0; k < LIVERIES.length; k++) { const l = LIVERIES[(Math.max(0, start) + k) % LIVERIES.length].id; if (!taken.has(l)) return l; }
    return LIVERIES[0].id;
  }
  private takenLiveries(except?: Participant): Set<LiveryId> { return new Set(this.parts.filter((p) => p !== except && !p.left).map((p) => p.livery)); }

  join(peer: Peer, o: { name: string; livery?: LiveryId; accountId: string | null; lengths?: number; setup?: string; setups?: number }, now: number, creator = false): JoinOk | Fail {
    if (this.state === 'closed') return { ok: false, code: 'not_found' };
    if (!creator && !this.rules.joinable) return { ok: false, code: 'not_found' };
    if (this.state !== 'lobby') return { ok: false, code: 'started', detail: 'the starting roster is locked' };
    // a page that cannot show this room's race length (one older than presets, #132) would count laps to the wrong flag:
    // it is refused (and told to reload) rather than seated. A creator's own page always knows what it asked for
    const lengths = Math.min(LENGTH_SET, o.lengths ?? 0);
    if (!knowsLength(lengths, this.length)) return { ok: false, code: 'bad_settings', detail: `this room races ${raceLength(this.length).laps} laps (${this.length}): reload the page to join` };
    // #133: only an allowlisted setup id; a page that names none races Balanced. A page that cannot show setups (older than
    // them) joins only a room where every car is Balanced, and keeps it that way while it is seated (setupLock)
    if (o.setup !== undefined && !isSetupId(o.setup)) return { ok: false, code: 'bad_settings', detail: 'unknown car setup' };
    const setups = Math.min(SETUP_SET, o.setups ?? 0);
    if (this.active().some((p) => !knowsSetup(setups, p.setup))) return { ok: false, code: 'bad_settings', detail: 'drivers here have chosen car setups: reload the page to join' };
    const want: SetupId = o.setup ?? DEFAULT_SETUP;
    if (!knowsSetup(setups, want)) return { ok: false, code: 'bad_settings', detail: 'unknown car setup' };
    // a setup a seated older page could not show is not given: this driver starts Balanced and sees why (PublicRoom.setups)
    const setup: SetupId = this.setupAllowed(want, setups) ? want : DEFAULT_SETUP;
    if (o.accountId && this.parts.some((p) => p.accountId === o.accountId && !p.left)) return { ok: false, code: 'already_joined', detail: 'resume your existing seat' };
    const used = new Set(this.parts.map((p) => p.slot));
    if (this.humans >= this.rules.maxHumans || used.size >= DRIVERS.length) return { ok: false, code: 'full' };
    const name = cleanName(o.name);
    if (!name) return { ok: false, code: 'malformed', detail: 'name' };
    let slot = 0; while (used.has(slot)) slot++;
    const livery = this.pickLivery(o.livery, slot, this.takenLiveries());
    const token = randomBytes(32).toString('base64url');
    const p: Participant = {
      id: `p_${randomBytes(9).toString('base64url')}`, name, accountId: o.accountId, slot, livery,
      liveryRequested: o.livery && o.livery !== livery ? o.livery : null,
      ready: false, joinOrder: this.joins++, tokenHash: hashToken(token), peer, lostAt: null,
      held: neutral(), ctlSeq: 0, ctlAt: now, actSeq: 0, left: false, inRace: false, lengths, setup, setups,
    };
    this.parts.push(p);
    this.ensureHost();
    this.touch(now);
    this.log.info('room.join', { room: this.id, participant: p.id, slot, guest: !p.accountId, creator });
    this.broadcastRoom(peer);   // the joiner gets the room in its private `joined` reply instead
    return { ok: true, participant: p.id, token };
  }

  /** Reconnect to the same seat. The token is the credential, never the name; a signed-in seat also needs the same account. */
  resume(peer: Peer, participantId: string, token: string, accountId: string | null, now: number): JoinOk | Fail {
    const p = this.participant(participantId);
    if (!p || !p.tokenHash || p.left || this.state === 'closed') return { ok: false, code: 'expired' };
    const h = hashToken(token);
    if (h.length !== p.tokenHash.length || !timingSafeEqual(h, p.tokenHash)) return { ok: false, code: 'forbidden' };
    if (p.accountId && p.accountId !== accountId) return { ok: false, code: 'forbidden' };
    if (p.peer && p.peer !== peer) { this.sendTo(p.peer, { t: 'bye', code: 'superseded' }); p.peer.close(4001, 'superseded'); }
    p.peer = peer; p.lostAt = null; p.held = neutral(); p.ctlAt = now;
    this.ensureHost();
    this.touch(now);
    this.log.info('room.resume', { room: this.id, participant: p.id });
    this.broadcastRoom(peer);
    return { ok: true, participant: p.id, token };
  }

  /** The connection behind a seat closed. Held controls are neutral from this moment; the seat waits out the grace period. */
  disconnect(participantId: string, peer: Peer, now: number): void {
    const p = this.participant(participantId);
    if (!p || p.peer !== peer) return;
    p.peer = null; p.lostAt = now; p.held = neutral();
    this.log.info('room.disconnect', { room: this.id, participant: p.id, state: this.state });
    this.ensureHost();
    this.broadcastRoom();
  }

  /** Leave on purpose: the seat (and its reconnect token) is given up at once. In a race the car retires. */
  leave(participantId: string, now: number): void {
    const p = this.participant(participantId);
    if (!p || p.left) return;
    const peer = p.peer;
    p.peer = null; p.tokenHash = null; p.held = neutral();
    if (peer) { this.sendTo(peer, { t: 'bye', code: 'left' }); peer.close(1000, 'left'); }
    this.log.info('room.leave', { room: this.id, participant: p.id, state: this.state });
    this.dropSeat(p, now);
  }

  /** A seat whose holder is gone for good: retire its car mid-race, or free it before/after a race. */
  private dropSeat(p: Participant, now: number): void {
    p.left = true; p.tokenHash = null; p.lostAt = null;
    if (this.state === 'race' && p.inRace && this.race) {
      if (this.rules.practice) { this.finalize('ended', null, now); }
      else this.race.retire(p.id);
    } else {
      this.parts = this.parts.filter((x) => x !== p);
    }
    this.ensureHost();
    if (!this.active().length && this.state !== 'race') { this.close('empty'); return; }
    this.touch(now);
    this.broadcastRoom();
  }

  /**
   * Room control, deterministically: the current host keeps it while present (and, outside a race, connected); otherwise it
   * passes to the earliest-joined connected participant, else the earliest-joined one still holding a seat. During a race
   * the host has no power the race depends on, so a host disconnect there changes nothing until the race ends.
   */
  private ensureHost(): void {
    const act = this.active();
    const cur = act.find((p) => p.id === this.hostId);
    if (cur && (cur.peer || this.state === 'race')) return;
    const next = [...act].sort((a, b) => a.joinOrder - b.joinOrder);
    const pick = next.find((p) => p.peer) ?? next[0] ?? null;
    if (pick?.id !== this.hostId) {
      if (this.hostId) this.log.info('room.host', { room: this.id, from: this.hostId, to: pick?.id ?? null });
      this.hostId = pick?.id ?? null;
    }
  }

  // ------------------------------------------------------------------------------------------------ messages
  /** One validated message from the connection bound to `participantId`. Returns a refusal to send back, or null. */
  handle(participantId: string, m: ClientMsg, now: number): ServerMsg | null {
    const p = this.participant(participantId);
    this.clock = Math.max(this.clock, now);
    if (!p || p.left || !p.peer) return { t: 'nack', ref: m.t, code: 'not_in_room' };
    const nack = (code: ErrorCode, detail?: string, seq?: number): ServerMsg => ({ t: 'nack', ref: m.t, code, ...(seq !== undefined ? { seq } : {}), ...(detail ? { detail } : {}) });
    const host = this.hostId === p.id;
    switch (m.t) {
      case 'ctl': {
        if (m.driver !== undefined && m.driver !== p.id) return nack('forbidden', 'controls are bound to your own seat', m.seq);
        if (m.seq === p.ctlSeq) return nack('duplicate', undefined, m.seq);
        if (m.seq < p.ctlSeq) return nack('out_of_order', undefined, m.seq);
        if (m.seq > p.ctlSeq + LIMITS.maxSeqJump) return nack('malformed', 'sequence jump', m.seq);
        p.ctlSeq = m.seq; p.ctlAt = now;
        p.held = { up: m.up, down: m.down };
        return null;
      }
      case 'act': {
        if (m.driver !== undefined && m.driver !== p.id) return nack('forbidden', 'actions are bound to your own seat', m.seq);
        if (this.state !== 'race' || !this.race || !p.inRace) return nack('bad_state', undefined, m.seq);
        if (m.seq === p.actSeq) return nack('duplicate', undefined, m.seq);
        if (m.seq < p.actSeq) return nack('out_of_order', undefined, m.seq);
        if (m.seq > p.actSeq + LIMITS.maxSeqJump) return nack('malformed', 'sequence jump', m.seq);
        const r = this.race.act({ driver: p.id, seq: m.seq, type: m.type });
        if (r !== 'queued') return nack(r === 'stale' ? 'stale' : 'forbidden', undefined, m.seq);
        p.actSeq = m.seq;
        return { t: 'ack', seq: m.seq, result: 'queued' };
      }
      case 'ready':
        if (this.state !== 'lobby') return nack('bad_state');
        p.ready = m.ready; this.touch(now); this.broadcastRoom();
        return null;
      case 'setup': {
        // #133: a seat changes only its own setup (the message names no driver), only in the lobby: a race's setups are
        // frozen with its roster at the start, and a rematch's lobby is where the next choice is made
        if (this.state !== 'lobby') return nack('bad_state', 'car setups are chosen in the lobby');
        if (!isSetupId(m.setup)) return nack('bad_settings', 'unknown car setup');
        if (!knowsSetup(p.setups, m.setup)) return nack('bad_settings', 'reload the page to choose that setup');
        if (!this.setupAllowed(m.setup)) return nack('bad_settings', 'a driver\'s page is out of date for car setups: they must reload first');
        if (m.setup !== p.setup) { p.setup = m.setup; p.ready = false; }   // the change clears this driver's own Ready only
        this.touch(now); this.broadcastRoom();
        return null;
      }
      case 'livery': {
        if (this.state !== 'lobby') return nack('bad_state');
        const l = this.pickLivery(m.livery, p.slot, this.takenLiveries(p));
        p.livery = l; p.liveryRequested = l !== m.livery ? m.livery : null;
        this.touch(now); this.broadcastRoom();
        return null;
      }
      case 'settings': {
        if (!host) return nack('forbidden', 'only the room host changes settings');
        // settings are the lobby's (and the results screen's, before a rematch): a race's length and circuit are frozen at its start
        if (this.state !== 'lobby' && this.state !== 'results') return nack('bad_state');
        const next = this.nextSettings(m.settings);
        if (typeof next === 'string') return nack('bad_settings', next);
        // every seated page must be able to show the race length (#132): one older than presets keeps the room on Standard
        if (this.active().some((x) => !knowsLength(x.lengths, next.length!))) return nack('bad_settings', 'a driver\'s page is out of date for that race length: they must reload first');
        this.settings = next;
        for (const x of this.parts) if (x !== p) x.ready = false;   // the race changed: everyone confirms again
        this.touch(now); this.broadcastRoom();
        return null;
      }
      case 'start': {
        if (!host) return nack('forbidden', 'only the room host starts the race');
        if (this.state !== 'lobby') return nack('bad_state');
        const act = this.active();
        if (act.length < this.rules.minHumans) return nack('not_ready', `needs ${this.rules.minHumans} drivers`);
        if (act.some((x) => !x.peer)) return nack('not_ready', 'a driver is disconnected');
        if (act.some((x) => x !== p && !x.ready)) return nack('not_ready', 'every driver must be ready');
        p.ready = true;
        this.startRace(now);
        return null;
      }
      case 'rematch':
        if (!host) return nack('forbidden', 'only the room host calls a rematch');
        if (this.state !== 'results') return nack('bad_state');
        this.state = 'lobby'; this.race = null; this.enc = null; this.raceId = null; this.result = null; this.awards = null; this.roster = [];
        for (const x of this.parts) { x.ready = false; x.inRace = false; }
        this.touch(now); this.broadcastRoom();
        return null;
      case 'leave':
        this.leave(p.id, now);
        return null;
      default:
        return nack('bad_state');
    }
  }

  // ------------------------------------------------------------------------------------------------ the race
  private startRace(now: number): void {
    const act = this.active().sort((a, b) => a.slot - b.slot);
    const taken = new Set(act.map((p) => p.livery));
    // each seat's own setup (#133) is frozen into the roster here: nothing a client sends during the race can change it
    this.roster = act.map((p) => ({ id: p.id, control: 'human' as const, slot: p.slot, name: p.name, color: liveryColor(p.livery), livery: p.livery, accountId: p.accountId, setup: p.setup }));
    if (this.settings.aiFill) {
      for (let slot = 0; slot < DRIVERS.length; slot++) {
        if (this.roster.some((e) => e.slot === slot)) continue;
        const livery = this.pickLivery(undefined, slot, taken); taken.add(livery);
        // the AI field carries an explicit setup: Balanced (AI_SETUP), its personality is the race core's own and separate
        this.roster.push({ id: `ai_${slot}`, control: 'ai', slot, name: `${AI_NAMES[slot]} (AI)`, color: liveryColor(livery), livery, accountId: null, setup: AI_SETUP });
      }
    }
    const humans = act.length;
    const seed = this.deps.seed ? this.deps.seed() : randomInt(1, 2 ** 31);
    // the lap target is the race's own, frozen here (#132): settings cannot change until the race has its result
    const len = raceLength(this.length);
    this.race = new Race({
      track: trackById(this.settings.track),
      roster: this.roster.map(({ id, control, slot, name, color, setup }) => ({ id, control, slot, name, color, setup })),
      seed, practice: this.rules.practice, runOn: 'live', length: len.id, rules: { stopGo: this.settings.stopGo, fuel: this.settings.fuel },
      finishWindow: humans > 1 ? len.finishWindowS : len.soloFinishWindowS, timeLimit: len.timeLimitS,
    });
    this.raceId = randomUUID();
    this.enc = new SnapEncoder(this.raceId);
    // the control clock starts with the race: no controls are sent in the lobby, so lobby time is never silence (#74)
    for (const p of this.parts) { p.inRace = !p.left; p.held = neutral(); p.ready = false; p.ctlAt = now; }
    this.state = 'race';
    this.baseWall = now; this.stepsDone = 0; this.lagSteps = 0; this.startedAt = now; this.greenAt = null;
    this.laps = []; this.evBuf = []; this.result = null; this.snapSlot = 0; this.snapTick = -1; this.pace = 'live';
    this.log.info('race.start', { room: this.id, race: this.raceId, track: this.settings.track, length: len.id, stopGo: this.settings.stopGo, fuel: this.settings.fuel, mode: this.mode, humans, ai: this.roster.length - humans });
    this.touch(now);
    this.broadcastRoom();
    this.broadcastState(now);
  }

  /** Advance this room to wall time `now`: seat timers, idle limits and the race. Called by the manager's tick loop. */
  pump(now: number): void {
    if (this.state === 'closed') return;
    this.clock = Math.max(this.clock, now);
    // a server stall is not a client's silence (PUMP_STALL_MS): only staleness that built up while the room was pumped counts
    if (this.lastPumpAt !== null) {
      const late = now - this.lastPumpAt - PUMP_STALL_MS;
      if (late > 0) for (const p of this.parts) if (p.peer) p.ctlAt = Math.min(now, p.ctlAt + late);
    }
    this.lastPumpAt = now;
    this.timers(now);
    if (this.state === 'race' && this.race) this.stepRace(now);
  }

  private timers(now: number): void {
    for (const p of [...this.parts]) {
      if (p.peer && (p.held.up || p.held.down) && now - p.ctlAt > this.cfg.inputTimeoutMs) {
        p.held = neutral();   // stale controls: a frozen client never keeps a pedal down
        this.log.debug('room.input_timeout', { room: this.id, participant: p.id });
      }
      if (!p.left && !p.peer && p.lostAt !== null && now - p.lostAt > this.cfg.graceS * 1000) {
        this.log.info('room.grace_expired', { room: this.id, participant: p.id, state: this.state });
        this.dropSeat(p, now);
        if (this.state === 'closed') return;
      }
      // a half-open link (#74): the socket is still there but the race has had no controls from it for the whole reconnect
      // grace. Its car has been held as away all that time; the hold window is the same as for a closed socket, so it ends
      // the same way: the socket is closed (the page, if it is alive at all, reconnects and is told its seat expired) and the
      // seat is dropped, which retires the car (DNF retired, DQ on a latched breach) and parks it. Only a car still racing:
      // a finished car affects nobody, and its driver (say, a tab left hidden while slower cars finish, whose timers the
      // browser throttles to once a minute) must still get the result and the rematch
      else if (!p.left && p.peer && p.inRace && this.state === 'race' && this.stillRacing(p) && now - p.ctlAt > this.cfg.graceS * 1000) {
        this.log.info('room.grace_expired', { room: this.id, participant: p.id, state: this.state, silent: true });
        const peer = p.peer;
        p.peer = null; p.held = neutral();
        try { peer.close(4000, 'no controls'); } catch { /* already closing */ }
        this.dropSeat(p, now);
        if ((this.state as RoomState) === 'closed') return;   // (dropSeat may close the room)
      }
    }
    if (now - this.createdAt > this.cfg.roomMaxS * 1000) { this.abortAndClose('lifetime', now); return; }
    if (this.state === 'lobby' && now - this.lastActivity > this.cfg.lobbyIdleS * 1000) { this.close('idle'); return; }
    if (this.state === 'results' && now - this.resultsAt > this.cfg.resultsIdleS * 1000) this.close('idle');
  }

  /**
   * #135: whether a driver of this race may be watching it: an in-race seat that was not given up and still has a connection
   * (a terminal driver on the spectator view or the standings card, or a driver still racing). A seat in its reconnect hold
   * has no connection, so it does not count until it resumes; one that left never does.
   */
  private watched(): boolean { return this.parts.some((p) => p.inRace && !p.left && p.peer !== null); }

  /** This seat's car is still racing: running, not finished, not retired. */
  private stillRacing(p: Participant): boolean {
    const c = this.race?.car(p.id);
    return !!c && c.status === 'running' && !c.finished && !c.retire;
  }

  /** Whether this in-race seat's driver is away at `now` (LINK_AWAY_MS): decided here, from the server's own clock, never by a client. */
  private away(p: Participant, now: number): boolean {
    return p.inRace && !p.left && (!p.peer || now - p.ctlAt > LINK_AWAY_MS);
  }

  /**
   * The race step's input per seat. An away seat gets neutral pedals plus `away` (#74), so the race core holds its car out of
   * traffic: it is part of the input, so a replay of the same inputs gives the same race. A seat given up (left/retired) is
   * omitted, which is neutral.
   */
  private inputs(now: number): Record<DriverId, Input> {
    const out: Record<DriverId, Input> = Object.create(null) as Record<DriverId, Input>;
    for (const p of this.parts) {
      if (!p.inRace || p.left) continue;
      out[p.id] = this.away(p, now) ? { up: false, down: false, away: true } : p.held;
    }
    return out;
  }

  /** Whether the race is holding this seat's car for a reconnect (#74); false outside a race. For tests and diagnostics. */
  isAway(participantId: string, now = this.clock): boolean {
    const p = this.participant(participantId);
    return !!p && this.state === 'race' && this.away(p, now);
  }

  /**
   * Timing policy (docs/online-server.md): race time advances in fixed STEP steps owed by elapsed wall time, at most
   * maxCatchUpSteps per tick. Time the server could not simulate yet is a backlog, never dropped: it is caught up on later
   * ticks (every car alike, so the race stays fair). A backlog above overloadAbortMs aborts the race with no result rather
   * than skipping race time or inventing one. Once every human is terminal and none of them is connected any more (#135:
   * nobody can be watching), the AI run-on goes at RUNON_STEPS per tick. Switching between the two never skips or repeats a
   * step: the run-on re-anchors the wall clock to the steps done after every tick, so going back to wall-clock pace owes
   * only the time since then (no burst), and either way the snapshots keep to their wall-clock slots (publish).
   */
  private stepRace(now: number): void {
    const race = this.race!;
    const scale = this.cfg.timeScale;
    const pace = race.humansDoneT >= 0 && !this.watched() ? 'runon' : 'live';
    if (pace !== this.pace) {
      this.log.info('race.pace', { room: this.id, race: this.raceId, pace, raceT: round3(race.raceTime) });
      this.pace = pace;
    }
    if (pace === 'runon') {
      for (let i = 0; i < RUNON_STEPS && this.state === 'race'; i++) this.stepOnce(now);
      if (this.state !== 'race') return;
      this.baseWall = now - (this.stepsDone * STEP * 1000) / scale;
      this.lagSteps = 0;
      this.publish(now);
      return;
    }
    const owed = Math.floor(((now - this.baseWall) * scale) / 1000 / STEP + 1e-9) - this.stepsDone;
    const n = Math.max(0, Math.min(owed, this.cfg.maxCatchUpSteps));
    for (let i = 0; i < n && this.state === 'race'; i++) this.stepOnce(now);
    if (this.state !== 'race') return;
    this.lagSteps = Math.max(0, owed - n);
    if (this.lagMs > this.cfg.overloadAbortMs) {
      this.log.warn('race.overload_abort', { room: this.id, race: this.raceId, lagMs: Math.round(this.lagMs) });
      this.finalize('aborted', 'overload', now);
      return;
    }
    this.publish(now);
  }

  /**
   * Ordinary state broadcasts follow wall time, never simulation progress (#49): the AI run-on (RUNON_STEPS per tick) and a
   * catch-up (up to maxCatchUpSteps per tick) run many steps per tick, and one snapshot per N steps would multiply the
   * traffic with them (264/s instead of 20/s during the run-on, enough to close finishers on slow links as 4008 slow).
   * Wall time since the race started is cut into slots of 1000/snapshotHz ms (in timeScale-scaled time, which is wall time
   * in production); at most one state goes out per slot, after the tick's steps, carrying the latest state and every
   * event since the last one (coalesced, in order). So in any wall interval of W ms there are at most floor(W*Hz/1000) + 1
   * ordinary states, besides the race-start state, the final state flushed with the classification and a resume's state.
   * A slot with no new step sends nothing (the client would drop a repeated tick as stale).
   */
  private publish(now: number): void {
    const slot = Math.floor(((now - this.startedAt) * this.cfg.timeScale) / this.snapMs + 1e-9);
    if (slot <= this.snapSlot || this.stepsDone <= this.snapTick) return;
    this.snapSlot = slot;
    this.broadcastState(now);
  }
  get lagMs(): number { return (this.lagSteps * STEP * 1000) / this.cfg.timeScale; }

  private stepOnce(now: number): void {
    const race = this.race!;
    race.update(STEP, this.inputs(now));
    this.stepsDone++;
    for (const e of race.drainEvents()) {
      this.evBuf.push(e);
      if (e.type === 'go') this.greenAt = now;
      if (e.type === 'lap') this.laps.push({ driver: e.car, lap: e.lapsDone, time: e.time, valid: e.valid, raceT: round3(race.raceTime) });
    }
    // a hard bound for safety only: a state (which empties it) goes out every snapshot slot, at most a few hundred steps
    if (this.evBuf.length > 256) this.evBuf.splice(0, this.evBuf.length - 256);
    // practice has no classification: the only way it closes on its own is the race-time limit, and that is still a
    // laps-only session end (never a DNF "timeout" result)
    // the final state goes out at once, whatever the slot, so the classification never waits on the snapshot rate
    if (race.final) { this.broadcastState(now); this.finalize(this.rules.practice ? 'ended' : 'completed', null, now); }
  }

  /** Build this race's one result envelope, hand it to the sink once, and move the room to results. */
  private finalize(outcome: 'completed' | 'aborted' | 'ended', reason: string | null, now: number): void {
    if (this.state !== 'race' || !this.race || this.result) return;
    const race = this.race;
    const participants: EnvelopeParticipant[] = this.roster.map((e) => {
      const c = race.car(e.id)!;
      // the setup recorded is the car's own in the race (fixed at its start), with its tuning (#133)
      return { id: e.id, control: e.control, slot: e.slot, num: c.num, bay: c.bayHome, name: e.name ?? c.name, livery: e.livery, accountId: e.accountId, setup: c.setup.id, tuning: c.setup.tuning };
    });
    const env = buildEnvelope({
      raceId: this.raceId!, roomId: this.id, mode: this.mode, championship: this.championship, outcome, abortReason: reason,
      // the length recorded is the race's own (fixed at its start), never a setting read afterwards
      trackId: this.settings.track, settings: { ...this.settings, length: race.length.id }, participants,
      classification: outcome === 'completed' && race.final ? [...race.final] : null,
      laps: this.laps,
      // #134: each human's own debrief, frozen at that driver's terminal result (a completed race only: every car is terminal)
      ...(outcome === 'completed' ? { debrief: { v: DEBRIEF_VERSION, drivers: this.roster.filter((e) => e.control === 'human').map((e) => race.debrief(e.id)).filter((d): d is DriverDebrief => d !== null) } } : {}),
      times: {
        roomCreatedAt: iso(this.createdAt), startedAt: iso(this.startedAt), greenAt: this.greenAt === null ? null : iso(this.greenAt),
        finishedAt: iso(now), raceTimeS: round3(race.raceTime), ticks: this.stepsDone,
      },
    });
    this.result = env;
    this.results.push(env);
    this.state = 'results'; this.resultsAt = now;
    this.log.info('race.final', { room: this.id, race: env.raceId, outcome, reason, digest: env.digest });
    this.consume(env);
    // seats given up during the race are freed now; the rest stay for a rematch
    this.parts = this.parts.filter((p) => !p.left);
    for (const p of this.parts) { p.inRace = false; p.ready = false; p.held = neutral(); }
    this.ensureHost();
    this.broadcast({ t: 'result', envelope: env });
    this.broadcast({ t: 'awards', awards: this.awards! });
    if (!this.active().length) { this.close('empty'); return; }
    this.broadcastRoom();
  }

  /**
   * Hand the envelope to storage once. The awards shown are computed from the same envelope by the same function storage
   * uses, with the same policy (passed along, so a later replay stores what was shown); `sync` says whether it is stored
   * yet. A storage failure the sink wrote to disk is 'pending'; one it could only hold in memory is 'unsaved'. Both are
   * settled later through `settled`. An unexpected sink error is never reported as safe.
   */
  private consume(env: Readonly<ResultEnvelope>): void {
    const scoring = this.deps.scoring ?? DEFAULT_SCORING;
    this.awards = { ...computeAwards(env, scoring).view, sync: 'saving' };
    this.deps.sink.consume(env, scoring).then(
      (r) => { this.log.info('result.consumed', { race: env.raceId, result: r }); this.settled(env.raceId, r === 'queued' ? 'pending' : r === 'unsaved' ? 'unsaved' : 'saved'); },
      (err: unknown) => {
        this.log.error('result.consume_failed', { race: env.raceId, error: String(err) });
        this.settled(env.raceId, err instanceof ResultConflict ? 'failed' : 'unsaved');
      },
    );
  }

  /** Storage of this room's last result has moved on (stored, queued, or stored later from the queue): tell every member. */
  settled(raceId: string, sync: AwardSync): void {
    if (!this.awards || this.awards.raceId !== raceId || this.awards.sync === sync || this.awards.sync === 'saved') return;
    this.awards = { ...this.awards, sync };
    if (this.state !== 'closed') this.broadcast({ t: 'awards', awards: this.awards });
  }

  /** Stop the race (if any) without a result, then close: used for room lifetime, overload and server shutdown. */
  abortAndClose(reason: string, now: number): void {
    if (this.state === 'race') this.finalize('aborted', reason, now);
    this.close(reason);
  }

  close(reason: string): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.log.info('room.close', { room: this.id, reason });
    for (const p of this.parts) if (p.peer) { this.sendTo(p.peer, { t: 'bye', code: reason === 'shutdown' ? 'shutdown' : 'closed', detail: reason }); p.peer.close(reason === 'shutdown' ? 1012 : 1000, reason); p.peer = null; }
    this.race = null; this.enc = null;
    this.deps.onClose?.(this);
  }

  // ------------------------------------------------------------------------------------------------ output
  private touch(now: number): void { this.lastActivity = now; this.clock = Math.max(this.clock, now); this.rev++; }

  publicRoom(): PublicRoom {
    const ai: PublicAi[] = [];
    if (this.state === 'race' || this.state === 'results') {
      for (const e of this.roster) if (e.control === 'ai') ai.push({ id: e.id, name: e.name!, slot: e.slot, num: DRIVERS[e.slot].num, bay: e.slot, livery: e.livery, color: liveryColor(e.livery), ai: true, ...setupView(e.setup) });
    } else if (this.settings.aiFill) {
      const taken = this.takenLiveries();
      const used = new Set(this.active().map((p) => p.slot));
      for (let slot = 0; slot < DRIVERS.length; slot++) {
        if (used.has(slot)) continue;
        const livery = this.pickLivery(undefined, slot, taken); taken.add(livery);
        ai.push({ id: `ai_${slot}`, name: `${AI_NAMES[slot]} (AI)`, slot, num: DRIVERS[slot].num, bay: slot, livery, color: liveryColor(livery), ai: true, ...setupView(AI_SETUP) });
      }
    }
    return {
      id: this.id, code: this.code, mode: this.mode, state: this.state, rev: this.rev, hostId: this.hostId,
      settings: { ...this.settings }, championship: this.championship,
      participants: this.parts.map((p): PublicParticipant => ({
        id: p.id, name: p.name, slot: p.slot, num: DRIVERS[p.slot].num, bay: p.slot, livery: p.livery, color: liveryColor(p.livery),
        liveryRequested: p.liveryRequested, ready: p.ready, connected: !!p.peer, host: p.id === this.hostId, guest: !p.accountId,
        joinOrder: p.joinOrder, left: p.left,
        // during a race (and on its results) the frozen roster's setup is shown, which is the seat's own then anyway
        ...setupView(this.roster.find((e) => e.id === p.id)?.setup ?? p.setup),
      })),
      ai, raceId: this.raceId, maxHumans: this.rules.maxHumans, minHumans: this.rules.minHumans, graceS: this.cfg.graceS,
      setups: this.allowedSetups(),
    };
  }

  /** The private join reply: the only message that ever carries the reconnect token, sent to that connection alone. */
  joinedMsg(participantId: string, token: string, resumed: boolean): ServerMsg {
    const p = this.participant(participantId)!;
    return { t: 'joined', room: this.publicRoom(), you: p.id, token, ctlSeq: p.ctlSeq, actSeq: p.actSeq, resumed };
  }

  /**
   * Race state for one late (re)joiner, so a resumed client is current at once: a keyframe with the static car fields. It is
   * the last broadcast state (at most one snapshot slot old), not the live race, because the broadcasts that follow are
   * deltas from that state: from the next one on, this socket gets the same bytes as everyone else and needs no catching up.
   * Its events are those already sent; the next broadcast carries every event since. Before any broadcast (never in
   * practice: the race start broadcasts at once) a stand-alone keyframe of the live race is sent instead, leaving the
   * room's encoder untouched, and the next broadcast is a keyframe anyway.
   */
  stateMsg(now: number): string | null {
    if (!this.race) return null;
    const r = this.enc?.resume() ?? { tick: this.stepsDone, frame: new SnapEncoder(this.raceId ?? '').next(this.race.snapshot(), this.stepsDone, 0) };
    return JSON.stringify({ t: 'state', tick: r.tick, now, lagMs: Math.round(this.lagMs), ev: [], ...r.frame } satisfies ServerMsg);
  }

  private broadcastRoom(except?: Peer): void { if (this.state !== 'closed') this.broadcast({ t: 'room', room: this.publicRoom() }, except); }

  private broadcastState(now: number): void {
    if (!this.race) return;
    // the keyframe interval runs on the same scaled race wall clock as the snapshot slots (publish)
    const frame = this.enc!.next(this.race.snapshot(), this.stepsDone, (now - this.startedAt) * this.cfg.timeScale);
    const msg: ServerMsg = { t: 'state', tick: this.stepsDone, now, lagMs: Math.round(this.lagMs), ev: this.evBuf, ...frame };
    this.evBuf = []; this.snapTick = this.stepsDone;
    this.broadcast(msg);
  }

  /**
   * Every member gets the same bytes, so every client sees identical decisions. A socket too slow to take them is closed in
   * the loop, but its seat is disconnected only once every other member has had this message (#189): disconnecting
   * broadcasts a room update of its own, which sent mid-loop reached the members after the slow one before this message,
   * so they saw the two updates in the opposite order to the members before it (and kept the stale roster as the last).
   */
  private broadcast(m: ServerMsg, except?: Peer): void {
    const s = JSON.stringify(m);
    const dropped: [Participant, Peer][] = [];
    for (const p of this.parts) {
      const peer = p.peer;
      if (peer && peer !== except && !this.sendRaw(p, peer, s)) dropped.push([p, peer]);
    }
    for (const [p, peer] of dropped) this.disconnect(p.id, peer, this.clock);
  }
  private sendTo(peer: Peer, m: ServerMsg): void { try { peer.send(JSON.stringify(m)); } catch { /* closing */ } }

  /**
   * Bounded send queue: a socket that cannot keep up is dropped (and may reconnect) instead of buffering without limit.
   * Returns false for a socket it closed as slow; the caller disconnects that seat after its broadcast (see broadcast).
   */
  private sendRaw(p: Participant, peer: Peer, s: string): boolean {
    if (peer.bufferedAmount > this.cfg.sendBufferMax) {
      this.log.warn('room.slow_client', { room: this.id, participant: p.id, buffered: peer.bufferedAmount });
      peer.close(4008, 'slow');
      return false;
    }
    try { peer.send(s); } catch { /* the close handler disconnects the seat */ }
    return true;
  }
}

const DEFAULT_SCORING = makeScoring();
/** The AI field's setup (#133): explicit in its roster, Balanced, the handling it always had */
export const AI_SETUP: SetupId = DEFAULT_SETUP;
const setupView = (id: SetupId): { setup: SetupId; tuning: number } => ({ setup: id, tuning: carSetup(id).tuning });
export function liveryColor(id: LiveryId): number { return LIVERIES.find((l) => l.id === id)!.color; }
const iso = (ms: number): string => new Date(ms).toISOString();
const round3 = (x: number): number => Math.round(x * 1000) / 1000;
