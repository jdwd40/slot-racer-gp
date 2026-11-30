// #174: the sound on/off choice is remembered across visits, tolerant of storage that is missing or throws.
import { describe, expect, it } from 'vitest';
import { loadMuted, saveMuted, SOUND_KEY, soundButtonHtml } from '../src/soundPref';

const mem = (): Storage => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } } as unknown as Storage; };
const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } } as unknown as Storage;

describe('sound preference (#174)', () => {
  it('defaults to sound on, and round-trips muted and unmuted', () => {
    const st = mem();
    expect(loadMuted(st)).toBe(false);
    saveMuted(st, true);
    expect(st.getItem(SOUND_KEY)).toBe('1');
    expect(loadMuted(st)).toBe(true);
    saveMuted(st, false);
    expect(loadMuted(st)).toBe(false);
  });

  it('no storage, or storage that throws, means sound on and saving is a no-op', () => {
    expect(loadMuted(null)).toBe(false);
    expect(loadMuted(broken)).toBe(false);
    expect(() => saveMuted(broken, true)).not.toThrow();
    expect(() => saveMuted(null, true)).not.toThrow();
  });

  it('the menu toggle carries data-snd, the Sound label and aria-pressed true while sound is on', () => {
    const on = soundButtonHtml(false), off = soundButtonHtml(true);
    expect(on).toContain('data-snd');
    expect(on).toContain('aria-label="Sound"');
    expect(on).toContain('aria-pressed="true"');
    expect(on).toContain('🔊');
    expect(off).toContain('aria-pressed="false"');
    expect(off).toContain('🔇');
  });
});
