import { afterEach, expect, it } from 'vitest';
import { deriveLeagueFinancials } from '@nba/cba';
import { eq } from 'drizzle-orm';
import { contract, contractYear, game, person, player, playerSeasonStats, rosterSlot, saveMeta, season, team, openSaveDb, type SaveHandle } from '@nba/schema';
import { cleanup, fixture, runDraft } from '../draft/testFixture.js';
import { draftRights, resolveCpuRookieRights, retainDraftRights } from '../draft/rookies.js';
import { draftReadiness } from '../draft/service.js';
import { writeOffseasonSettings } from '../offseason/store.js';
import { advanceOffseason } from '../offseason/calendar.js';
import { startNextSeason } from '../offseason/rollover.js';
import { historyArchiveView } from './archive.js';
import { archiveFranchiseSeason, franchiseHistory } from './franchiseHistory.js';
afterEach(cleanup);
function ready() {
  const s = fixture({ financials: 'scale', secondRound: 'published' });
  runDraft(s);
  for (const r of draftRights(s, 2027).rights.filter(r => r.isUser && r.round === 1)) retainDraftRights(s, { playerId: r.playerId });
  resolveCpuRookieRights(s, 2027);
  expect(draftReadiness(s, 2027).complete).toBe(true);
  const divisions = ['ATLANTIC', 'CENTRAL', 'SOUTHEAST', 'NORTHWEST', 'PACIFIC', 'SOUTHWEST'] as const;
  for (const [i, t] of s.db.select().from(team).all().entries()) {
    s.db.update(team).set({ division: divisions[Math.floor(i / 5)]! }).where(eq(team.id, t.id)).run();
    const n = s.db.select().from(contract).where(eq(contract.teamId, t.id)).all().length;
    for (let j = n; j < 14; j++) {
      const id = `vet-${t.id}-${j}`;
      s.db.insert(person).values({ id, firstName: 'Known', lastName: id, nationality: [], kind: 'PLAYER' }).run();
      s.db.insert(player).values({ personId: id, positions: ['SF'], yos: 5, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
      s.db.insert(contract).values({ id: `c-${id}`, playerId: id, teamId: t.id, type: 'STANDARD', mechanism: 'CAP_ROOM', signedDate: '2026-07-06', startSeason: 2026,
        tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false }).run();
      for (const year of [2026, 2027]) s.db.insert(contractYear).values({ id: `c-${id}-${year}`, contractId: `c-${id}`, teamId: t.id, season: year, baseSalary: 3_000_000,
        capHit: 3_000_000, taxHit: 3_000_000, guaranteeType: 'FULL', guaranteeAmount: 3_000_000, optionType: 'NONE', likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false }).run();
      s.db.insert(rosterSlot).values({ id: `slot-${id}`, playerId: id, teamId: t.id, slotType: 'STANDARD', since: '2026-07-06', twoWayActiveGames: 0, isInactive: false }).run();
    }
  }
  const lf = deriveLeagueFinancials(2027, 170_000_000, { isProjection: true });
  writeOffseasonSettings(s, o => ({ ...o, financials: { 2027: { version: 1, season: 2027, growth: 170_000_000 / 164_961_000 - 1, priorCap: 164_961_000, date: '2027-06-20', lf } } }));
  advanceOffseason(s, draftReadiness, 'day');
  s.db.update(saveMeta).set({ currentDate: '2027-10-04' }).run();
  s.db.update(season).set({ phase: 'OFFSEASON_LATE' }).where(eq(season.season, 2026)).run();
  // Historical game must survive unchanged, including its score and stable id.
  s.db.insert(game).values({ id: '2026-old', season: 2026, seasonType: 'REGULAR_SEASON', date: '2027-04-01', homeTeamId: 'T00', awayTeamId: 'T15',
    homeScore: 101, awayScore: 99, neutralSite: false, status: 'FINAL', isPlayoffs: false, isCupGame: false, userInvolved: false }).run();
  s.db.insert(playerSeasonStats).values({ playerId: 'vet-T05-0', season: 2026, teamId: 'T05', seasonType: 'REGULAR_SEASON', gp: 82, gs: 50, secondsDs: 999_000,
    pts: 1001, fgm: 401, fga: 900, fg3m: 80, fg3a: 220, ftm: 119, fta: 150, orb: 90, drb: 250, ast: 180, stl: 50, blk: 20, tov: 100, pf: 150, plusMinus: 99 }).run();
  return s;
}
it('retains multiple archived seasons across a real rollover, replay and reopen', () => {
  const s = ready();
  // Deliberately arranged archived evidence; no historical season simulation is implied.
  const row = s.db.select().from(playerSeasonStats).get()!;
  s.db.insert(playerSeasonStats).values({ ...row, season: 2025, pts: 777 }).run();
  const before = [2025, 2026].map(year => historyArchiveView(s, year));
  expect(startNextSeason(s, { season: 2026 }).applied).toBe(true);
  const archived = franchiseHistory(s);
  expect(archived.seasons['2026:T05']!.production[0]!.totals.points).toBe(1001);
  expect(archived.records['T05:CAREER:points']!.holders[0]!.value).toBe(1001);
  expect(archived.seasons['2026:T05']!.financials.taxAssessment).toBeNull();
  for (const [i, year] of [2025, 2026].entries()) {
    const view = historyArchiveView(s, year);
    // The then-active 2026 view listed not-yet-played teams as 0-0 placeholders; archived seasons list only recorded rows.
    const recorded = year === 2026 ? before[i]!.standings.filter(r => r.ppg !== null) : before[i]!.standings;
    expect({ ...view, asOf: before[i]!.asOf, seasons: before[i]!.seasons }).toEqual({ ...before[i], standings: recorded });
  }
  expect(startNextSeason(s, { season: 2026 }).applied).toBe(false);
  expect(franchiseHistory(s)).toEqual(archived);
  const reopened = openSaveDb(s.sqlite.serialize());
  try { expect(historyArchiveView(reopened, 2025)).toEqual(historyArchiveView(s, 2025)); expect(franchiseHistory(reopened)).toEqual(archived); } finally { reopened.close(); }
}, 60000);

it('archives franchise-only career totals, immutable evidence, ties and breaks atomically', () => {
  const s = ready();
  const meta = s.db.select().from(saveMeta).get()!;
  const off = (meta.settings.offseason ?? {}) as Record<string, unknown>;
  const assessment = { status: 'ASSESSED', date: '2027-04-15', measurement: 'TEAM_LAST_REGULAR_SEASON_GAME_BOOKS', financials: { tax: 200_000_000 }, teams: { T05: { salary: 220_000_000, taxBill: 30_000_000 } } };
  s.db.update(saveMeta).set({ settings: { ...meta.settings, offseason: { ...off, seasonTaxAssessments: { 2026: assessment } } } }).run();
  const row = s.db.select().from(playerSeasonStats).get()!;
  s.db.insert(playerSeasonStats).values({ ...row, teamId: 'T06', pts: 9000 }).run();
  expect(() => s.sqlite.transaction(() => { archiveFranchiseSeason(s, 2026, '2027-10-04'); throw new Error('rollback'); })()).toThrow('rollback');
  expect(Object.keys(franchiseHistory(s).seasons)).toHaveLength(0);
  s.sqlite.transaction(() => archiveFranchiseSeason(s, 2026, '2027-10-04'))();
  const original = franchiseHistory(s).seasons['2026:T05'];
  expect(original!.financials.taxAssessment).toMatchObject({ measurement: 'TEAM_LAST_REGULAR_SEASON_GAME_BOOKS', team: { salary: 220_000_000, taxBill: 30_000_000 } });
  s.db.insert(playerSeasonStats).values({ ...row, season: 2027 }).run();
  s.sqlite.transaction(() => archiveFranchiseSeason(s, 2027, '2028-10-04'))();
  const h = franchiseHistory(s);
  expect(h.records['T05:CAREER:points']!.holders[0]!.value).toBe(2002);
  expect(h.milestones['2027:T05:CAREER:points']).toMatchObject({ result: 'BROKEN', previous: [{ value: 1001 }], holders: [{ value: 2002 }] });
  expect(h.milestones['2027:T05:SINGLE_SEASON:points']!.result).toBe('TIED');
  s.db.update(playerSeasonStats).set({ pts: 1 }).run();
  writeOffseasonSettings(s, o => ({ ...o, seasonTaxAssessments: {} }));
  s.sqlite.transaction(() => archiveFranchiseSeason(s, 2026, '2099-01-01'))();
  expect(franchiseHistory(s).seasons['2026:T05']).toEqual(original);
  expect(franchiseHistory(s).milestones).toEqual(h.milestones);
}, 60000);
