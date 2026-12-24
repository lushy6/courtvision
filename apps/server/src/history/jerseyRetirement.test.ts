import { afterEach, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { inboxMessage, openSaveDb, person, player, playerSeasonStats, rosterSlot, saveMeta } from '@nba/schema';
import { cleanup, fixture } from '../draft/testFixture.js';
import { archiveFranchiseSeason, franchiseHistory } from './franchiseHistory.js';
import { assignArrivalJersey, signatureNumberSeason, holdJerseyRetirementCeremonies, jerseyRetirementReport, rafters } from './jerseyRetirement.js';
import { franchiseCareerScoreBreakdown, scoreFranchiseCareer, type CareerSeason } from './preSaveCareers.js';
import { historicalJerseyAvailability, recordedJerseyNumber } from './leagueHistoryBaseline.js';
import { savedSettings } from '../save/settingsMemo.js';
import { seedLeagueHistoryBaseline, readLeagueHistoryBaseline } from './leagueHistoryBaseline.js';
import type { LeagueFile } from '@nba/league-import';
import { awardLeague } from '../awards/officialAwardHistory.fixture.js';

afterEach(cleanup);

it('exposes ceremony rubric points and provenance without changing eligibility or saved records', () => {
  const s = ceremonyFixture();
  s.sqlite.transaction(() => holdJerseyRetirementCeremonies(s, 2030, '2031-10-04'))();
  const before = structuredClone(rafters(s));
  const report = jerseyRetirementReport(s);
  expect(report.find(c => c.playerId === 'legend')).toMatchObject({ player: 'legend Player', teamId: 'T05', number: '12', trigger: 'SCORE_20', points: 21,
    breakdown: { seasons: 5, allStar: 0, allNba: 16, mvp: 0, finalsMvp: 0, titles: 0, franchiseTop3: 0 },
    sourcePoints: { preSave: 0, inSave: 21 }, sourceShare: { preSave: 0, inSave: 1 } });
  expect(rafters(s)).toEqual(before);
});

it('preserves the capped rubric and title tiebreak while splitting overlapping evidence once', () => {
  const rows: CareerSeason[] = Array.from({ length: 15 }, (_, i) => ({ season: 2010 + i, games: 82, points: 1, rebounds: 1, assists: 1,
    allStar: i === 14, allNba: i === 14 ? 1 : null, mvp: i === 14, finalsMvp: i === 14, championship: i === 14, number: '12' }));
  const score = franchiseCareerScoreBreakdown(rows, new Set([2024]));
  expect(score).toMatchObject({ points: 35, qualifies: true, breakdown: { seasons: 12, allStar: 2, allNba: 4, mvp: 6, finalsMvp: 5, titles: 6, franchiseTop3: 0 }, sourcePoints: { preSave: 12, inSave: 23 } });
  expect(score.sourceShare.preSave + score.sourceShare.inSave).toBe(1);
  expect(scoreFranchiseCareer(rows)).toEqual({ points: 35, qualifies: true });
  const tie = rows.slice(0, 5).map((r, i) => ({ ...r, allStar: i === 0, allNba: i === 0 ? 1 as const : null, mvp: i === 0, championship: i === 1 }));
  // 5 seasons + 2 All-Star + 4 All-League + 6 MVP + 4 title = 21; remove All-Star for the title tiebreak.
  tie[0]!.allStar = false;
  expect(scoreFranchiseCareer(tie)).toEqual({ points: 19, qualifies: true });
  tie[1]!.championship = false;
  expect(scoreFranchiseCareer(tie)).toEqual({ points: 15, qualifies: false });
});

it('reports the title tiebreak trigger for a qualifying 19-point ceremony', () => {
  const s = ceremonyFixture();
  const history = structuredClone(franchiseHistory(s));
  for (const year of [2026, 2027, 2028, 2029, 2030]) {
    const row = history.seasons[`${year}:T05`]!;
    row.awards = row.awards.filter(a => a.playerId !== 'legend');
    if (year === 2026) row.awards.push({ playerId: 'legend', type: 'MVP', origin: 'SIMULATED_FINAL', franchiseEvidence: 'SEASON_STATS' },
      { playerId: 'legend', type: 'ALL_NBA_1', origin: 'SIMULATED_FINAL', franchiseEvidence: 'SEASON_STATS' });
    if (year === 2027) row.championshipContributors.push('legend');
  }
  s.db.update(saveMeta).set({ settings: { ...savedSettings(s), franchiseHistory: history } }).run();
  s.sqlite.transaction(() => holdJerseyRetirementCeremonies(s, 2030, '2031-10-04'))();
  expect(jerseyRetirementReport(s).find(c => c.playerId === 'legend')).toMatchObject({ points: 19, trigger: 'TIEBREAK_19_TITLE', qualifies: true });
});
function ceremonyFixture() {
  const s = fixture();
  for (const [id, number] of [['legend', 12], ['incumbent', 12], ['missing', null], ['arrival', 12]] as const) {
    s.db.insert(person).values({ id, firstName: id, lastName: 'Player', nationality: [], kind: 'PLAYER' }).run();
    s.db.insert(player).values({ personId: id, positions: ['SF'], yos: 10, noTradeClause: false, injuryStatus: 'HEALTHY', jerseyNumber: number, retiredSeason: id === 'legend' || id === 'missing' ? 2030 : null }).run();
    if (id === 'legend' || id === 'incumbent') s.db.insert(rosterSlot).values({ id: `slot-${id}`, playerId: id, teamId: 'T05', slotType: 'STANDARD', since: '2026-07-01', twoWayActiveGames: 0, isInactive: false }).run();
  }
  for (let year = 2026; year <= 2030; year++) {
    for (const id of ['legend', 'missing']) s.db.insert(playerSeasonStats).values({ playerId: id, season: year, teamId: 'T05', seasonType: 'REGULAR_SEASON',
      gp: 82, gs: 82, secondsDs: 1000, pts: 2000, fgm: 0, fga: 0, fg3m: 0, fg3a: 0, ftm: 0, fta: 0, orb: 1, drb: 2, ast: 3, stl: 4, blk: 5, tov: 0, pf: 0, plusMinus: 0 }).run();
    s.sqlite.transaction(() => archiveFranchiseSeason(s, year, `${year + 1}-10-04`))();
  }
  // V2 needs 20 points: five seasons plus four first-team selections gives 21.
  const history = structuredClone(franchiseHistory(s));
  for (const year of [2026, 2027, 2028, 2029]) for (const id of ['legend', 'missing']) history.seasons[`${year}:T05`]!.awards.push({ playerId: id, type: 'ALL_NBA_1', origin: 'SIMULATED_FINAL', franchiseEvidence: 'SEASON_STATS' });
  const meta = s.db.select().from(saveMeta).get()!;
  s.db.update(saveMeta).set({ settings: { ...meta.settings, franchiseHistory: history } }).run();
  s.db.delete(rosterSlot).where(eq(rosterSlot.playerId, 'legend')).run();
  return s;
}

it('holds evidenced ceremonies with permanent locks, explicit incumbent exceptions, replay/reopen safety and rollback', () => {
  const s = ceremonyFixture();
  expect(() => holdJerseyRetirementCeremonies(s, 2030, '2031-10-04')).toThrow('transaction');
  expect(() => s.sqlite.transaction(() => { holdJerseyRetirementCeremonies(s, 2030, '2031-10-04'); throw new Error('rollback'); })()).toThrow('rollback');
  expect(rafters(s)).toEqual({});
  s.sqlite.transaction(() => holdJerseyRetirementCeremonies(s, 2030, '2031-10-04'))();
  const saved = rafters(s);
  expect(saved['T05:legend:12']).toMatchObject({ status: 'COMPLETED', number: '12', season: 2030, grandfathered: ['incumbent'], tenureSeasons: [2026, 2027, 2028, 2029, 2030] });
  expect(saved['T05:missing:UNAVAILABLE']).toMatchObject({ status: 'UNAVAILABLE', number: null, numberEvidence: null });
  expect(historicalJerseyAvailability(s, 'T05', '12', 'arrival').available).toBe(false);
  expect(historicalJerseyAvailability(s, 'T05', '12', 'incumbent').available).toBe(true);
  expect(recordedJerseyNumber(s, 'T05', 'incumbent')).toBe('12');
  expect(historicalJerseyAvailability(s, 'T06', '12', 'arrival').available).not.toBe(false);
  s.sqlite.transaction(() => assignArrivalJersey(s, 'T05', 'arrival'))();
  expect(recordedJerseyNumber(s, 'T05', 'arrival')).not.toBe('12');
  s.db.delete(rosterSlot).where(eq(rosterSlot.playerId, 'incumbent')).run();
  expect(historicalJerseyAvailability(s, 'T05', '12', 'incumbent').available).toBe(false);
  s.sqlite.transaction(() => assignArrivalJersey(s, 'T05', 'incumbent'))();
  expect(recordedJerseyNumber(s, 'T05', 'incumbent')).not.toBe('12');
  // Distinct 0/00 assignments survive the legacy numeric player column.
  s.db.update(player).set({ jerseyNumber: 0 }).where(eq(player.personId, 'incumbent')).run();
  s.db.insert(rosterSlot).values({ id: 'slot-incumbent', playerId: 'incumbent', teamId: 'T05', slotType: 'STANDARD', since: '2031-10-04', twoWayActiveGames: 0, isInactive: false }).run();
  s.db.update(player).set({ jerseyNumber: 0 }).where(eq(player.personId, 'arrival')).run();
  s.sqlite.transaction(() => assignArrivalJersey(s, 'T05', 'arrival'))();
  expect(recordedJerseyNumber(s, 'T05', 'arrival')).toBe('00');
  s.sqlite.transaction(() => holdJerseyRetirementCeremonies(s, 2030, '2031-10-04'))();
  expect(rafters(s)).toEqual(saved);
  expect(s.db.select().from(inboxMessage).all().filter(m => m.id.startsWith('jersey-ceremony:'))).toHaveLength(2);
  const restored = openSaveDb(s.sqlite.serialize());
  try { expect(rafters(restored)).toEqual(saved); expect(historicalJerseyAvailability(restored, 'T05', '12', 'arrival').available).toBe(false); expect(recordedJerseyNumber(restored, 'T05', 'arrival')).toBe('00'); } finally { restored.close(); }
});

it('scores championship contributions with the V2 franchise rubric', () => {
  const s = ceremonyFixture();
  const meta = s.db.select().from(saveMeta).get()!;
  const history = structuredClone(franchiseHistory(s));
  // Four contributor titles plus five seasons = 21; the old two-title cutoff is replaced.
  for (const season of Object.values(history.seasons)) { season.awards = []; if (season.teamId === 'T05' && [2027, 2028, 2029, 2030].includes(season.season)) season.championshipContributors = ['legend']; }
  s.db.update(saveMeta).set({ settings: { ...meta.settings, franchiseHistory: history } }).run();
  s.sqlite.transaction(() => holdJerseyRetirementCeremonies(s, 2030, '2031-10-04'))();
  expect(Object.values(rafters(s))).toHaveLength(1);
  expect(rafters(s)['T05:legend:12']!.championshipSeasons).toEqual([2027, 2028, 2029, 2030]);
});

it('catches up earlier save retirees once and preserves existing ceremony records', () => {
  const s = ceremonyFixture();
  s.db.update(player).set({ retiredSeason: 2029 }).where(eq(player.personId, 'legend')).run();
  // Four observed seasons are below the gate, so this older retiree is processed without a ceremony.
  s.sqlite.transaction(() => holdJerseyRetirementCeremonies(s, 2031, '2032-10-04'))();
  expect(rafters(s)['T05:missing:UNAVAILABLE']).toBeDefined();
  expect(rafters(s)['T05:legend:12']).toBeUndefined();
  expect(savedSettings(s).franchiseRafters).toMatchObject({ catchUpProcessed: true });
  // Altering an already processed old retirement cannot cause another catch-up.
  s.db.update(player).set({ retiredSeason: 2030 }).where(eq(player.personId, 'legend')).run();
  const before = structuredClone(rafters(s));
  s.sqlite.transaction(() => holdJerseyRetirementCeremonies(s, 2032, '2033-10-04'))();
  expect(rafters(s)).toEqual(before);
  const reopened = openSaveDb(s.sqlite.serialize());
  try {
    reopened.sqlite.transaction(() => holdJerseyRetirementCeremonies(reopened, 2032, '2033-10-04'))();
    expect(rafters(reopened)).toEqual(before);
  } finally { reopened.close(); }
});

it('preserves legacy rafters and catches up a missing ceremony for an earlier retiree', () => {
  const s = ceremonyFixture();
  s.sqlite.transaction(() => holdJerseyRetirementCeremonies(s, 2030, '2031-10-04'))();
  const legend = structuredClone(rafters(s)['T05:legend:12']!);
  // Recreate the pre-V2 flat settings shape, with one ceremony still outstanding.
  s.db.update(saveMeta).set({ settings: { ...savedSettings(s), franchiseRafters: { [legend.id]: legend } } }).run();
  s.db.delete(inboxMessage).where(eq(inboxMessage.id, 'jersey-ceremony:T05:missing:UNAVAILABLE')).run();
  s.sqlite.transaction(() => holdJerseyRetirementCeremonies(s, 2031, '2032-10-04'))();
  expect(rafters(s)[legend.id]).toEqual(legend);
  expect(rafters(s)['T05:missing:UNAVAILABLE']).toMatchObject({ season: 2031, status: 'UNAVAILABLE' });
  expect(s.db.select().from(inboxMessage).all().filter(m => m.id.startsWith('jersey-ceremony:'))).toHaveLength(2);
});

it.skip('automatically fulfills announced honors with the announced number regardless of tenure or score', () => {
  const s = ceremonyFixture();
  s.db.insert(person).values({ id: 'announcement-only', firstName: 'Kevin', lastName: 'Love', nationality: [], kind: 'PLAYER' }).run();
  s.db.insert(player).values({ personId: 'announcement-only', positions: ['PF'], yos: 10, noTradeClause: false, injuryStatus: 'HEALTHY', jerseyNumber: 42, retiredSeason: 2030 }).run();
  const league = { ...awardLeague(), players: [] } as unknown as LeagueFile;
  s.sqlite.transaction(() => seedLeagueHistoryBaseline(s, league, '2026-07-01'))();
  expect(readLeagueHistoryBaseline(s)?.snapshot.franchises.find(f => f.teamId === 'CLE')?.announcedJerseys).toHaveLength(1);
  s.sqlite.transaction(() => holdJerseyRetirementCeremonies(s, 2030, '2031-10-04'))();
  expect(rafters(s)['CLE:announcement-only:0']).toMatchObject({ number: '0', status: 'COMPLETED', tenureSeasons: [] });
  expect(jerseyRetirementReport(s).find(c => c.playerId === 'announcement-only')).toMatchObject({ trigger: 'ANNOUNCED', points: 0,
    sourcePoints: { preSave: 0, inSave: 0 }, sourceShare: { preSave: 0, inSave: 0 } });
  expect(readLeagueHistoryBaseline(s)?.snapshot.franchises.find(f => f.teamId === 'CLE')?.announcedJerseys).toHaveLength(0);
  s.sqlite.transaction(() => holdJerseyRetirementCeremonies(s, 2030, '2031-10-04'))();
  expect(Object.values(rafters(s)).filter(e => e.playerId === 'announcement-only')).toHaveLength(1);
});

it('reads the growing settings document at most twice when assigning around occupied and retired numbers', () => {
  const s = ceremonyFixture();
  s.sqlite.transaction(() => holdJerseyRetirementCeremonies(s, 2030, '2031-10-04'))();
  const prepare = vi.spyOn(s.sqlite, 'prepare');
  try {
    const history = savedSettings(s).franchiseHistory;
    s.sqlite.transaction(() => assignArrivalJersey(s, 'T05', 'arrival'))();
    const documentReads = prepare.mock.calls.filter(([sql]) => /select\s.*\bsettings\b.*\bfrom\s+"?save_meta"?/i.test(sql));
    expect(documentReads.length).toBeLessThanOrEqual(2);
    expect(savedSettings(s).franchiseHistory).toBe(history);
    expect(recordedJerseyNumber(s, 'T05', 'arrival')).not.toBe('12');
  } finally { prepare.mockRestore(); }
});

it('keeps exact numeric arrivals out of the growing settings document and still persists 00 overrides', () => {
  const s = ceremonyFixture();
  const before = savedSettings(s);
  s.sqlite.transaction(() => assignArrivalJersey(s, 'T06', 'arrival'))();
  expect(recordedJerseyNumber(s, 'T06', 'arrival')).toBe('12');
  expect(savedSettings(s)).toEqual(before);
  // A zero occupied by a teammate requires the distinct string 00, including after reopen.
  s.db.update(player).set({ jerseyNumber: 0 }).where(eq(player.personId, 'incumbent')).run();
  s.db.update(player).set({ jerseyNumber: 0 }).where(eq(player.personId, 'arrival')).run();
  s.sqlite.transaction(() => assignArrivalJersey(s, 'T05', 'arrival'))();
  expect(recordedJerseyNumber(s, 'T05', 'arrival')).toBe('00');
  expect((savedSettings(s).jerseyAssignments as Record<string, string>)['T05:arrival']).toBe('00');
  const reopened = openSaveDb(s.sqlite.serialize());
  try { expect(recordedJerseyNumber(reopened, 'T05', 'arrival')).toBe('00'); } finally { reopened.close(); }
  // Reassigning 00 must correct the old override when a move makes 0 available.
  s.db.delete(rosterSlot).where(eq(rosterSlot.playerId, 'incumbent')).run();
  const settings = savedSettings(s);
  s.db.update(saveMeta).set({ settings: { ...settings, jerseyAssignments: { ...(settings.jerseyAssignments as object), 'T05:arrival': '00' } } }).run();
  s.db.insert(rosterSlot).values({ id: 'occupy-00', playerId: 'missing', teamId: 'T05', slotType: 'STANDARD', since: '2031-10-04', twoWayActiveGames: 0, isInactive: false }).run();
  s.db.update(player).set({ jerseyNumber: 0 }).where(eq(player.personId, 'missing')).run();
  s.db.update(saveMeta).set({ settings: { ...savedSettings(s), jerseyAssignments: { ...(savedSettings(s).jerseyAssignments as object), 'T05:missing': '00' } } }).run();
  s.sqlite.transaction(() => assignArrivalJersey(s, 'T05', 'arrival'))();
  expect(recordedJerseyNumber(s, 'T05', 'arrival')).toBe('0');
});

it('retires the signature franchise number, not a late in-save renumber', () => {
  const s = (season: number, number: string | null) => ({ season, number });
  expect(signatureNumberSeason([s(2015, '1'), s(2016, '1'), s(2017, '1'), s(2027, '15')])?.number).toBe('1');
  expect(signatureNumberSeason([s(2010, '24'), s(2011, '24'), s(2014, '13'), s(2015, '13')])).toEqual(s(2015, '13'));
  expect(signatureNumberSeason([s(2010, '24'), s(2011, '24'), s(2012, '24'), s(2014, '13')])).toEqual(s(2012, '24'));
  expect(signatureNumberSeason([s(2020, null)])).toBeUndefined();
});
