import { deriveLeagueFinancials } from '@nba/cba';
import { contract, leagueFinancials, saveMeta, season } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveFinancials } from '../draft/financials.js';
import { draftRoomView } from '../draft/room.js';
import { draftRights, retainDraftRights } from '../draft/rookies.js';
import { draftReadiness } from '../draft/service.js';
import { changes, cleanup, fixture, insertFinancialsRow, runDraft, testRookieScale } from '../draft/testFixture.js';
import { advanceOffseason } from './calendar.js';
import { nextSeasonFinancials } from './financials.js';
import { offseasonView } from './service.js';

afterEach(cleanup);

describe('shared draft and offseason financials', () => {
  it('automates one offseason phase per explicit request, with a stale phase guard', () => {
    const save = fixture({ financials: 'scale', secondRound: 'published' });
    const auto = (phase: string) => advanceOffseason(save, draftReadiness, 'phase', {}, phase);
    expect(auto('POST_FINALS_PRE_DRAFT')).toMatchObject({ to: '2027-06-23', stoppedReason: 'COMPLETED' });
    expect(draftRoomView(save).picks.some(pick => pick.status === 'MADE')).toBe(false);
    expect(() => auto('POST_FINALS_PRE_DRAFT')).toThrow(expect.objectContaining({ code: 'PHASE_CHANGED' }));
    expect(auto('DRAFT')).toMatchObject({ to: '2027-06-25', draftPicksMade: 60, stoppedReason: 'COMPLETED' });
    expect(draftRoomView(save).status).toBe('COMPLETE');
    expect(draftRights(save, 2027).rights.filter(r => r.isUser && r.round === 1).every(r => r.status !== 'UNSIGNED')).toBe(true);
    expect(auto('PRE_FREE_AGENCY')).toMatchObject({ to: '2027-07-01', stoppedReason: 'COMPLETED' });
    expect(offseasonView(save).calendar.automation).toMatchObject({ phase: 'MORATORIUM', target: '2027-07-06' });
    expect(auto('MORATORIUM')).toMatchObject({ to: '2027-07-06', stoppedReason: 'COMPLETED' });
    expect(offseasonView(save).calendar.automation?.phase).toBe('FREE_AGENCY_OPEN');
    expect(auto('FREE_AGENCY_OPEN')).toMatchObject({ to: '2027-08-01', stoppedReason: 'COMPLETED' });
    expect(auto('OFFSEASON_LATE')).toMatchObject({ to: '2027-10-04', stoppedReason: 'COMPLETED' });
    expect(offseasonView(save).calendar.automation).toBeNull();
    expect(save.db.select().from(season).all().map(row => row.season)).toEqual([2026]);
  }, 30_000);

  it('keeps an early completed Finals in the offseason across consecutive days', () => {
    const save = fixture({ financials: 'scale' });
    save.db.update(saveMeta).set({ currentDate: '2027-06-03' }).run();
    const draft = (_save: typeof save, year: number) => ({ year, complete: false, unresolvedPickIds: [] });
    expect(advanceOffseason(save, draft, 'day').to).toBe('2027-06-04');
    expect(advanceOffseason(save, draft, 'day').to).toBe('2027-06-05');
    expect(save.db.select().from(season).get()!.phase).toBe('POST_FINALS_PRE_DRAFT');
  });
  it('uses the same versioned D projection for rookie terms without rewriting it', () => {
    const save = fixture({ financials: 'none' });
    const lf = deriveLeagueFinancials(2027, 170_000_000, { isProjection: true });
    const projection = { version: 1, season: 2027, growth: 0.07, priorCap: 160_000_000, date: '2027-06-20', lf };
    const settings = save.db.select().from(saveMeta).get()!.settings;
    save.db.update(saveMeta).set({ settings: { ...settings, offseason: { financials: { 2027: projection } } } }).run();
    const before = changes(save);
    expect(nextSeasonFinancials(save, 2027)?.lf).toEqual(lf);
    expect(resolveFinancials(save, 2027, () => testRookieScale())).toMatchObject({ ok: true, lf, projected: true });
    expect(resolveFinancials(save, 2027)).toMatchObject({ ok: false, reason: expect.stringMatching(/rookie scale is not loaded/) });
    expect(changes(save)).toBe(before);
    expect(save.db.select().from(saveMeta).get()!.settings.offseason).toEqual({ financials: { 2027: projection } });
  });

  it('shares legacy flat projections and rejects malformed or mismatched nested figures', () => {
    const save = fixture({ financials: 'scale' });
    const fin = resolveFinancials(save, 2027);
    expect(fin.ok).toBe(true);
    if (!fin.ok) throw new Error(fin.reason);
    expect(nextSeasonFinancials(save, 2027)?.lf).toEqual(fin.lf);
    for (const bad of [
      { version: 1, season: 2027, lf: { cap: 170_000_000 } },
      { version: 1, season: 2027, lf: deriveLeagueFinancials(2028, 170_000_000) },
    ]) {
      const settings = save.db.select().from(saveMeta).get()!.settings;
      save.db.update(saveMeta).set({ settings: { ...settings, offseason: { financials: { 2027: bad } } } }).run();
      expect(nextSeasonFinancials(save, 2027)).toBeNull();
      expect(resolveFinancials(save, 2027)).toMatchObject({ ok: false, reason: expect.stringMatching(/malformed/) });
    }
    insertFinancialsRow(save, 2026, testRookieScale());
    expect(nextSeasonFinancials(save, 2026)?.source).toBe('PROJECTED');
    save.db.update(leagueFinancials).set({ isProjection: false }).where(eq(leagueFinancials.season, 2026)).run();
    expect(nextSeasonFinancials(save, 2026)?.source).toBe('LEAGUE');
  });

  it('labels a persisted projected league row as projected rather than published', () => {
    const save = fixture({ financials: 'none' });
    insertFinancialsRow(save, 2026, []);
    expect(nextSeasonFinancials(save, 2026)?.source).toBe('PROJECTED');
  });

  it('advances past a completed draft and processes CPU contracts while user decisions remain open', () => {
    const save = fixture({ financials: 'scale', secondRound: 'published' });
    runDraft(save);
    save.db.update(saveMeta).set({ currentDate: '2027-06-24' }).run();
    save.db.update(season).set({ phase: 'DRAFT' }).where(eq(season.season, 2026)).run();
    const preview = offseasonView(save);
    expect(preview.calendar.canAdvance).toBe(true);
    expect(preview.readiness.blockers).toContainEqual(expect.objectContaining({ code: 'ROOKIE_CONTRACTS_PENDING' }));
    expect(preview.readiness.blockers).not.toContainEqual(expect.objectContaining({ code: 'DRAFT_INCOMPLETE' }));
    expect(save.db.select().from(contract).all()).toHaveLength(0);
    expect(advanceOffseason(save, draftReadiness, 'day')).toMatchObject({ to: '2027-06-25', daysAdvanced: 1 });
    expect(draftRoomView(save)).toMatchObject({ status: 'COMPLETE', reason: null, onClock: null });
    expect(save.db.select().from(contract).all()).toHaveLength(28);
    expect(draftReadiness(save, 2027)).toMatchObject({ complete: false, pendingRookieContracts: 2 });
    expect(offseasonView(save).readiness.canStartNextSeason).toBe(false);
    for (const right of draftRights(save, 2027).rights.filter((r) => r.isUser && r.round === 1)) {
      expect(right.status).toBe('UNSIGNED');
      retainDraftRights(save, { playerId: right.playerId });
    }
    expect(draftReadiness(save, 2027).complete).toBe(true);
    expect(save.db.select().from(saveMeta).get()!.settings).toMatchObject({ unrelated: { keep: true } });
  });

  it('keeps the offseason calendar available while rookie hold amounts are waiting for a saved scale', () => {
    const save = fixture({ financials: 'no-scale', secondRound: 'published' });
    runDraft(save);
    insertFinancialsRow(save, 2026, []);
    save.db.update(leagueFinancials).set({ cap: 164_961_000, isProjection: false }).run();
    save.db.update(saveMeta).set({ currentDate: '2027-06-24' }).run();
    save.db.update(season).set({ phase: 'DRAFT' }).run();

    const before = offseasonView(save);
    expect(before.calendar.canAdvance).toBe(true);
    expect(before.freeAgency).toMatchObject({ open: false, team: null, reason: expect.stringContaining('rookie salary scale') });
    expect(advanceOffseason(save, draftReadiness, 'milestone')).toMatchObject({
      to: '2027-06-29', daysAdvanced: 5, stoppedReason: 'COMPLETED', stopDetail: 'Reached the next milestone: Option deadline.',
    });
    expect(advanceOffseason(save, draftReadiness, 'milestone')).toMatchObject({
      to: '2027-07-01', daysAdvanced: 2, stoppedReason: 'COMPLETED',
    });
    const after = offseasonView(save);
    expect(after.freeAgency).toMatchObject({ open: true, reason: null, team: { teamId: 'T05' } });
    save.db.update(saveMeta).set({ currentDate: '2027-10-03' }).run();
    save.db.update(season).set({ phase: 'OFFSEASON_LATE' }).run();
    expect(advanceOffseason(save, draftReadiness, 'milestone')).toMatchObject({
      to: '2027-10-04', daysAdvanced: 1, stoppedReason: 'ROLLOVER_REQUIRED',
    });
  });
});
