// The public playtest board at /feedback/ (docs/feedback.md): every report sent from the game, open to read and comment by
// anyone. The owner (an account in the server's SLOTRUSH_FEEDBACK_OWNERS) signs in here or in the game and gets Close,
// Reopen and Hide. Routing is the hash: #/ is the list, #/<id> one report. All text from the server is escaped.
import { t } from '../i18n';
import { api, errorText, esc, kindLabel, LIMITS, relTime, richText, saveName, savedName, type CommentRow, type IssueDetail, type IssueRow, type Kind, type Status, type Viewer } from './api';
import { renderForm } from './form';
import './feedback.css';
import './board.css';

const root = document.getElementById('board')!;
let viewer: Viewer = { signedIn: false, displayName: null, owner: false };
const filter: { status: Status | 'all'; kind: Kind | null } = (() => {
  try { const f = JSON.parse(sessionStorage.getItem('srgp.fbFilter') ?? 'null') as typeof filter | null; if (f && ['open', 'closed', 'all'].includes(f.status)) return f; } catch { /* default */ }
  return { status: 'open', kind: null };
})();
const saveFilter = (): void => { try { sessionStorage.setItem('srgp.fbFilter', JSON.stringify(filter)); } catch { /* private mode */ } };

root.innerHTML = `
  <header class="bd-top">
    <a class="bd-brand" href="#/"><span class="bd-logo">Slot Rush GP</span><span class="bd-sub">${esc(t('fb.board.sub'))}</span></a>
    <nav class="bd-nav">
      <button type="button" class="fb-btn primary bd-new">＋ <span class="bd-hide-sm">${esc(t('fb.board.new'))}</span><span class="bd-show-sm">${esc(t('fb.board.newShort'))}</span></button>
      <span class="bd-acct"></span>
      <a class="fb-btn ghost bd-play" href="../">${esc(t('fb.board.play'))}</a>
    </nav>
  </header>
  <main class="bd-main" tabindex="-1"></main>`;
const main = root.querySelector<HTMLElement>('.bd-main')!;
const acct = root.querySelector<HTMLElement>('.bd-acct')!;

function renderAccount(): void {
  acct.innerHTML = viewer.signedIn
    ? `<span class="bd-me">${esc(viewer.displayName ?? '')}${viewer.owner ? ` <span class="bd-badge dev">${esc(t('fb.badge.dev'))}</span>` : ''}</span>
       <button type="button" class="bd-link" data-act="logout">${esc(t('fb.board.signOut'))}</button>`
    : `<button type="button" class="bd-link" data-act="login">${esc(t('fb.board.signIn'))}</button>`;
  acct.querySelector('[data-act=login]')?.addEventListener('click', openLogin);
  acct.querySelector('[data-act=logout]')?.addEventListener('click', () => { void api.logout().finally(() => { viewer = { signedIn: false, displayName: null, owner: false }; route(); }); });
}
const setViewer = (v: Viewer): void => { viewer = v; renderAccount(); };

// ------------------------------------------------------------------------------------------------ modal sheets
function sheet(title: string): { body: HTMLElement; close: () => void } {
  const back = document.createElement('div');
  back.className = 'fb-modal';
  back.innerHTML = `<div class="fb-sheet" role="dialog" aria-modal="true" aria-labelledby="bd-sh"><div class="fb-head"><h2 id="bd-sh">${esc(title)}</h2>
    <button type="button" class="bd-x" aria-label="${esc(t('fb.form.cancel'))}">✕</button></div><div class="fb-body"></div></div>`;
  const prev = document.activeElement as HTMLElement | null;
  const close = (): void => { back.remove(); document.removeEventListener('keydown', onKey); prev?.focus?.(); };
  const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  back.addEventListener('pointerdown', (e) => { if (e.target === back) close(); });
  back.querySelector('.bd-x')!.addEventListener('click', close);
  document.body.appendChild(back);
  return { body: back.querySelector('.fb-body')!, close };
}

function openNew(): void {
  const s = sheet(t('fb.form.heading'));
  renderForm(s.body, {
    context: () => ({ ua: navigator.userAgent, viewport: `${innerWidth}x${innerHeight}`, dpr: String(Math.round(devicePixelRatio * 100) / 100), url: 'board' }),
    signedInAs: viewer.signedIn ? viewer.displayName : null,
    onCancel: s.close,
    onDone: (id) => { s.close(); location.hash = `#/${id}`; route(); },
    openInNewTab: false,
  });
}
root.querySelector('.bd-new')!.addEventListener('click', openNew);

function openLogin(): void {
  const s = sheet(t('fb.board.signInTitle'));
  s.body.innerHTML = `
    <form class="fb-form" novalidate>
      <p class="fb-as">${esc(t('fb.board.signInNote'))}</p>
      <label class="fb-field"><span>${esc(t('fb.board.username'))}</span><input name="u" autocomplete="username" autocapitalize="off" spellcheck="false"></label>
      <label class="fb-field"><span>${esc(t('fb.board.password'))}</span><input name="p" type="password" autocomplete="current-password"></label>
      <p class="fb-err" role="alert" hidden></p>
      <div class="fb-actions"><button type="submit" class="fb-btn primary">${esc(t('fb.board.signIn'))}</button></div>
    </form>`;
  const f = s.body.querySelector('form')!;
  const err = f.querySelector<HTMLElement>('.fb-err')!;
  const btn = f.querySelector<HTMLButtonElement>('button[type=submit]')!;
  setTimeout(() => f.querySelector<HTMLInputElement>('input[name=u]')!.focus(), 30);
  f.addEventListener('submit', (e) => {
    e.preventDefault();
    btn.disabled = true; err.hidden = true;
    const u = f.querySelector<HTMLInputElement>('input[name=u]')!.value.trim();
    const p = f.querySelector<HTMLInputElement>('input[name=p]')!.value;
    void api.login(u, p).then(() => { s.close(); route(); }, (e2: unknown) => { btn.disabled = false; err.textContent = errorText(e2); err.hidden = false; });
  });
}

// ------------------------------------------------------------------------------------------------ list
const pill = (s: Status): string => `<span class="bd-pill ${s}">${esc(t(s === 'open' ? 'fb.status.open' : 'fb.status.closed'))}</span>`;
const who = (name: string, owner: boolean): string => `<span class="bd-who">${esc(name)}</span>${owner ? ` <span class="bd-badge dev">${esc(t('fb.badge.dev'))}</span>` : ''}`;

function issueCard(i: IssueRow): string {
  return `<li><a class="bd-card" href="#/${i.id}">
    <span class="bd-card-top"><span class="bd-kind ${i.kind}">${esc(kindLabel(i.kind))}</span>${pill(i.status)}</span>
    <span class="bd-card-title">${esc(i.title)}</span>
    <span class="bd-card-meta">#${i.id} · ${who(i.author, i.owner)} · ${esc(relTime(i.createdAt))}${i.comments ? ` · 💬 ${i.comments}` : ''}</span>
  </a></li>`;
}

async function showList(): Promise<void> {
  document.title = `${t('fb.board.sub')} · Slot Rush GP`;
  main.innerHTML = `<p class="bd-loading">${esc(t('fb.board.loading'))}</p>`;
  let data;
  try { data = await api.list(filter.status, filter.kind); } catch (e) { main.innerHTML = `<p class="fb-err">${esc(errorText(e))}</p>`; return; }
  setViewer(data.viewer);
  const tab = (s: Status | 'all', label: string): string => `<button type="button" class="bd-tab${filter.status === s ? ' on' : ''}" data-status="${s}" aria-pressed="${filter.status === s}">${esc(label)}</button>`;
  const chip = (k: Kind | null, label: string): string => `<button type="button" class="bd-chip${filter.kind === k ? ' on' : ''}" data-kind="${k ?? ''}" aria-pressed="${filter.kind === k}">${esc(label)}</button>`;
  main.innerHTML = `
    <section class="bd-intro"><p>${esc(t('fb.board.intro'))}</p></section>
    <div class="bd-filters">
      <div class="bd-tabs" role="group">${tab('open', `${t('fb.status.open')} (${data.counts.open})`)}${tab('closed', `${t('fb.status.closed')} (${data.counts.closed})`)}${tab('all', t('fb.board.all'))}</div>
      <div class="bd-chips" role="group">${chip(null, t('fb.board.everything'))}${chip('bug', kindLabel('bug'))}${chip('feedback', kindLabel('feedback'))}</div>
    </div>
    ${data.issues.length ? `<ul class="bd-list">${data.issues.map(issueCard).join('')}</ul>` : `<p class="bd-empty">${esc(t(filter.status === 'closed' ? 'fb.board.emptyClosed' : 'fb.board.empty'))}</p>`}
    ${data.more ? `<div class="bd-more"><button type="button" class="fb-btn ghost" data-act="more">${esc(t('fb.board.more'))}</button></div>` : ''}`;
  for (const b of main.querySelectorAll<HTMLButtonElement>('.bd-tab')) b.addEventListener('click', () => { filter.status = b.dataset.status as Status | 'all'; saveFilter(); void showList(); });
  for (const b of main.querySelectorAll<HTMLButtonElement>('.bd-chip')) b.addEventListener('click', () => { filter.kind = (b.dataset.kind || null) as Kind | null; saveFilter(); void showList(); });
  let last = data.issues.at(-1)?.id;
  const more = main.querySelector<HTMLButtonElement>('[data-act=more]');
  more?.addEventListener('click', async () => {
    more.disabled = true;
    try {
      const next = await api.list(filter.status, filter.kind, last);
      main.querySelector('.bd-list')!.insertAdjacentHTML('beforeend', next.issues.map(issueCard).join(''));
      last = next.issues.at(-1)?.id;
      if (next.more) more.disabled = false; else more.parentElement!.remove();
    } catch (e) { more.disabled = false; more.textContent = errorText(e); }
  });
}

// ------------------------------------------------------------------------------------------------ one report
function event(c: CommentRow, issueId: number): string {
  const hide = viewer.owner ? `<button type="button" class="bd-link sm" data-hide-c="${c.id}" data-hidden="${c.hidden ? '1' : ''}">${esc(t(c.hidden ? 'fb.owner.unhide' : 'fb.owner.hide'))}</button>` : '';
  if (c.kind !== 'comment') {
    return `<li class="bd-ev${c.hidden ? ' hidden' : ''}"><span class="bd-ev-ic ${c.kind}">${c.kind === 'closed' ? '✓' : '↺'}</span>
      <span>${who(c.author, c.owner)} ${esc(t(c.kind === 'closed' ? 'fb.ev.closed' : 'fb.ev.reopened'))} · ${esc(relTime(c.createdAt))}</span>
      ${c.body ? `<div class="bd-cbody">${richText(c.body)}</div>` : ''}</li>`;
  }
  return `<li class="bd-comment${c.owner ? ' dev' : ''}${c.hidden ? ' hidden' : ''}" id="c${issueId}-${c.id}">
    <div class="bd-cmeta">${who(c.author, c.owner)} · <span title="${esc(new Date(c.createdAt).toLocaleString())}">${esc(relTime(c.createdAt))}</span>${c.hidden ? ` · <em>${esc(t('fb.owner.hiddenTag'))}</em>` : ''} ${hide}</div>
    <div class="bd-cbody">${richText(c.body)}</div></li>`;
}

async function showIssue(id: number): Promise<void> {
  main.innerHTML = `<p class="bd-loading">${esc(t('fb.board.loading'))}</p>`;
  let data: { issue: IssueDetail; comments: CommentRow[]; viewer: Viewer };
  try { data = await api.get(id); } catch (e) {
    main.innerHTML = `<p><a class="bd-back" href="#/">← ${esc(t('fb.board.back'))}</a></p><p class="fb-err">${esc(errorText(e))}</p>`;
    return;
  }
  setViewer(data.viewer);
  const i = data.issue;
  document.title = `#${i.id} ${i.title} · Slot Rush GP`;
  const ctx = Object.entries(i.context);
  const owner = viewer.owner
    ? `<div class="bd-owner">
         <button type="button" class="fb-btn ${i.status === 'open' ? 'primary' : 'ghost'}" data-act="status">${esc(t(i.status === 'open' ? 'fb.owner.close' : 'fb.owner.reopen'))}</button>
         <button type="button" class="fb-btn danger" data-act="hide">${esc(t(i.hidden ? 'fb.owner.unhideIssue' : 'fb.owner.hideIssue'))}</button>
       </div>` : '';
  main.innerHTML = `
    <p><a class="bd-back" href="#/">← ${esc(t('fb.board.back'))}</a></p>
    <article class="bd-issue">
      <div class="bd-card-top"><span class="bd-kind ${i.kind}">${esc(kindLabel(i.kind))}</span>${pill(i.status)}${i.hidden ? ` <em class="bd-hiddentag">${esc(t('fb.owner.hiddenTag'))}</em>` : ''}</div>
      <h1>${esc(i.title)} <span class="bd-num">#${i.id}</span></h1>
      <p class="bd-card-meta">${who(i.author, i.owner)} · <span title="${esc(new Date(i.createdAt).toLocaleString())}">${esc(relTime(i.createdAt))}</span></p>
      ${owner}
      <div class="bd-body">${i.body ? richText(i.body) : `<em class="bd-muted">${esc(t('fb.board.noBody'))}</em>`}</div>
      ${ctx.length ? `<details class="fb-ctx bd-ctxbox"><summary>${esc(t('fb.board.device'))}</summary><dl>${ctx.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl></details>` : ''}
    </article>
    <h2 class="bd-h2">${esc(t('fb.board.discussion'))}</h2>
    <ul class="bd-timeline">${data.comments.map((c) => event(c, i.id)).join('') || `<li class="bd-muted bd-none">${esc(t('fb.board.noComments'))}</li>`}</ul>
    <form class="fb-form bd-reply" novalidate>
      <label class="fb-field"><span>${esc(t('fb.reply.label'))}</span>
        <textarea name="body" rows="4" maxlength="${LIMITS.bodyMax}" placeholder="${esc(t('fb.reply.ph'))}"></textarea></label>
      ${viewer.signedIn ? `<p class="fb-as">${esc(t('fb.form.postingAs', { name: viewer.displayName ?? '' }))}</p>`
        : `<label class="fb-field"><span>${esc(t('fb.form.name'))}</span><input name="name" maxlength="${LIMITS.nameMax}" autocomplete="nickname" placeholder="${esc(t('fb.form.namePh'))}"></label>`}
      <input name="website" class="fb-hp" tabindex="-1" autocomplete="off" aria-hidden="true">
      <p class="fb-err" role="alert" hidden></p>
      <div class="fb-actions">
        ${viewer.owner ? `<button type="button" class="fb-btn ghost" data-act="status-note">${esc(t(i.status === 'open' ? 'fb.owner.closeWith' : 'fb.owner.reopenWith'))}</button>` : ''}
        <button type="submit" class="fb-btn primary">${esc(t('fb.reply.send'))}</button>
      </div>
    </form>`;

  const form = main.querySelector<HTMLFormElement>('.bd-reply')!;
  const body = form.querySelector<HTMLTextAreaElement>('textarea')!;
  const name = form.querySelector<HTMLInputElement>('input[name=name]');
  const hp = form.querySelector<HTMLInputElement>('input[name=website]')!;
  const err = form.querySelector<HTMLElement>('.fb-err')!;
  if (name) name.value = savedName();
  const busy = (on: boolean): void => { for (const b of main.querySelectorAll<HTMLButtonElement>('button')) b.disabled = on; };
  const fail = (e: unknown): void => { busy(false); err.textContent = errorText(e); err.hidden = false; };
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    err.hidden = true;
    if (!body.value.trim()) { err.textContent = t('fb.err.comment'); err.hidden = false; body.focus(); return; }
    if (hp.value) return;
    busy(true);
    const nm = name?.value.trim();
    void api.comment(id, body.value, nm).then(() => { if (name) saveName(nm ?? ''); void showIssue(id).then(() => window.scrollTo(0, document.body.scrollHeight)); }, fail);
  });
  const toggle = (note: string): void => {
    busy(true);
    void api.setStatus(id, i.status === 'open' ? 'closed' : 'open', note).then(() => showIssue(id), fail);
  };
  main.querySelector('[data-act=status]')?.addEventListener('click', () => toggle(''));
  main.querySelector('[data-act=status-note]')?.addEventListener('click', () => toggle(body.value));
  main.querySelector('[data-act=hide]')?.addEventListener('click', () => {
    if (!i.hidden && !confirm(t('fb.owner.hideConfirm'))) return;
    busy(true);
    void api.hide(id, !i.hidden).then(() => { if (i.hidden) void showIssue(id); else { location.hash = '#/'; } }, fail);
  });
  for (const b of main.querySelectorAll<HTMLButtonElement>('[data-hide-c]')) {
    b.addEventListener('click', () => { busy(true); void api.hide(id, !b.dataset.hidden, Number(b.dataset.hideC)).then(() => showIssue(id), fail); });
  }
}

// ------------------------------------------------------------------------------------------------ routing
function route(): void {
  const m = /^#\/(\d{1,15})$/.exec(location.hash);
  window.scrollTo(0, 0);
  if (m) void showIssue(Number(m[1])); else void showList();
}
window.addEventListener('hashchange', route);
renderAccount();
route();
