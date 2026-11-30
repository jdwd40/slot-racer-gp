// The playtest feedback board over HTTP against a real PostgreSQL (its own schema): posting as a guest and as a driver,
// comments, owner-only close/reopen/hide, input limits, the Origin guard and the per-address rate limit.
// Local: `npm run test:db`; CI: the postgres:17 service container. Skipped when SLOTRUSH_TEST_DATABASE_URL is not set.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { createApp, type App } from '../../server/app';
import { testConfig, type Config } from '../../server/config';
import { memoryLogger } from '../../server/log';
import { migrate } from '../../server/migrations';
import { FEEDBACK_RATE } from '../../server/feedback';
import { MemoryResultSink } from '../../server/results';
import { RoomManager } from '../../server/rooms';

const URL = process.env.SLOTRUSH_TEST_DATABASE_URL;
const ORIGIN = 'http://localhost:5173';
const SCHEMA = 't_feedback';
const SECRET = 'test-session-secret-0123456789abcdef';

describe.skipIf(!URL)('PostgreSQL: playtest feedback board', () => {
  let pool: pg.Pool;
  let app: App;
  let mgr: RoomManager;
  let base = '';
  let cfg: Config;
  let ipN = 0;
  let ip = '10.9.0.1';
  const fresh = (): void => { ip = `10.9.${Math.floor(++ipN / 250)}.${(ipN % 250) + 1}`; };

  beforeAll(async () => {
    const admin = new pg.Pool({ connectionString: URL, max: 1 });
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}`);
    await admin.end();
    pool = new pg.Pool({ connectionString: URL, max: 3, options: `-c search_path=${SCHEMA}` });
    await migrate(pool);
    cfg = testConfig({ port: 0, databaseUrl: URL!, sessionSecret: SECRET, cookieSecure: false, feedbackOwners: ['boss'] });
    mgr = new RoomManager({ cfg, log: memoryLogger(), sink: new MemoryResultSink() });
    app = createApp({ cfg, log: memoryLogger(), manager: mgr, pool });
    base = `http://127.0.0.1:${(await app.listen()).port}`;
  });
  afterAll(async () => { mgr?.shutdown('shutdown'); await app?.close(); await pool?.end(); });

  const req = (path: string, init: { body?: unknown; cookie?: string; origin?: string | null } = {}) =>
    fetch(`${base}${path}`, {
      method: init.body === undefined ? 'GET' : 'POST',
      headers: { ...(init.origin === null ? {} : { origin: init.origin ?? ORIGIN }), 'content-type': 'application/json', 'x-real-ip': ip, ...(init.cookie ? { cookie: init.cookie } : {}) },
      body: init.body === undefined ? undefined : typeof init.body === 'string' ? init.body : JSON.stringify(init.body),
    });
  const cookieOf = (r: Response): string => (r.headers.getSetCookie()[0] ?? '').split(';')[0];
  const register = async (username: string, displayName?: string): Promise<string> => {
    fresh();
    const r = await req('/api/auth/register', { body: { username, password: `${username} password 1`, ...(displayName ? { displayName } : {}) } });
    expect(r.status).toBe(201);
    return cookieOf(r);
  };
  const post = async (body: Record<string, unknown>, cookie?: string): Promise<Response> => req('/api/feedback', { body, cookie });

  it('health lists the board; a guest posts a bug with context and it is public', async () => {
    expect(await (await req('/api/health')).json()).toMatchObject({ feedback: true });
    fresh();
    const r = await post({ kind: 'bug', title: '  Car clips the barrier ', body: 'At the hairpin.\nEvery lap.', name: 'Sam', context: { screen: 'pause', track: 'clubman', dpr: 2 } });
    expect(r.status).toBe(201);
    const { id } = (await r.json()) as { id: number };
    expect(id).toBeGreaterThan(0);
    const list = (await (await req('/api/feedback')).json()) as { issues: { id: number; title: string; author: string; owner: boolean; signedIn: boolean; comments: number }[]; counts: { open: number }; viewer: { signedIn: boolean } };
    expect(list.issues[0]).toMatchObject({ id, title: 'Car clips the barrier', author: 'Sam', owner: false, signedIn: false, comments: 0 });
    expect(list.counts.open).toBe(1);
    expect(list.viewer.signedIn).toBe(false);
    const one = (await (await req(`/api/feedback/${id}`)).json()) as { issue: { body: string; context: Record<string, string>; status: string } };
    expect(one.issue).toMatchObject({ body: 'At the hairpin.\nEvery lap.', context: { screen: 'pause', track: 'clubman', dpr: '2' }, status: 'open' });
  });

  it('refuses bad input, unknown fields, other origins and wrong methods', async () => {
    fresh();
    expect((await post({ kind: 'rant', title: 'Hello there' })).status).toBe(400);
    expect((await post({ kind: 'bug', title: 'no' })).status).toBe(400);
    expect((await post({ kind: 'bug', title: 'Fine title', accountId: '1' })).status).toBe(400);
    expect((await post({ kind: 'bug', title: 'Fine title', context: { secret: 'x' } })).status).toBe(400);
    expect((await post({ kind: 'bug', title: 'Fine title', body: 'x'.repeat(2001) })).status).toBe(400);
    expect((await req('/api/feedback', { body: { kind: 'bug', title: 'Fine title' }, origin: 'https://evil.example' })).status).toBe(403);
    expect((await req('/api/feedback', { body: { kind: 'bug', title: 'Fine title' }, origin: null })).status).toBe(403);
    expect((await req('/api/feedback?status=nope')).status).toBe(400);
    expect((await req('/api/feedback/abc')).status).toBe(404);
    expect((await req('/api/feedback/999999')).status).toBe(404);
  });

  it('a honeypot post is answered but never stored', async () => {
    fresh();
    const before = Number((await pool.query('SELECT count(*) FROM feedback_issues')).rows[0].count);
    const r = await post({ kind: 'feedback', title: 'Cheap watches', website: 'http://spam.example' });
    expect(r.status).toBe(201);
    expect(Number((await pool.query('SELECT count(*) FROM feedback_issues')).rows[0].count)).toBe(before);
  });

  it('a signed-in driver posts under the profile name; a guest typing the owner name gets no badge', async () => {
    const c = await register('driver1', 'Speedy');
    const r = await post({ kind: 'feedback', title: 'More tracks please', name: 'ignored' }, c);
    expect(r.status).toBe(201);
    const { id } = (await r.json()) as { id: number };
    const one = (await (await req(`/api/feedback/${id}`, { cookie: c })).json()) as { issue: { author: string; signedIn: boolean; owner: boolean }; viewer: { signedIn: boolean; displayName: string; owner: boolean } };
    expect(one.issue).toMatchObject({ author: 'Speedy', signedIn: true, owner: false });
    expect(one.viewer).toEqual({ signedIn: true, displayName: 'Speedy', owner: false });
    fresh();
    const g = await req(`/api/feedback/${id}/comments`, { body: { body: 'Fixed soon!', name: 'boss' } });
    expect(g.status).toBe(201);
    expect(((await g.json()) as { comment: { author: string; owner: boolean; signedIn: boolean } }).comment).toMatchObject({ author: 'boss', owner: false, signedIn: false });
  });

  it('only the owner closes, reopens and hides; the timeline records it and comment counts follow', async () => {
    fresh();
    const { id } = (await (await post({ kind: 'bug', title: 'Ghost car stutters' })).json()) as { id: number };
    const tester = await register('tester1');
    const owner = await register('Boss', 'JD');
    expect((await req(`/api/feedback/${id}/status`, { body: { status: 'closed' } })).status).toBe(401);
    expect((await req(`/api/feedback/${id}/status`, { body: { status: 'closed' }, cookie: tester })).status).toBe(403);
    expect((await req(`/api/feedback/${id}/hide`, { body: { hidden: true }, cookie: tester })).status).toBe(403);
    // a comment from the owner carries the badge
    const oc = await req(`/api/feedback/${id}/comments`, { body: { body: 'Can you share your graphics setting?' }, cookie: owner });
    expect(((await oc.json()) as { comment: { owner: boolean; author: string } }).comment).toMatchObject({ owner: true, author: 'JD' });
    const cl = await req(`/api/feedback/${id}/status`, { body: { status: 'closed', note: 'Fixed in the next build.' }, cookie: owner });
    expect(await cl.json()).toEqual({ status: 'closed', changed: true });
    expect(await (await req(`/api/feedback/${id}/status`, { body: { status: 'closed' }, cookie: owner })).json()).toEqual({ status: 'closed', changed: false });
    type One = { issue: { status: string; closedAt: string | null; comments: number; hidden: boolean }; comments: { id: number; kind: string; body: string; owner: boolean; hidden: boolean }[] };
    let one = (await (await req(`/api/feedback/${id}`)).json()) as One;
    expect(one.issue.status).toBe('closed');
    expect(one.issue.closedAt).not.toBeNull();
    expect(one.issue.comments).toBe(1);
    expect(one.comments.map((c) => [c.kind, c.body, c.owner])).toEqual([['comment', 'Can you share your graphics setting?', true], ['closed', 'Fixed in the next build.', true]]);
    const closedList = (await (await req('/api/feedback?status=closed')).json()) as { issues: { id: number }[] };
    expect(closedList.issues.map((i) => i.id)).toContain(id);
    expect(((await (await req('/api/feedback?status=open')).json()) as { issues: { id: number }[] }).issues.map((i) => i.id)).not.toContain(id);
    // reopen
    expect((await req(`/api/feedback/${id}/status`, { body: { status: 'open' }, cookie: owner })).status).toBe(200);
    one = (await (await req(`/api/feedback/${id}`)).json()) as One;
    expect(one.issue).toMatchObject({ status: 'open', closedAt: null });
    expect(one.comments.at(-1)!.kind).toBe('reopened');
    // hide a comment: gone for the public (and from the count), still there for the owner
    const cid = one.comments[0].id;
    expect((await req(`/api/feedback/${id}/comments/${cid}/hide`, { body: { hidden: true }, cookie: owner })).status).toBe(200);
    one = (await (await req(`/api/feedback/${id}`)).json()) as One;
    expect(one.comments.map((c) => c.id)).not.toContain(cid);
    expect(one.issue.comments).toBe(0);
    const asOwner = (await (await req(`/api/feedback/${id}`, { cookie: owner })).json()) as One;
    expect(asOwner.comments.find((c) => c.id === cid)?.hidden).toBe(true);
    // hide the issue: 404 for everyone else, not listed, no new comments
    expect((await req(`/api/feedback/${id}/hide`, { body: { hidden: true }, cookie: owner })).status).toBe(200);
    expect((await req(`/api/feedback/${id}`)).status).toBe(404);
    expect(((await (await req('/api/feedback?status=all')).json()) as { issues: { id: number }[] }).issues.map((i) => i.id)).not.toContain(id);
    expect((await req(`/api/feedback/${id}/comments`, { body: { body: 'still here?' } })).status).toBe(404);
    expect(((await (await req(`/api/feedback/${id}`, { cookie: owner })).json()) as One).issue.hidden).toBe(true);
    expect((await req(`/api/feedback/${id}/hide`, { body: { hidden: false }, cookie: owner })).status).toBe(200);
    expect((await req(`/api/feedback/${id}`)).status).toBe(200);
  });

  it('filters by kind and pages with `before`', async () => {
    fresh();
    const ids: number[] = [];
    for (let n = 0; n < 3; n++) ids.push(((await (await post({ kind: 'feedback', title: `Idea number ${n}` })).json()) as { id: number }).id);
    const bugs = (await (await req('/api/feedback?status=all&kind=bug')).json()) as { issues: { kind: string }[] };
    expect(bugs.issues.every((i) => i.kind === 'bug')).toBe(true);
    const page = (await (await req(`/api/feedback?status=all&kind=feedback&before=${ids[2]}`)).json()) as { issues: { id: number }[] };
    expect(page.issues[0].id).toBe(ids[1]);
  });

  it('limits issues per address', async () => {
    fresh();
    for (let n = 0; n < FEEDBACK_RATE.issues; n++) expect((await post({ kind: 'bug', title: `Flood ${n}` })).status).toBe(201);
    expect((await post({ kind: 'bug', title: 'One too many' })).status).toBe(429);
    fresh();
    expect((await post({ kind: 'bug', title: 'Another address' })).status).toBe(201);
  });
});
