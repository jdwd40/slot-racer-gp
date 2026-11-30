// Browser side of the playtest feedback board (docs/feedback.md): the same-origin /api/feedback calls, shared by the in-game
// report button (widget.ts) and the public board page (board.ts). The session is the server's HttpOnly cookie; nothing
// secret is kept here. Only the guest's typed name is remembered on this device.
import { t } from '../i18n';

export type Kind = 'bug' | 'feedback';
export type Status = 'open' | 'closed';
export interface Viewer { signedIn: boolean; displayName: string | null; owner: boolean; }
export interface IssueRow {
  id: number; kind: Kind; title: string; status: Status; author: string; owner: boolean; signedIn: boolean;
  comments: number; createdAt: string; updatedAt: string; closedAt: string | null;
}
export interface IssueDetail extends IssueRow { body: string; context: Record<string, string>; hidden: boolean; }
export interface CommentRow {
  id: number; kind: 'comment' | 'closed' | 'reopened'; body: string; author: string; owner: boolean; signedIn: boolean; createdAt: string; hidden?: boolean;
}
export interface IssueList { issues: IssueRow[]; more: boolean; counts: { open: number; closed: number }; viewer: Viewer; }
export interface NewIssue { kind: Kind; title: string; body: string; name?: string; context?: Record<string, string>; website?: string; }

export const LIMITS = { titleMin: 3, titleMax: 100, bodyMax: 2000, nameMax: 24 } as const;

export class ApiError extends Error {
  constructor(public status: number, public code: string, public detail?: string) { super(detail ?? code); }
}

const TIMEOUT_MS = 12000;

async function call<T>(path: string, body?: unknown): Promise<T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  let r: Response;
  try {
    r = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', signal: ctl.signal,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch { throw new ApiError(0, 'unreachable'); } finally { clearTimeout(timer); }
  let data: unknown = null;
  try { data = await r.json(); } catch { /* an HTML error page from the proxy */ }
  if (!r.ok) {
    const d = (data ?? {}) as { error?: string; detail?: string };
    throw new ApiError(r.status, d.error ?? (r.status === 413 ? 'too_large' : 'other'), d.detail);
  }
  return data as T;
}

export const api = {
  list: (status: Status | 'all', kind: Kind | null, before?: number): Promise<IssueList> => {
    const q = new URLSearchParams({ status });
    if (kind) q.set('kind', kind);
    if (before) q.set('before', String(before));
    return call(`/api/feedback?${q}`);
  },
  get: (id: number): Promise<{ issue: IssueDetail; comments: CommentRow[]; viewer: Viewer }> => call(`/api/feedback/${id}`),
  create: (i: NewIssue): Promise<{ id: number }> => call('/api/feedback', i),
  comment: (id: number, body: string, name?: string): Promise<{ comment: CommentRow | null }> => call(`/api/feedback/${id}/comments`, name === undefined ? { body } : { body, name }),
  setStatus: (id: number, status: Status, note = ''): Promise<{ status: Status; changed: boolean }> => call(`/api/feedback/${id}/status`, { status, note }),
  hide: (id: number, hidden: boolean, commentId?: number): Promise<{ hidden: boolean }> =>
    call(commentId === undefined ? `/api/feedback/${id}/hide` : `/api/feedback/${id}/comments/${commentId}/hide`, { hidden }),
  login: (username: string, password: string): Promise<unknown> => call('/api/auth/login', { username, password }),
  logout: (): Promise<unknown> => call('/api/auth/logout', {}),
  /** is the board served? (the server's health lists `feedback: true` once it has the board and a database) */
  // health answers 503 while the database is down; the board needs it, so that reads as "not now"
  available: async (): Promise<boolean> => { try { return (await call<{ feedback?: unknown }>('/api/health')).feedback === true; } catch { return false; } },
  /** the signed-in driver's display name, or null for a guest (or when accounts cannot be reached) */
  me: async (): Promise<string | null> => {
    try { const r = await call<{ account: unknown; profile?: { displayName?: string } | null }>('/api/auth/me'); return r.account ? r.profile?.displayName ?? null : null; } catch { return null; }
  },
};

/** A message for the player for any failure of the calls above. */
export function errorText(e: unknown): string {
  const err = e instanceof ApiError ? e : new ApiError(0, 'other');
  switch (err.code) {
    case 'invalid': return err.detail ? t('fb.err.invalid', { detail: err.detail }) : t('fb.err.other');
    case 'rate': return t('fb.err.rate');
    case 'too_large': return t('fb.err.tooLarge');
    case 'unreachable': return t('fb.err.unreachable');
    case 'not_found': return t('fb.err.notFound');
    case 'signed_out': case 'session_expired': return t('fb.err.signedOut');
    case 'not_owner': return t('fb.err.notOwner');
    case 'invalid_credentials': return t('fb.err.credentials');
    case 'feedback_unavailable': case 'unavailable': case 'accounts_unavailable': return t('fb.err.unavailable');
    default: return t('fb.err.other');
  }
}

const NAME_KEY = 'srgp.feedbackName';
export function savedName(): string { try { return localStorage.getItem(NAME_KEY) ?? ''; } catch { return ''; } }
export function saveName(n: string): void { try { if (n) localStorage.setItem(NAME_KEY, n); else localStorage.removeItem(NAME_KEY); } catch { /* private mode */ } }

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
/** Escaped text with bare http(s) links made clickable (the text is escaped first, so a link can never inject markup). */
export function richText(s: string): string {
  return esc(s).replace(/\bhttps?:\/\/[^\s<]+[^\s<.,;:!?)\]'"]/g, (u) => `<a href="${u}" target="_blank" rel="noopener noreferrer nofollow ugc">${u}</a>`);
}
export function relTime(isoTime: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(isoTime)) / 1000));
  if (s < 60) return t('fb.time.now');
  if (s < 3600) return t('fb.time.min', { n: Math.floor(s / 60) });
  if (s < 86400) return t('fb.time.hour', { n: Math.floor(s / 3600) });
  if (s < 30 * 86400) return t('fb.time.day', { n: Math.floor(s / 86400) });
  return new Date(isoTime).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}
export const kindLabel = (k: Kind): string => (k === 'bug' ? `🐞 ${t('fb.kind.bug')}` : `💡 ${t('fb.kind.feedback')}`);

/** The board's address from any page of this site (the game is built with a relative base). */
export const boardUrl = (id?: number): string => new URL(`./feedback/${id ? `#/${id}` : ''}`, document.baseURI.replace(/feedback\/.*$/, '')).href;
