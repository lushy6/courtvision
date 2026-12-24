import { afterEach, describe, expect, it } from 'vitest';
import type { SaveHandle } from '@nba/schema';
import { addLogs, awardSave, BASE, END, full, S } from './awardTestFixture.js';
import { runSeasonAwardsDayBoundaryInTransaction } from './seasonAwards.js';
import { awardSeasonTeams } from './teamHonors.js';

let save: SaveHandle | undefined;
afterEach(() => save?.close());
describe('saved season team honors', () => {
  it('records both teams at settlement and makes repeat processing a no-op', () => {
    save = awardSave();
    for (let i = 0; i < 11; i++) {
      addLogs(save, `rookie-${i}`, 'T00', full(70), { ...BASE, pts: 30 - i, stl: 3 });
      save.sqlite.prepare('UPDATE player SET yos=0 WHERE person_id=?').run(`rookie-${i}`);
    }
    addLogs(save, 'zero-game', 'T00', [0]);
    const settle = () => save!.db.transaction(() => runSeasonAwardsDayBoundaryInTransaction(save!, { season: S, date: END }));
    expect(settle().outcome).toBe('RECOGNIZED');
    const counts = () => save!.sqlite.prepare("SELECT type,COUNT(*) AS n FROM award WHERE type LIKE 'ALL_DEF_%' OR type LIKE 'ALL_ROOKIE_%' GROUP BY type ORDER BY type").all();
    expect(counts()).toEqual(['ALL_DEF_1', 'ALL_DEF_2', 'ALL_ROOKIE_1', 'ALL_ROOKIE_2'].map(type => ({ type, n: 5 })));
    expect(settle().outcome).toBe('REPLAYED');
    expect(counts()).toHaveLength(4);
    const before = save.sqlite.serialize();
    settle();
    expect(save.sqlite.serialize()).toEqual(before);
    expect(save.sqlite.prepare("SELECT 1 FROM award WHERE person_id='zero-game'").get()).toBeUndefined();
  });
  it('does not manufacture honors before the season vote exists', () => {
    save = awardSave();
    awardSeasonTeams(save, S);
    expect(save.sqlite.prepare('SELECT COUNT(*) AS n FROM award').get()).toEqual({ n: 0 });
  });
});
