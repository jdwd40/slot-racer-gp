// The playtest feedback board's input rules and owner list (server/feedback.ts): no database needed.
import { describe, expect, it } from 'vitest';
import { checkBody, checkContext, checkGuestName, checkTitle, cleanText, FEEDBACK_LIMITS, parseOwners } from '../../server/feedback';
import { loadConfig } from '../../server/config';

describe('feedback input rules', () => {
  it('titles are one trimmed line of 3-100 characters', () => {
    expect(checkTitle('  Car  falls\nthrough  ')).toEqual({ ok: true, value: 'Car falls through' });
    expect(checkTitle('ab').ok).toBe(false);
    expect(checkTitle('x'.repeat(101)).ok).toBe(false);
    expect(checkTitle('🏎'.repeat(100)).ok).toBe(true);   // characters, not UTF-16 units
    expect(checkTitle(42).ok).toBe(false);
  });
  it('bodies keep newlines, drop control characters and cap blank runs', () => {
    expect(cleanText('a\r\nb\u0007c\n\n\n\n\nd ')).toBe('a\nbc\n\n\nd');
    expect(checkBody(undefined, 10, false)).toEqual({ ok: true, value: '' });
    expect(checkBody('   ', 10, true).ok).toBe(false);
    expect(checkBody('x'.repeat(FEEDBACK_LIMITS.bodyMax + 1), FEEDBACK_LIMITS.bodyMax, false).ok).toBe(false);
    expect(checkBody({}, 10, false).ok).toBe(false);
  });
  it('guest names default to Playtester and stay short', () => {
    expect(checkGuestName(undefined)).toEqual({ ok: true, value: 'Playtester' });
    expect(checkGuestName('   ')).toEqual({ ok: true, value: 'Playtester' });
    expect(checkGuestName(' Sam ')).toEqual({ ok: true, value: 'Sam' });
    expect(checkGuestName('x'.repeat(25)).ok).toBe(false);
  });
  it('context takes only the known short fields', () => {
    expect(checkContext({ screen: 'pause', dpr: 2, touch: true })).toEqual({ ok: true, value: { screen: 'pause', dpr: '2', touch: 'true' } });
    expect(checkContext({ password: 'x' }).ok).toBe(false);
    expect(checkContext({ ua: { nested: 1 } }).ok).toBe(false);
    expect(checkContext([]).ok).toBe(false);
    const long = checkContext({ ua: 'x'.repeat(1000) });
    expect(long.ok && long.value.ua.length).toBe(FEEDBACK_LIMITS.contextValueMax);
  });
  it('owners are usernames, case-insensitive, from SLOTRUSH_FEEDBACK_OWNERS', () => {
    expect(parseOwners(undefined)).toEqual([]);
    expect(parseOwners(' JDW, tester_2 ,')).toEqual(['jdw', 'tester_2']);
    expect(() => parseOwners('not a name')).toThrow(/SLOTRUSH_FEEDBACK_OWNERS/);
    expect(loadConfig({ NODE_ENV: 'test', SLOTRUSH_FEEDBACK_OWNERS: 'Owner1' }).feedbackOwners).toEqual(['owner1']);
    expect(() => loadConfig({ NODE_ENV: 'test', SLOTRUSH_FEEDBACK_OWNERS: 'a' })).toThrow(/SLOTRUSH_FEEDBACK_OWNERS/);
  });
});
