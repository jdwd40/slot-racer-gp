// The "report a bug / send feedback" form (docs/feedback.md), used by the in-game button (widget.ts) and the board's
// New report (board.ts). It owns its own DOM inside `host` and reports the new issue's id when it is posted.
import { t } from '../i18n';
import { api, boardUrl, errorText, esc, LIMITS, saveName, savedName, type Kind } from './api';

export interface FormOpts {
  /** device and game details attached to the report when the player leaves "include details" ticked */
  context: () => Promise<Record<string, string>> | Record<string, string>;
  /** the signed-in driver's display name (posts under it), or null for a guest */
  signedInAs: string | null;
  onCancel: () => void;
  /** after a successful post the form shows a thank-you; `onDone` is the reader's Close (or opening the issue) */
  onDone: (id: number) => void;
  /** where "View on the board" opens: a new tab from the game, the same page from the board */
  openInNewTab: boolean;
}

export function renderForm(host: HTMLElement, o: FormOpts): void {
  let kind: Kind = 'bug';
  host.innerHTML = `
    <form class="fb-form" novalidate>
      <div class="fb-kinds" role="radiogroup" aria-label="${esc(t('fb.form.kind'))}">
        <button type="button" class="fb-kind" data-kind="bug" role="radio">🐞 ${esc(t('fb.kind.bug'))}</button>
        <button type="button" class="fb-kind" data-kind="feedback" role="radio">💡 ${esc(t('fb.kind.feedback'))}</button>
      </div>
      <label class="fb-field"><span>${esc(t('fb.form.title'))}</span>
        <input name="title" maxlength="${LIMITS.titleMax}" autocomplete="off" required></label>
      <label class="fb-field"><span>${esc(t('fb.form.body'))}</span>
        <textarea name="body" rows="6" maxlength="${LIMITS.bodyMax}"></textarea></label>
      ${o.signedInAs
        ? `<p class="fb-as">${esc(t('fb.form.postingAs', { name: o.signedInAs }))}</p>`
        : `<label class="fb-field"><span>${esc(t('fb.form.name'))}</span>
            <input name="name" maxlength="${LIMITS.nameMax}" autocomplete="nickname" placeholder="${esc(t('fb.form.namePh'))}"></label>`}
      <label class="fb-check"><input type="checkbox" name="ctx" checked> <span>${esc(t('fb.form.ctx'))}</span></label>
      <details class="fb-ctx"><summary>${esc(t('fb.form.ctxShow'))}</summary><pre></pre></details>
      <input name="website" class="fb-hp" tabindex="-1" autocomplete="off" aria-hidden="true">
      <p class="fb-err" role="alert" hidden></p>
      <div class="fb-actions">
        <button type="button" class="fb-btn ghost" data-act="cancel">${esc(t('fb.form.cancel'))}</button>
        <button type="submit" class="fb-btn primary">${esc(t('fb.form.send'))}</button>
      </div>
    </form>`;
  const form = host.querySelector('form')!;
  const title = form.querySelector<HTMLInputElement>('input[name=title]')!;
  const body = form.querySelector<HTMLTextAreaElement>('textarea[name=body]')!;
  const name = form.querySelector<HTMLInputElement>('input[name=name]');
  const ctxBox = form.querySelector<HTMLInputElement>('input[name=ctx]')!;
  const ctxPre = form.querySelector('.fb-ctx pre')!;
  const hp = form.querySelector<HTMLInputElement>('input[name=website]')!;
  const err = form.querySelector<HTMLElement>('.fb-err')!;
  const send = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
  if (name) name.value = savedName();

  const setKind = (k: Kind): void => {
    kind = k;
    for (const b of form.querySelectorAll<HTMLButtonElement>('.fb-kind')) {
      const on = b.dataset.kind === k;
      b.classList.toggle('on', on); b.setAttribute('aria-checked', String(on));
    }
    title.placeholder = t(k === 'bug' ? 'fb.form.titlePhBug' : 'fb.form.titlePhIdea');
    body.placeholder = t(k === 'bug' ? 'fb.form.bodyPhBug' : 'fb.form.bodyPhIdea');
  };
  setKind('bug');
  for (const b of form.querySelectorAll<HTMLButtonElement>('.fb-kind')) b.addEventListener('click', () => setKind(b.dataset.kind as Kind));
  let ctx: Record<string, string> = {};
  void Promise.resolve(o.context()).then((c) => { ctx = c; ctxPre.textContent = Object.entries(c).map(([k, v]) => `${k}: ${v}`).join('\n'); });
  form.querySelector('[data-act=cancel]')!.addEventListener('click', () => o.onCancel());
  setTimeout(() => title.focus(), 30);

  const fail = (msg: string, focus?: HTMLElement): void => { err.textContent = msg; err.hidden = false; focus?.focus(); };
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    err.hidden = true;
    const tv = title.value.trim();
    if ([...tv].length < LIMITS.titleMin) { fail(t('fb.err.title', { n: LIMITS.titleMin }), title); return; }
    if (kind === 'bug' && !body.value.trim()) { fail(t('fb.err.bodyBug'), body); return; }
    const nm = name?.value.trim() ?? '';
    send.disabled = true; send.textContent = t('fb.form.sending');
    void api.create({
      kind, title: tv, body: body.value, ...(name ? { name: nm } : {}), ...(ctxBox.checked ? { context: ctx } : {}), ...(hp.value ? { website: hp.value } : {}),
    }).then(({ id }) => {
      if (name) saveName(nm);
      host.innerHTML = `
        <div class="fb-done">
          <p class="fb-done-big">${esc(t('fb.done.title'))}</p>
          <p>${esc(t('fb.done.body', { id }))}</p>
          <div class="fb-actions">
            <a class="fb-btn ghost" href="${esc(boardUrl(id))}" ${o.openInNewTab ? 'target="_blank" rel="noopener"' : ''} data-act="view">${esc(t('fb.done.view'))}</a>
            <button type="button" class="fb-btn primary" data-act="close">${esc(t('fb.done.close'))}</button>
          </div>
        </div>`;
      host.querySelector('[data-act=close]')!.addEventListener('click', () => o.onDone(id));
      if (!o.openInNewTab) host.querySelector('[data-act=view]')!.addEventListener('click', () => o.onDone(id));
      host.querySelector<HTMLButtonElement>('[data-act=close]')!.focus();
    }, (e2: unknown) => {
      send.disabled = false; send.textContent = t('fb.form.send');
      fail(errorText(e2));
    });
  });
}
