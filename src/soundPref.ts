// The sound on/off choice (#174): one source of truth (Sfx.muted), remembered in localStorage and applied before any sound
// can play, with a toggle on the title, the race menus and the HUD (b-snd). Every toggle carries `data-snd`; a change
// re-marks all of them at once (icon and aria-pressed, which is true while sound is on; the label stays `ctl.sound`).
import { t } from './i18n';
import type { Sfx } from './audio';

export const SOUND_KEY = 'srgp.muted';

/** The saved choice: muted only when stored as such; no storage, or one that throws, means sound on. */
export function loadMuted(store: Pick<Storage, 'getItem'> | null): boolean {
  try { return store?.getItem(SOUND_KEY) === '1'; } catch { return false; }
}
export function saveMuted(store: Pick<Storage, 'setItem'> | null, muted: boolean): void {
  try { store?.setItem(SOUND_KEY, muted ? '1' : '0'); } catch { /* storage unavailable: the choice lasts this page */ }
}

export const soundIcon = (muted: boolean): string => (muted ? '🔇' : '🔊');

/** The Sfx createSoundToggle bound: what a menu card's toggle is drawn from. */
let bound: Sfx | null = null;

/** A menu card's sound toggle (title, race menus): a 44 px icon button in the card's top corner, drawn in the current state. */
export function soundButtonHtml(muted = bound?.muted ?? false, id = 'o-sound'): string {
  return `<button type="button" class="snd-tog" id="${id}" data-snd title="${t('ctl.soundKey')}" aria-label="${t('ctl.sound')}" aria-pressed="${!muted}">${soundIcon(muted)}</button>`;
}

/** Mark every toggle under `root` with the current state. */
export function syncSoundButtons(root: ParentNode, muted: boolean): void {
  root.querySelectorAll<HTMLElement>('[data-snd]').forEach((b) => { b.textContent = soundIcon(muted); b.setAttribute('aria-pressed', String(!muted)); });
}

const localStore = (): Storage | null => { try { return window.localStorage; } catch { return null; } };

/**
 * Apply the saved choice to `sfx` now (before its context exists, so it is created silent) and return the toggle: the HUD
 * button and the M key call `toggle`; a click on any `[data-snd]` in `overlay` (menu cards, re-rendered freely) does too.
 */
export function createSoundToggle(sfx: Sfx, overlay: HTMLElement, store: Storage | null = localStore()) {
  bound = sfx;
  sfx.setMuted(loadMuted(store));
  const sync = (): void => syncSoundButtons(document, sfx.muted);
  function toggle(): void {
    sfx.setMuted(!sfx.muted);
    saveMuted(store, sfx.muted);
    sync();
  }
  overlay.addEventListener('click', (e) => { if (e.target instanceof Element && e.target.closest('[data-snd]')) toggle(); });
  sync();
  return { toggle, sync };
}
