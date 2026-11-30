// Playtest feedback board (docs/feedback.md): bug reports and feedback sent from the game, listed publicly at /feedback/,
// where anyone can comment and the owner (SLOTRUSH_FEEDBACK_OWNERS, signed in with that game account) can close, reopen or
// hide an issue or a comment. Guests post under a name they type; a signed-in driver posts under their saved display name.
// Only an account named in the owner list ever gets the owner badge: a guest typing the owner's name gets no badge.
// No address, email or other contact detail is stored. Writes are limited per client address (in memory).
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Pool } from 'pg';
import type { Logger } from './log';

export const FEEDBACK_KINDS = ['bug', 'feedback'] as const;
export type FeedbackKind = typeof FEEDBACK_KINDS[number];
export const FEEDBACK_LIMITS = {
  titleMin: 3, titleMax: 100, bodyMax: 2000, commentMax: 2000, nameMax: 24,
  /** context fields the game attaches (build, screen, track...), each a short string */
  contextKeys: ['build', 'screen', 'mode', 'track', 'ua', 'viewport', 'dpr', 'graphics', 'touch', 'online', 'url'] as const,
  contextValueMax: 300,
  /** request body bytes: under Nginx's 8 KB client_max_body_size for /api/ */
  bodyBytes: 7680,
  /** issues listed per page */
  page: 50,
} as const;
/** posts per client address: issues and comments, in a 10-minute window */
export const FEEDBACK_RATE = { issues: 8, comments: 30, windowMs: 10 * 60000 } as const;

export interface Viewer { id: string; username: string; displayName: string; owner: boolean; }
export interface IssueRow {
  id: number; kind: FeedbackKind; title: string; status: 'open' | 'closed'; author: string; owner: boolean; signedIn: boolean;
  comments: number; createdAt: string; updatedAt: string; closedAt: string | null;
}
export interface IssueDetail extends IssueRow { body: string; context: Record<string, string>; hidden: boolean; }
export interface CommentRow {
  id: number; kind: 'comment' | 'closed' | 'reopened'; body: string; author: string; owner: boolean; signedIn: boolean; createdAt: string;
}

type Check<T> = { ok: true; value: T } | { ok: false; error: string };
// eslint-disable-next-line no-control-regex
const CTRL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
/** Trim, drop control characters except newlines and tabs, normalize line endings and cap blank-line runs. */
export function cleanText(s: string): string {
  return s.replace(/\r\n?/g, '\n').replace(CTRL, '').replace(/\n{4,}/g, '\n\n\n').trim();
}
const oneLine = (s: string): string => s.replace(/\s+/g, ' ').replace(CTRL, '').trim();

export function checkTitle(v: unknown): Check<string> {
  if (typeof v !== 'string') return { ok: false, error: 'title required' };
  const s = oneLine(v);
  const n = [...s].length;
  return n < FEEDBACK_LIMITS.titleMin || n > FEEDBACK_LIMITS.titleMax ? { ok: false, error: `title: ${FEEDBACK_LIMITS.titleMin}-${FEEDBACK_LIMITS.titleMax} characters` } : { ok: true, value: s };
}
export function checkBody(v: unknown, max: number, required: boolean): Check<string> {
  if (v === undefined || v === null) return required ? { ok: false, error: 'text required' } : { ok: true, value: '' };
  if (typeof v !== 'string') return { ok: false, error: 'text must be a string' };
  const s = cleanText(v);
  const n = [...s].length;
  if (required && n < 1) return { ok: false, error: 'text required' };
  return n > max ? { ok: false, error: `text: at most ${max} characters` } : { ok: true, value: s };
}
/** A guest's name: optional (\"Playtester\" when blank), one line, at most 24 characters. */
export function checkGuestName(v: unknown): Check<string> {
  if (v === undefined || v === null || v === '') return { ok: true, value: 'Playtester' };
  if (typeof v !== 'string') return { ok: false, error: 'name must be a string' };
  const s = oneLine(v);
  if (!s) return { ok: true, value: 'Playtester' };
  return [...s].length > FEEDBACK_LIMITS.nameMax ? { ok: false, error: `name: at most ${FEEDBACK_LIMITS.nameMax} characters` } : { ok: true, value: s };
}
export function checkContext(v: unknown): Check<Record<string, string>> {
  if (v === undefined || v === null) return { ok: true, value: {} };
  if (typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: 'context must be an object' };
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (!(FEEDBACK_LIMITS.contextKeys as readonly string[]).includes(k)) return { ok: false, error: `context: unknown field ${k.slice(0, 20)}` };
    if (typeof x !== 'string' && typeof x !== 'number' && typeof x !== 'boolean') return { ok: false, error: `context.${k} must be a string` };
    out[k] = oneLine(String(x)).slice(0, FEEDBACK_LIMITS.contextValueMax);
  }
  return { ok: true, value: out };
}
/** `SLOTRUSH_FEEDBACK_OWNERS`: comma-separated game usernames, compared case-insensitively. */
export function parseOwners(raw: string | undefined): string[] {
  const list = (raw ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  for (const u of list) if (!/^[a-z0-9_-]{3,20}$/.test(u)) throw new Error(`SLOTRUSH_FEEDBACK_OWNERS: not a username: ${u}`);
  return list;
}

const iso = (d: Date | null): string | null => d ? d.toISOString() : null;
type DbIssue = {
  id: string; kind: FeedbackKind; title: string; status: 'open' | 'closed'; author_name: string; is_owner: boolean; account_id: string | null;
  comments: string; created_at: Date; updated_at: Date; closed_at: Date | null; body?: string; context?: Record<string, string>; hidden?: boolean;
};
const issueRow = (r: DbIssue): IssueRow => ({
  id: Number(r.id), kind: r.kind, title: r.title, status: r.status, author: r.author_name, owner: r.is_owner, signedIn: r.account_id !== null,
  comments: Number(r.comments), createdAt: iso(r.created_at)!, updatedAt: iso(r.updated_at)!, closedAt: iso(r.closed_at),
});

/** The board's storage. Every method takes already-checked values. */
export class FeedbackStore {
  constructor(private pool: Pool) {}

  async list(status: 'open' | 'closed' | 'all', kind: FeedbackKind | null, before: number | null): Promise<{ issues: IssueRow[]; more: boolean; counts: { open: number; closed: number } }> {
    const lim = FEEDBACK_LIMITS.page;
    const r = await this.pool.query<DbIssue>(
      `SELECT i.id::text, i.kind, i.title, i.status, i.author_name, i.is_owner, i.account_id::text, i.created_at, i.updated_at, i.closed_at,
              (SELECT count(*) FROM feedback_comments c WHERE c.issue_id = i.id AND NOT c.hidden AND c.kind = 'comment')::text AS comments
       FROM feedback_issues i
       WHERE NOT i.hidden AND ($1 = 'all' OR i.status = $1) AND ($2::text IS NULL OR i.kind = $2) AND ($3::bigint IS NULL OR i.id < $3)
       ORDER BY i.id DESC LIMIT $4`, [status, kind, before, lim + 1]);
    const c = await this.pool.query<{ status: string; n: string }>(
      `SELECT status, count(*)::text AS n FROM feedback_issues WHERE NOT hidden AND ($1::text IS NULL OR kind = $1) GROUP BY status`, [kind]);
    const counts = { open: 0, closed: 0 };
    for (const x of c.rows) if (x.status === 'open' || x.status === 'closed') counts[x.status] = Number(x.n);
    return { issues: r.rows.slice(0, lim).map(issueRow), more: r.rows.length > lim, counts };
  }

  /** One issue with its comments; a hidden issue (or comment) is returned only when `includeHidden` (the owner). */
  async get(id: number, includeHidden: boolean): Promise<{ issue: IssueDetail; comments: (CommentRow & { hidden: boolean })[] } | null> {
    const r = await this.pool.query<DbIssue>(
      `SELECT i.id::text, i.kind, i.title, i.status, i.author_name, i.is_owner, i.account_id::text, i.created_at, i.updated_at, i.closed_at,
              i.body, i.context, i.hidden,
              (SELECT count(*) FROM feedback_comments c WHERE c.issue_id = i.id AND NOT c.hidden AND c.kind = 'comment')::text AS comments
       FROM feedback_issues i WHERE i.id = $1 AND ($2 OR NOT i.hidden)`, [id, includeHidden]);
    const row = r.rows[0];
    if (!row) return null;
    const cs = await this.pool.query<{ id: string; kind: CommentRow['kind']; body: string; author_name: string; is_owner: boolean; account_id: string | null; created_at: Date; hidden: boolean }>(
      `SELECT id::text, kind, body, author_name, is_owner, account_id::text, created_at, hidden FROM feedback_comments
       WHERE issue_id = $1 AND ($2 OR NOT hidden) ORDER BY id`, [id, includeHidden]);
    return {
      issue: { ...issueRow(row), body: row.body ?? '', context: row.context ?? {}, hidden: !!row.hidden },
      comments: cs.rows.map((c) => ({ id: Number(c.id), kind: c.kind, body: c.body, author: c.author_name, owner: c.is_owner, signedIn: c.account_id !== null, createdAt: iso(c.created_at)!, hidden: c.hidden })),
    };
  }

  async create(i: { kind: FeedbackKind; title: string; body: string; author: string; accountId: string | null; owner: boolean; context: Record<string, string> }): Promise<number> {
    const r = await this.pool.query<{ id: string }>(
      `INSERT INTO feedback_issues (kind, title, body, author_name, account_id, is_owner, context) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id::text`,
      [i.kind, i.title, i.body, i.author, i.accountId, i.owner, JSON.stringify(i.context)]);
    return Number(r.rows[0].id);
  }

  /** Add a comment (or a status event) and bump the issue's last activity. Null when the issue does not exist or is hidden. */
  async comment(issueId: number, c: { kind: CommentRow['kind']; body: string; author: string; accountId: string | null; owner: boolean }): Promise<CommentRow | null> {
    const r = await this.pool.query<{ id: string; created_at: Date }>(
      `WITH i AS (UPDATE feedback_issues SET updated_at = now() WHERE id = $1 AND NOT hidden RETURNING id)
       INSERT INTO feedback_comments (issue_id, kind, body, author_name, account_id, is_owner) SELECT id, $2, $3, $4, $5, $6 FROM i
       RETURNING id::text, created_at`, [issueId, c.kind, c.body, c.author, c.accountId, c.owner]);
    const row = r.rows[0];
    return row ? { id: Number(row.id), kind: c.kind, body: c.body, author: c.author, owner: c.owner, signedIn: c.accountId !== null, createdAt: iso(row.created_at)! } : null;
  }

  /** Owner: open or close an issue, recording the change in its timeline (with an optional note). False: no such issue. */
  async setStatus(issueId: number, status: 'open' | 'closed', by: { accountId: string; author: string }, note: string): Promise<'changed' | 'same' | 'missing'> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const cur = await c.query<{ status: string }>('SELECT status FROM feedback_issues WHERE id = $1 AND NOT hidden FOR UPDATE', [issueId]);
      if (!cur.rows[0]) { await c.query('ROLLBACK'); return 'missing'; }
      if (cur.rows[0].status === status) { await c.query('ROLLBACK'); return 'same'; }
      await c.query(
        `UPDATE feedback_issues SET status = $2, updated_at = now(), closed_at = CASE WHEN $2 = 'closed' THEN now() ELSE NULL END,
         closed_by = CASE WHEN $2 = 'closed' THEN $3::bigint ELSE NULL END WHERE id = $1`, [issueId, status, by.accountId]);
      await c.query(
        `INSERT INTO feedback_comments (issue_id, kind, body, author_name, account_id, is_owner) VALUES ($1, $2, $3, $4, $5, true)`,
        [issueId, status === 'closed' ? 'closed' : 'reopened', note, by.author, by.accountId]);
      await c.query('COMMIT');
      return 'changed';
    } catch (e) { await c.query('ROLLBACK').catch(() => undefined); throw e; } finally { c.release(); }
  }

  /** Owner: hide (or show again) an issue, or one comment of it. False when there is no such row. */
  async setHidden(issueId: number, commentId: number | null, hidden: boolean): Promise<boolean> {
    const r = commentId === null
      ? await this.pool.query('UPDATE feedback_issues SET hidden = $2 WHERE id = $1', [issueId, hidden])
      : await this.pool.query('UPDATE feedback_comments SET hidden = $3 WHERE id = $2 AND issue_id = $1', [issueId, commentId, hidden]);
    return (r.rowCount ?? 0) > 0;
  }
}

// ------------------------------------------------------------------------------------------------------------ HTTP

/** What the board's HTTP routes need from server/app.ts: its JSON reply, write guard, body reader and session reader. */
export interface FeedbackHttp {
  json(res: ServerResponse, status: number, body: unknown): void;
  /** POST, allowed Origin, JSON content type; answers and returns false otherwise */
  writeGuard(req: IncomingMessage, res: ServerResponse): boolean;
  /** the JSON body with only `allowed` fields (at most `maxBytes`); answers and returns null otherwise */
  readJson(req: IncomingMessage, res: ServerResponse, allowed: readonly string[], maxBytes: number): Promise<Record<string, unknown> | null>;
  /** the signed-in account and its display name; null for a guest; false when the session store failed (already answered) */
  viewer(req: IncomingMessage, res: ServerResponse): Promise<{ id: string; username: string; displayName: string } | null | false>;
  /** the client's rate-limit key (an IPv4 address or an IPv6 /64) */
  limitKey(req: IncomingMessage): string;
}

/** A fixed-window counter per key, as RateWindow in app.ts (kept here so this module stands alone). */
class Window {
  private m = new Map<string, { n: number; until: number }>();
  constructor(private max: number, private ms: number, private now: () => number) {}
  hit(key: string): boolean {
    const now = this.now();
    if (this.m.size > 10000) for (const [k, v] of this.m) if (v.until <= now) this.m.delete(k);
    const f = this.m.get(key);
    if (!f || f.until <= now) { this.m.set(key, { n: 1, until: now + this.ms }); return true; }
    if (f.n >= this.max) return false;
    f.n++;
    return true;
  }
}

export interface FeedbackRoutes { handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<void>; }

export function createFeedbackRoutes(deps: { pool: Pool; owners: readonly string[]; log: Logger; http: FeedbackHttp; now?: () => number }): FeedbackRoutes {
  const { owners, log, http } = deps;
  const store = new FeedbackStore(deps.pool);
  const now = deps.now ?? (() => Date.now());
  const issuesRate = new Window(FEEDBACK_RATE.issues, FEEDBACK_RATE.windowMs, now);
  const commentsRate = new Window(FEEDBACK_RATE.comments, FEEDBACK_RATE.windowMs, now);
  const { json } = http;

  const who = async (req: IncomingMessage, res: ServerResponse): Promise<Viewer | null | false> => {
    const v = await http.viewer(req, res);
    if (!v) return v;
    return { ...v, owner: owners.includes(v.username.toLowerCase()) };
  };
  const viewerOut = (v: Viewer | null) => v ? { signedIn: true, displayName: v.displayName, owner: v.owner } : { signedIn: false, displayName: null, owner: false };
  const idOf = (s: string | undefined): number | null => s && /^[1-9]\d{0,14}$/.test(s) ? Number(s) : null;

  async function handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    // path: '' | '<id>' | '<id>/comments' | '<id>/status' | '<id>/hide' | '<id>/comments/<cid>/hide'
    const query = new URLSearchParams((req.url ?? '').split('?')[1] ?? '');
    const parts = path.split('/').filter(Boolean);
    if (parts.length === 0) {
      if (req.method === 'GET') {
        const v = await who(req, res); if (v === false) return;
        const status = query.get('status') ?? 'open';
        const kind = query.get('kind');
        const before = query.get('before');
        if (!['open', 'closed', 'all'].includes(status) || (kind !== null && !(FEEDBACK_KINDS as readonly string[]).includes(kind)) || (before !== null && idOf(before) === null)) {
          json(res, 400, { error: 'malformed' }); return;
        }
        const list = await store.list(status as 'open' | 'closed' | 'all', kind as FeedbackKind | null, before === null ? null : idOf(before));
        json(res, 200, { ...list, viewer: viewerOut(v) });
        return;
      }
      if (!http.writeGuard(req, res)) return;
      const b = await http.readJson(req, res, ['kind', 'title', 'body', 'name', 'context', 'website'], FEEDBACK_LIMITS.bodyBytes);
      if (!b) return;
      // the honeypot field is hidden from people; a form-filling bot fills it. Answer as if accepted, store nothing.
      if (typeof b.website === 'string' && b.website.trim() !== '') { json(res, 201, { id: 0 }); return; }
      if (!(FEEDBACK_KINDS as readonly unknown[]).includes(b.kind)) { json(res, 400, { error: 'invalid', detail: 'kind: bug or feedback' }); return; }
      const title = checkTitle(b.title), body = checkBody(b.body, FEEDBACK_LIMITS.bodyMax, false), ctx = checkContext(b.context);
      for (const c of [title, body, ctx]) if (!c.ok) { json(res, 400, { error: 'invalid', detail: c.error }); return; }
      const v = await who(req, res); if (v === false) return;
      const name = v ? { ok: true as const, value: v.displayName } : checkGuestName(b.name);
      if (!name.ok) { json(res, 400, { error: 'invalid', detail: name.error }); return; }
      if (!issuesRate.hit(http.limitKey(req))) { json(res, 429, { error: 'rate' }); return; }
      const id = await store.create({
        kind: b.kind as FeedbackKind, title: (title as { value: string }).value, body: (body as { value: string }).value,
        author: name.value, accountId: v ? v.id : null, owner: !!v?.owner, context: (ctx as { value: Record<string, string> }).value,
      });
      log.info('feedback.issue', { id, kind: b.kind, account: v ? v.id : null });
      json(res, 201, { id });
      return;
    }

    const id = idOf(parts[0]);
    if (id === null) { json(res, 404, { error: 'not_found' }); return; }
    if (parts.length === 1) {
      if (req.method !== 'GET') { json(res, 405, { error: 'method' }); return; }
      const v = await who(req, res); if (v === false) return;
      const got = await store.get(id, !!v?.owner);
      if (!got) { json(res, 404, { error: 'not_found' }); return; }
      json(res, 200, { ...got, viewer: viewerOut(v) });
      return;
    }

    if (parts.length === 2 && parts[1] === 'comments') {
      if (!http.writeGuard(req, res)) return;
      const b = await http.readJson(req, res, ['body', 'name', 'website'], FEEDBACK_LIMITS.bodyBytes);
      if (!b) return;
      if (typeof b.website === 'string' && b.website.trim() !== '') { json(res, 201, { comment: null }); return; }
      const body = checkBody(b.body, FEEDBACK_LIMITS.commentMax, true);
      if (!body.ok) { json(res, 400, { error: 'invalid', detail: body.error }); return; }
      const v = await who(req, res); if (v === false) return;
      const name = v ? { ok: true as const, value: v.displayName } : checkGuestName(b.name);
      if (!name.ok) { json(res, 400, { error: 'invalid', detail: name.error }); return; }
      if (!commentsRate.hit(http.limitKey(req))) { json(res, 429, { error: 'rate' }); return; }
      const c = await store.comment(id, { kind: 'comment', body: body.value, author: name.value, accountId: v ? v.id : null, owner: !!v?.owner });
      if (!c) { json(res, 404, { error: 'not_found' }); return; }
      log.info('feedback.comment', { issue: id, comment: c.id, account: v ? v.id : null });
      json(res, 201, { comment: c });
      return;
    }

    // owner-only routes
    const ownerOnly = async (): Promise<Viewer | null> => {
      const v = await who(req, res);
      if (v === false) return null;
      if (!v) { json(res, 401, { error: 'signed_out' }); return null; }
      if (!v.owner) { json(res, 403, { error: 'not_owner' }); return null; }
      return v;
    };
    if (parts.length === 2 && parts[1] === 'status') {
      if (!http.writeGuard(req, res)) return;
      const b = await http.readJson(req, res, ['status', 'note'], FEEDBACK_LIMITS.bodyBytes);
      if (!b) return;
      if (b.status !== 'open' && b.status !== 'closed') { json(res, 400, { error: 'invalid', detail: 'status: open or closed' }); return; }
      const note = checkBody(b.note, FEEDBACK_LIMITS.commentMax, false);
      if (!note.ok) { json(res, 400, { error: 'invalid', detail: note.error }); return; }
      const v = await ownerOnly(); if (!v) return;
      const r = await store.setStatus(id, b.status, { accountId: v.id, author: v.displayName }, note.value);
      if (r === 'missing') { json(res, 404, { error: 'not_found' }); return; }
      log.info('feedback.status', { issue: id, status: b.status, account: v.id, changed: r === 'changed' });
      json(res, 200, { status: b.status, changed: r === 'changed' });
      return;
    }
    const hideComment = parts.length === 4 && parts[1] === 'comments' && parts[3] === 'hide' ? idOf(parts[2]) : null;
    if ((parts.length === 2 && parts[1] === 'hide') || hideComment !== null) {
      if (!http.writeGuard(req, res)) return;
      const b = await http.readJson(req, res, ['hidden'], 256);
      if (!b) return;
      if (typeof b.hidden !== 'boolean') { json(res, 400, { error: 'invalid', detail: 'hidden: true or false' }); return; }
      const v = await ownerOnly(); if (!v) return;
      if (!await store.setHidden(id, hideComment, b.hidden)) { json(res, 404, { error: 'not_found' }); return; }
      log.info('feedback.hide', { issue: id, comment: hideComment, hidden: b.hidden, account: v.id });
      json(res, 200, { hidden: b.hidden });
      return;
    }
    json(res, 404, { error: 'not_found' });
  }

  return { handle };
}
