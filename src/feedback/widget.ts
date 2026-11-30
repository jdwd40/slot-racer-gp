// The in-game Feedback entry points (docs/feedback.md), each opening the report form in a modal: a Feedback link among the
// title's text links, a "Report a bug or send feedback" link on the pause card, and a small corner button on the other
// menu screens (results, leaderboards, lobbies...). Nothing is shown while driving. It appears only in an online build (VITE_ONLINE=1) whose server lists `feedback` in its health,
// so a static-only build never contacts /api, and a server without the board never shows a button that cannot post.
// Keys typed into the modal never reach the game: the modal stops them before the game's window listeners see them.
import { t } from '../i18n';
import { ONLINE_ENABLED } from '../online';
import { api, boardUrl, esc } from './api';
import { renderForm } from './form';
import './feedback.css';

/** What the report says about the game when it was sent: read from the hub at the moment the form opens. */
export interface GameContext {
  screen(): string; mode(): string; track(): string; preset(): string; touch(): string; online(): string;
  /** the menu overlay whose title and pause cards get a Feedback link */
  overlay: HTMLElement;
}

/**
 * screens the corner button stays off: driving or waiting on the race (the corner belongs to the race view), and the title
 * and pause cards, which carry a Feedback link instead (a corner button would cover the card on a small screen)
 */
const HIDDEN_ON = new Set(['race', 'netwait', 'title', 'pause']);

let revision: Promise<string> | null = null;
const build = (): Promise<string> => (revision ??= fetch('./REVISION', { cache: 'no-store' })
  .then((r) => (r.ok ? r.text() : 'dev'), () => 'unknown').then((s) => (/^[0-9a-f]{7,40}\s*$/.test(s) ? s.trim().slice(0, 12) : 'dev')));

export function installFeedback(game: GameContext): void {
  if (!ONLINE_ENABLED) return;
  void api.available().then((ok) => { if (ok) mount(game); });
}

function mount(game: GameContext): void {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'fb-launch';
  btn.innerHTML = `<span aria-hidden="true">🐞</span><span class="fb-launch-t">${esc(t('fb.launch'))}</span>`;
  btn.title = t('fb.launchTip');
  btn.setAttribute('aria-label', t('fb.launchTip'));
  document.body.appendChild(btn);
  let open = false;
  const sync = (): void => { btn.hidden = open || HIDDEN_ON.has(game.screen()); };
  sync();
  setInterval(sync, 300);

  // the title's links and the pause card are redrawn whole (innerHTML) on every visit: add the link again each time
  const link = (cls: string, text: string): HTMLButtonElement => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = `linkbtn fb-menu-link ${cls}`; b.textContent = text;
    b.addEventListener('click', () => { void openForm(); });
    return b;
  };
  const inject = (): void => {
    const links = game.overlay.querySelector('.t-links');
    if (links && !links.querySelector('.fb-menu-link')) links.appendChild(link('fb-title-link', `🐞 ${t('fb.launch')}`));
    const row = game.overlay.querySelector('#o-resume')?.closest('.row');
    if (row && !row.parentElement!.querySelector('.fb-menu-link')) row.insertAdjacentElement('afterend', link('fb-pause-link', `🐞 ${t('fb.launchTip')}`));
  };
  new MutationObserver(inject).observe(game.overlay, { childList: true });
  inject();

  btn.addEventListener('click', () => { void openForm(); });
  async function openForm(): Promise<void> {
    if (open) return;
    open = true; sync();
    // context is read now, from the screen the player was on when they pressed the button
    const ctx: Record<string, string> = {
      screen: game.screen(), mode: game.mode(), track: game.track(), graphics: game.preset(), touch: game.touch(), online: game.online(),
      ua: navigator.userAgent, viewport: `${innerWidth}x${innerHeight}`, dpr: String(Math.round(devicePixelRatio * 100) / 100), url: location.pathname,
    };
    const back = document.createElement('div');
    back.className = 'fb-modal';
    back.innerHTML = `
      <div class="fb-sheet" role="dialog" aria-modal="true" aria-labelledby="fb-h">
        <div class="fb-head">
          <h2 id="fb-h">${esc(t('fb.form.heading'))}</h2>
          <a class="fb-boardlink" href="${esc(boardUrl())}" target="_blank" rel="noopener">${esc(t('fb.form.board'))} ↗</a>
        </div>
        <div class="fb-body"></div>
      </div>`;
    // the game listens for keys on window: none from in here reaches it (Escape closes the modal instead)
    const stop = (e: KeyboardEvent): void => { e.stopPropagation(); if (e.type === 'keydown' && e.key === 'Escape') close(); };
    back.addEventListener('keydown', stop); back.addEventListener('keyup', stop);
    back.addEventListener('pointerdown', (e) => { if (e.target === back) close(); });
    const prevFocus = document.activeElement as HTMLElement | null;
    function close(): void { back.remove(); open = false; sync(); prevFocus?.focus?.(); }
    document.body.appendChild(back);
    renderForm(back.querySelector('.fb-body')!, {
      context: async () => ({ build: await build(), ...ctx }),
      signedInAs: await api.me(),
      onCancel: close, onDone: close, openInNewTab: true,
    });
  }
}
