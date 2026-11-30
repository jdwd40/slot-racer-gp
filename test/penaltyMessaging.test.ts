// Penalty messaging (#184): client wording only. The follower of a brake check reads "brake-checked", not "hit"; a stop-and-go
// converted into the late time penalty reads as converted, not unserved; the pit queue advisory names the car in the box.
import { describe, it, expect, beforeEach } from 'vitest';
import { PEN } from '../src/race';
import { readDebrief, takeaway, type DriverDebrief, type ResultFacts } from '../src/debrief';
import { debriefHtml, type DebriefCard } from '../src/debriefView';
import { boxAdvisory } from '../src/hud';
import { t } from '../src/i18n';
import { fresh, place, seedRandom } from './helpers';

beforeEach(() => seedRandom(5));

const base = (): DriverDebrief => ({ driver: 'h1', laps: 13, valid: 10, best: 14, bestLap: 5, mean: 14.3, sd: 0.2, deslots: 0, offS: 0, offences: 0, stopGos: 0, hitBy: 0, served: 0, tows: 0, recoveries: 0, pit: { visits: 1, fuel: 1, s: 9, queueS: 0, serveS: 0, bayS: 4 }, forced: { towS: 0, recS: 0, penS: 0 }, open: null });
const fin: ResultFacts = { status: 'finished', dqReason: null, dnfReason: null, timePen: 0 };
const card = (d: DriverDebrief, facts: Partial<ResultFacts> = {}): string =>
  debriefHtml({ d, facts: { ...fin, ...facts, pos: 2 }, where: 'here', pb: null, open: true });
const rowOf = (html: string, k: string): string => html.match(new RegExp(`data-k="${k}"><dt>[^<]*</dt><dd>(.*?)</dd>`))?.[1] ?? '';

describe('brake-checked follower (#184 part 1)', () => {
  it('lists brake checks apart from being hit and still says no offences of its own', () => {
    const d = { ...base(), brakeChecked: 2 };
    const inc = rowOf(card(d), 'inc');
    expect(inc).toContain(t('deb.incBrakeChecked', { n: 2 }));
    expect(inc).toContain(t('deb.incHitBy', { n: 0 }));
    expect(inc).toContain(t('deb.incOffences', { n: 0 }));
    expect(takeaway(d, fin, null)).toEqual({ id: 'deb.tk.noPen' });
  });
  it('no brake check: no extra line, and the summary model and envelope bytes are as before', () => {
    expect(rowOf(card(base()), 'inc')).not.toContain('Brake-checked');
    expect(takeaway(base(), fin, null)).toEqual({ id: 'deb.tk.clean' });
    const r = fresh(); r.update(1 / 60, {});
    const s = r.debrief(r.cars[0].id)!;
    expect(s).not.toHaveProperty('brakeChecked');
    expect(Object.keys(s).join()).toBe('driver,laps,valid,best,bestLap,mean,sd,deslots,offS,offences,stopGos,hitBy,served,tows,recoveries,pit,forced,open');
  });
  it('a received summary may carry brakeChecked (a count) or not (an older server)', () => {
    const env = (d: object) => ({ debrief: { v: 1, drivers: [d] } });
    expect(readDebrief(env(base()), 'h1')).toEqual(base());
    expect(readDebrief(env({ ...base(), brakeChecked: 1 }), 'h1')).toMatchObject({ brakeChecked: 1 });
    expect(readDebrief(env({ ...base(), brakeChecked: -1 }), 'h1')).toBeNull();
    expect(readDebrief(env({ ...base(), brakeChecked: 'x' }), 'h1')).toBeNull();
  });
});

describe('converted stop-and-go (#184 part 5)', () => {
  it('a stop converted into the time penalty reads as converted, with the added time', () => {
    const pen = rowOf(card({ ...base(), offences: 3, stopGos: 1 }, { timePen: PEN.timeSeconds }), 'pen');
    expect(pen).toContain(t('deb.penSgConv', { n: 1, served: 0, c: 1, s: PEN.timeSeconds }));
    expect(pen).toContain(t('deb.penTime', { n: PEN.timeSeconds }));
    expect(pen).toContain(`1 converted to +${PEN.timeSeconds} s`);
  });
  it('one served and one converted', () => {
    const pen = rowOf(card({ ...base(), stopGos: 2, served: 1 }, { timePen: PEN.timeSeconds }), 'pen');
    expect(pen).toContain(t('deb.penSgConv', { n: 2, served: 1, c: 1, s: PEN.timeSeconds }));
  });
  it('a served stop and no time penalty keeps the plain wording', () => {
    const pen = rowOf(card({ ...base(), stopGos: 1, served: 1 }), 'pen');
    expect(pen).toContain(t('deb.penSg', { n: 1, served: 1 }));
    expect(pen).not.toContain('converted');
  });
  it('an unserved stop (a DQ) without a time penalty is never called converted', () => {
    const pen = rowOf(card({ ...base(), stopGos: 1 }, { status: 'dq', dqReason: 'stopGo' }), 'pen');
    expect(pen).toContain(t('deb.penSg', { n: 1, served: 0 }));
    expect(pen).not.toContain('converted');
  });
});

describe('time penalty for a third offence while a stop was owed (#185)', () => {
  it('is listed on its own and is never read as a converted stop', () => {
    const pen = rowOf(card({ ...base(), offences: 6, stopGos: 1, served: 1, owedTime: 1 }, { timePen: PEN.timeSeconds }), 'pen');
    expect(pen).toContain(t('deb.penSg', { n: 1, served: 1 }));
    expect(pen).toContain(t('deb.penOwedTime', { n: 1, s: PEN.timeSeconds }));
    expect(pen).toContain(t('deb.penTime', { n: PEN.timeSeconds }));
    expect(pen).not.toContain('converted');
  });
  it('alongside a converted stop, each is counted correctly', () => {
    // one stop served, a second awarded too late and converted, and one owed-stop penalty: +20 s in all, one converted
    const pen = rowOf(card({ ...base(), offences: 9, stopGos: 2, served: 1, owedTime: 1 }, { timePen: 2 * PEN.timeSeconds }), 'pen');
    expect(pen).toContain(t('deb.penSgConv', { n: 2, served: 1, c: 1, s: PEN.timeSeconds }));
    expect(pen).toContain(t('deb.penOwedTime', { n: 1, s: PEN.timeSeconds }));
    expect(pen).toContain(t('deb.penTime', { n: 2 * PEN.timeSeconds }));
  });
  it('an unserved stop (DQ) with only owed-stop time is not called converted', () => {
    const pen = rowOf(card({ ...base(), offences: 6, stopGos: 1, owedTime: 2 }, { status: 'dq', dqReason: 'stopGo', timePen: 2 * PEN.timeSeconds }), 'pen');
    expect(pen).toContain(t('deb.penSg', { n: 1, served: 0 }));
    expect(pen).toContain(t('deb.penOwedTime', { n: 2, s: PEN.timeSeconds }));
    expect(pen).not.toContain('converted');
  });
  it('the summary field is optional: absent without one, a count when received', () => {
    const r = fresh(); r.update(1 / 60, {});
    expect(r.debrief(r.cars[0].id)).not.toHaveProperty('owedTime');
    expect(rowOf(card(base()), 'pen')).toBe(t('deb.penNone'));
    const env = (d: object) => ({ debrief: { v: 1, drivers: [d] } });
    expect(readDebrief(env({ ...base(), owedTime: 2 }), 'h1')).toMatchObject({ owedTime: 2 });
    expect(readDebrief(env({ ...base(), owedTime: -1 }), 'h1')).toBeNull();
    expect(readDebrief(env({ ...base(), owedTime: 1.5 }), 'h1')).toBeNull();
  });
});

describe('pit queue advisory names whose stop it is (#184 part 4)', () => {
  it('names the car in the box, for a driver who owes no stop', () => {
    const r = fresh();
    const [me, other] = r.cars;
    place(me, 40, 1, 10);
    r.pit.box = other.idx;
    const chip = boxAdvisory(r, me);
    expect(chip).toContain(t('hud.pitQueueAdvisory', { name: other.name }));
    expect(chip).toContain(`data-box="${other.idx}"`);
  });
  it('escapes the name (it can come from another player)', () => {
    const r = fresh();
    const [me, other] = r.cars;
    place(me, 40, 1, 10);
    other.name = '<b>x</b>';
    r.pit.box = other.idx;
    expect(boxAdvisory(r, me)).toContain('&#60;b&#62;x&#60;/b&#62;');
  });
  it('nothing when the box is free, the driver owes a stop itself or holds the box', () => {
    const r = fresh();
    const [me, other] = r.cars;
    place(me, 40, 1, 10);
    expect(boxAdvisory(r, me)).toBe('');
    r.pit.box = other.idx; me.sgOwed = PEN.stopSeconds;
    expect(boxAdvisory(r, me)).toBe('');
    me.sgOwed = 0; r.pit.box = me.idx;
    expect(boxAdvisory(r, me)).toBe('');
  });
});
