import { afterEach, describe, expect, it } from 'vitest';
import { saveMeta, type SaveHandle } from '@nba/schema';
import { addLogs, awardSave, BASE } from '../awards/awardTestFixture.js';
import { cupHonors } from './cupHonors.js';
let save: SaveHandle | undefined;
afterEach(() => save?.close());
describe('legacy Cup evidence', () => {
  it('credits only recorded final participants from the champion, without mutating old saves', () => {
    const s = save = awardSave();
    s.sqlite.prepare("UPDATE game SET season_type='CUP_FINAL', is_cup_game=1 WHERE id='a1'").run();
    addLogs(s, 'champion', 'T00', [12000], BASE);
    addLogs(s, 'loser', 'T01', [12000], BASE);
    addLogs(s, 'regular-only', 'T00', [12000], BASE, 2);
    const meta = s.db.select().from(saveMeta).get()!;
    s.db.update(saveMeta).set({ settings: { ...meta.settings, cupHistory: { 2026: { winnerTeamId: 'T00', mvpPlayerId: 'champion' } } } }).run();
    const before = s.sqlite.serialize(), honors = cupHonors(s);
    expect(honors.map(h => [h.type, h.personId])).toEqual([['CUP', 'champion'], ['CUP_MVP', 'champion']]);
    expect(s.sqlite.serialize()).toEqual(before);
    s.sqlite.prepare("UPDATE game SET status='SCHEDULED' WHERE id='a1'").run();
    expect(cupHonors(s).filter(h => h.type === 'CUP')).toEqual([]);
  });
  it('leaves score-only Cup player titles and MVP unavailable', () => {
    const s = save = awardSave(), meta = s.db.select().from(saveMeta).get()!;
    s.db.update(saveMeta).set({ settings: { ...meta.settings, cupHistory: { 2026: { winnerTeamId: 'T00', mvpPlayerId: null } } } }).run();
    expect(cupHonors(s)).toEqual([]);
  });
});
