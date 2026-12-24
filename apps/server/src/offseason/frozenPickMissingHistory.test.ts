import { buildLeagueCalendar, deriveLeagueFinancials } from '@nba/cba';
import { draftPick, openSaveDb, teamApronHistory, type SaveHandle } from '@nba/schema';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { changes, cleanup, fixture, tempPath, track, USER } from '../draft/testFixture.js';
import { recordSeasonApronHistory } from './apronHistory.js';
import { evaluateSeasonFrozenPicks, savedFrozenPickAssessment } from './frozenPicks.js';
import { recordedFrozenPicks } from './frozenPickRecords.js';
import { assessSeasonTax, seasonTaxAssessment } from './seasonTaxAssessment.js';

afterEach(cleanup);

const pickId = '2034-R1-T05';
const endOf = (year: number) => buildLeagueCalendar(year).keyDates.regularSeasonEnd;
const lfFor = (year: number) => deriveLeagueFinancials(year, 170_000_000);
const pick = (save: SaveHandle) => save.db.select().from(draftPick).where(eq(draftPick.id, pickId)).get();

// These are explicit fixture closing salaries, written by the same apron-history authority as tax
// assessment. The trigger and pick are created by the real lifecycle, never by hand-editing flags.
function assessedYear(save: SaveHandle, year: number, above = false) {
  const lf = lfFor(year);
  return save.sqlite.transaction(() => {
    recordSeasonApronHistory(save, year, endOf(year), lf, [{ teamId: USER, salary: above ? lf.apron2 + 1 : lf.cap }]);
    return evaluateSeasonFrozenPicks(save, year, endOf(year), lf);
  }).immediate();
}

describe('recorded frozen-pick lifecycle with a missing middle assessment', () => {
  it('preserves the freeze and diagnostic across unavailable history, disk reopen and retry', () => {
    const path = tempPath();
    let save = fixture({ path, open: false });
    assessedYear(save, 2026, true);
    expect(recordedFrozenPicks(save).get(pickId)).toMatchObject({ triggerSeason: 2026, state: 'FROZEN' });
    assessedYear(save, 2027);

    // No captured closing books: use the actual refusal path, leaving 2028 legally unknown.
    save.sqlite.transaction(() => assessSeasonTax(save, 2028, endOf(2028), { lf: lfFor(2028), projected: true })).immediate();
    expect(seasonTaxAssessment(save, 2028)?.status).toBe('UNAVAILABLE');
    expect(save.db.select().from(teamApronHistory).where(and(eq(teamApronHistory.teamId, USER), eq(teamApronHistory.season, 2028))).get()).toBeUndefined();

    assessedYear(save, 2029);
    expect(pick(save)).toMatchObject({ frozenTriggerSeason: 2026, frozenPermanent: false, penaltyMoveToEnd: false });
    const receipt = savedFrozenPickAssessment(save, 2029);
    expect(receipt).toMatchObject({
      unfrozenPicks: [],
      unresolvedPicks: [{ pickId, teamId: USER, draftYear: 2034, unknownSeasons: [2028], reason: expect.stringMatching(/2028/) }],
    });
    save.close();
    save = track(openSaveDb(path));
    expect(pick(save)).toMatchObject({ frozenTriggerSeason: 2026, frozenPermanent: false, penaltyMoveToEnd: false });
    expect(savedFrozenPickAssessment(save, 2029)).toEqual(receipt);
    const writes = changes(save);
    expect(save.sqlite.transaction(() => evaluateSeasonFrozenPicks(save, 2029, endOf(2029), lfFor(2029))).immediate()).toBeNull();
    expect(changes(save)).toBe(writes);
    expect(savedFrozenPickAssessment(save, 2029)).toEqual(receipt);

    // A third proven below-apron season resolves the case even though 2028 stays unknown.
    assessedYear(save, 2030);
    expect(pick(save)).toMatchObject({ frozenTriggerSeason: null, frozenPermanent: false, penaltyMoveToEnd: false });
    expect(savedFrozenPickAssessment(save, 2030)?.unfrozenPicks).toContainEqual({ pickId, teamId: USER, draftYear: 2034 });
  });
});
