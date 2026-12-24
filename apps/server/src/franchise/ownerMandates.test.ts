import { afterEach, expect, it } from 'vitest';
import { game, injury, openSaveDb, person, player, rosterSlot, saveMeta, season, teamSeasonStats, type SaveHandle } from '@nba/schema';
import Fastify from 'fastify';
import { fixture, cleanup, changes, tempPath, track } from '../draft/testFixture.js';
import { ensureFranchiseOwners } from './ownerService.js';
import { ensureOwnerProfiles, type FranchiseOwnerProfile } from './ownerProfiles.js';
import { initialGmCareer } from './gmCareer.js';
import { commitOwnerMandate, commitmentTerms, ensureOwnerMandates, ownerOffice, proposedGoals, seatForTrust, seasonReview,
  ownershipState, recordOwnerDeadline, requestOwnerRelief, reviewOwnerSeason, setOwnerSandbox, writeOwnership,
  type MandateEvidence, type ReviewEvidence, type MandatePackage } from './ownerMandates.js';
import { registerOwnerMandateRoutes } from './ownerMandateRoutes.js';

afterEach(cleanup);
export function setupOwner(path?: string): SaveHandle {
  const s = fixture({ open: false, ...(path ? { path } : {}) });
  const meta = s.db.select().from(saveMeta).get()!;
  s.db.update(saveMeta).set({ currentDate: '2026-10-01', settings: { ...meta.settings,
    gmCareer: initialGmCareer('T05', '2026-10-01'), coachingEcosystem: { version: 1, budgets: { T05: 10_000_003 }, profiles: {}, receipts: {} } } }).run();
  ensureFranchiseOwners(s); ensureOwnerProfiles(s); ensureOwnerMandates(s);
  return s;
}
const profile: FranchiseOwnerProfile = { spending: 'PRAGMATIC_CONTENDER', patience: 'BALANCED_STEADY', intervention: 'HANDS_OFF', protectedPlayerId: null, rationale: 'test', source: 'GAME' };
const evidence: MandateEvidence = { rank: 1, averageAge: 27, priorNetRating: 0, apron: 'BELOW_SECOND', payroll: 100, topTwo: [], roster: [] };
it('generates exactly three supported goals in all five tiers without inventing a missing baseline', () => {
  for (const [rank, expected] of [[1, 'FINALS'], [8, 'CONTENDER'], [15, 'PLAYOFFS'], [21, 'GROWTH'], [28, 'REBUILD']] as const) {
    const goals = proposedGoals({ ...evidence, rank }, profile);
    expect(goals).toHaveLength(3); expect(goals.map(g => g.category)).toEqual(['COMPETITIVE', 'FINANCIAL', 'DEVELOPMENT']);
    expect(goals[0]!.target).toBe(expected);
  }
  expect(proposedGoals({ ...evidence, rank: 21, priorNetRating: null }, profile)[0]!.target).toBe('REBUILD');
  expect(proposedGoals({ ...evidence, rank: 10, apron: 'SECOND' }, profile)[0]!.target).toBe('FINALS');
  expect(proposedGoals({ ...evidence, rank: 20 }, { ...profile, spending: 'BLANK_CHECK_BILLIONAIRE' })[0]!.target).toBe('PLAYOFFS');
  expect(proposedGoals({ ...evidence, rank: 3 }, { ...profile, spending: 'PENNY_PINCHER' })[1]!.target).toBe('APRON');
  expect(proposedGoals({ ...evidence, rank: 4 }, { ...profile, spending: 'PENNY_PINCHER' })[1]!.target).toBe('TAX');
});
it('persists one package, never writes on reads, and atomically grants the rounded 15% budget once', () => {
  const s = setupOwner(), first = ownerOffice(s), before = changes(s);
  ensureOwnerMandates(s); expect(ownerOffice(s)).toEqual(first); expect(changes(s)).toBe(before);
  const result = commitOwnerMandate(s, { choice: 'AGGRESSIVE', stateVersion: first.stateVersion, requestId: 'promise' });
  expect(result.trust).toBe(70); expect(result.budget).toBe(11_500_003);
  expect(result.package!.commitment).toMatchObject({ budgetBase: 10_000_003, budgetBonus: 1_500_000, penaltyMultiplier: 1.5 });
  const committed = changes(s);
  expect(commitOwnerMandate(s, { choice: 'AGGRESSIVE', requestId: 'promise' })).toEqual(result);
  expect(changes(s)).toBe(committed);
  expect(() => commitOwnerMandate(s, { choice: 'STANDARD', requestId: 'other' })).toThrow('different commitment');
});
it('rejects stale previews and rolls back budget and terms together on persistence failure', () => {
  const s = setupOwner(), preview = ownerOffice(s);
  expect(() => commitOwnerMandate(s, { choice: 'STANDARD', stateVersion: 'old', requestId: 'stale' })).toThrow('Stale');
  s.sqlite.exec("CREATE TRIGGER reject_owner_commit BEFORE UPDATE ON save_meta BEGIN SELECT RAISE(ABORT, 'injected persistence failure'); END");
  expect(() => commitOwnerMandate(s, { choice: 'AGGRESSIVE', stateVersion: preview.stateVersion, requestId: 'failure' })).toThrow('injected');
  expect(ownerOffice(s)).toEqual(preview);
});
it('retains a committed package across reopen and does not reroll after seed changes', () => {
  const path = tempPath(), s = setupOwner(path), first = ownerOffice(s);
  const result = commitOwnerMandate(s, { choice: 'STANDARD', stateVersion: first.stateVersion, requestId: 'persist' });
  s.close(); const reopened = track(openSaveDb(path));
  ensureOwnerMandates(reopened); expect(ownerOffice(reopened)).toEqual(result);
  reopened.db.update(saveMeta).set({ saveSeed: 999 }).run(); ensureOwnerMandates(reopened);
  expect(ownerOffice(reopened)).toEqual(result);
});
it('does not backdate midseason commitments or allow infeasible cautious budget conflicts', () => {
  const s = fixture({ open: false });
  const meta = s.db.select().from(saveMeta).get()!;
  s.db.update(saveMeta).set({ settings: { ...meta.settings, gmCareer: initialGmCareer('T05', '2027-06-20') } }).run();
  ensureFranchiseOwners(s); ensureOwnerProfiles(s); ensureOwnerMandates(s);
  expect(ownerOffice(s).package!.eligibility).toBe('MIDSEASON_UNAVAILABLE');
  expect(() => commitOwnerMandate(s, { choice: 'STANDARD', requestId: 'late' })).toThrow('closed');
  const pkg = { ...ownerOffice(s).package!, profile: { ...profile, spending: 'BLANK_CHECK_BILLIONAIRE' as const } };
  expect(() => commitmentTerms(pkg, 'CAUTIOUS')).toThrow('conflicts');
});
it('serves previews, commits through HTTP and blocks simulation before acceptance', async () => {
  const s = setupOwner(), app = Fastify(); registerOwnerMandateRoutes(app, s);
  app.post('/api/advance', async () => ({ ok: true }));
  expect((await app.inject({ method: 'POST', url: '/api/advance' })).statusCode).toBe(409);
  const preview = (await app.inject('/api/owner-office')).json();
  expect((await app.inject({ method: 'POST', url: '/api/owner-office/commit', payload: { choice: 'STANDARD', requestId: 'http', stateVersion: preview.stateVersion } })).statusCode).toBe(200);
  expect((await app.inject({ method: 'POST', url: '/api/advance' })).statusCode).toBe(200);
  await app.close();
});

const finalEvidence: ReviewEvidence = { date: '2027-10-01', gp: 82, wins: 60, leagueRank: 1, conferenceRank: 1,
  netRating: 8, defenseRank: 1, playoffRound: 4, championship: true, playoffSeriesWins: 4, payroll: 100, tax: 200, apron2: 300,
  financialSource: 'REGULAR_SEASON_CLOSING_BOOKS', completeSeason: true };
function promise(s: SaveHandle, choice: 'STANDARD' | 'AGGRESSIVE' = 'STANDARD') {
  const view = ownerOffice(s);
  return commitOwnerMandate(s, { choice, stateVersion: view.stateVersion, requestId: 'review-promise' }).package!;
}
function fullStats(s: SaveHandle, defenseRank = 1) {
  for (let i = 0; i < 30; i++) s.db.insert(teamSeasonStats).values({ teamId: `T${String(i).padStart(2, '0')}`, season: 2026, seasonType: 'REGULAR_SEASON', gp: 82, w: 40, l: 42,
    pts: 0, fgm: 0, fga: 0, fg3m: 0, fg3a: 0, ftm: 0, fta: 0, orb: 0, drb: 0, ast: 0, stl: 0, blk: 0, tov: 0, pf: 0,
    possessionsExact: 0, possessionsEstimate: 0, opp: {}, netRtg: 0, drtg: i === 5 ? defenseRank === 1 ? 90 : 140 : 110 + i }).run();
}
function reviewable(s: SaveHandle, success = true) {
  const pkg = promise(s), state = ownershipState(s)!;
  pkg.commitment!.goals = [
    { category: 'COMPETITIVE', target: success ? 'PLAY_IN' : 'TITLE', threshold: 1, label: 'test competitive' },
    { category: 'FINANCIAL', target: 'UNRESTRICTED', threshold: 1, label: 'test financial' },
    { category: 'DEVELOPMENT', target: 'DEFENSE', threshold: 10, label: 'test development' },
  ];
  state.packages[pkg.id] = pkg; writeOwnership(s, state); fullStats(s, success ? 1 : 30);
  return pkg;
}
it('rounds and clamps trust at every seat boundary', () => {
  for (const [trust, seat] of [[-10, 'TERMINATED'], [14, 'TERMINATED'], [14.5, 'HOT_SEAT'], [15, 'HOT_SEAT'], [34, 'HOT_SEAT'], [35, 'LUKEWARM'], [54, 'LUKEWARM'], [55, 'SOLID'], [79, 'SOLID'], [80, 'UNTOUCHABLE'], [110, 'UNTOUCHABLE']] as const) expect(seatForTrust(trust)).toBe(seat);
});
it('requires both contender conditions and refuses to grade unknown closing evidence', () => {
  const s = setupOwner(), pkg = promise(s);
  pkg.commitment!.goals = proposedGoals({ ...evidence, rank: 8 }, profile);
  const pass = seasonReview(pkg, finalEvidence, 60, false);
  expect(pass.grade).toBe('A+'); expect(pass.finalTrust).toBe(100);
  expect(seasonReview(pkg, { ...finalEvidence, wins: 49 }, 60, false).goals[0]!.grade).toBe('PARTIAL');
  expect(seasonReview(pkg, { ...finalEvidence, playoffRound: 1 }, 60, false).goals[0]!.grade).toBe('PARTIAL');
  const unavailable = seasonReview(pkg, { ...finalEvidence, payroll: null }, 60, false);
  expect(unavailable.status).toBe('UNAVAILABLE'); expect(unavailable.delta).toBe(0); expect(unavailable.grade).toBeNull();
});
it('applies aggressive failure penalty once with the documented 60/20/20 rubric', () => {
  const s = setupOwner(), pkg = promise(s, 'AGGRESSIVE');
  pkg.commitment!.goals = proposedGoals(evidence, { ...profile, patience: 'WIN_NOW_IMPATIENT' });
  const review = seasonReview(pkg, { ...finalEvidence, wins: 10, playoffRound: 0, championship: false, defenseRank: 30, payroll: 400 }, 50, false);
  expect(review.grade).toBe('F'); expect(review.delta).toBe(-45); expect(review.finalTrust).toBe(5); expect(review.seat).toBe('TERMINATED');
});
it('uses deadline tax evidence rather than a later payroll snapshot', () => {
  const s = setupOwner(), pkg = promise(s);
  pkg.commitment!.goals[1] = { category: 'FINANCIAL', target: 'TAX', threshold: 1, label: 'Duck tax at deadline' };
  const deadline = { ...finalEvidence, date: '2027-02-04', payroll: 250, tax: 200, financialSource: 'DEADLINE_CAP_SHEET' as const };
  pkg.deadline = { date: deadline.date, snapshot: deadline, progress: [], memo: 'Concerned' };
  expect(seasonReview(pkg, { ...finalEvidence, payroll: 100 }, 60, false).goals[1]!.grade).toBe('FAILED');
  pkg.deadline.snapshot.payroll = 100;
  expect(seasonReview(pkg, { ...finalEvidence, payroll: 250 }, 60, false).goals[1]!.grade).toBe('PASSED');
});
it('records an immutable deadline memo with one write, including payroll evidence and replay receipts', () => {
  const s = setupOwner(), pkg = promise(s), before = changes(s);
  expect(() => recordOwnerDeadline(s, 2026, '2027-02-04')).toThrow('transaction');
  s.sqlite.transaction(() => recordOwnerDeadline(s, 2026, '2027-02-04'))();
  // One save_meta UPDATE plus the existing settingsMemo TEMP invalidation trigger.
  expect(changes(s) - before).toBe(2);
  const memo = ownerOffice(s).package!.deadline!; expect(memo.snapshot.financialSource).toBe('DEADLINE_CAP_SHEET');
  const after = changes(s); s.sqlite.transaction(() => recordOwnerDeadline(s, 2026, '2027-02-04'))();
  expect(changes(s)).toBe(after); expect(ownerOffice(s).package!.deadline).toEqual(memo);
  expect(pkg.deadline).toBeUndefined();
});
it('rolls rollover review back atomically and writes the next package and staff budget exactly once', () => {
  const s = setupOwner(); reviewable(s);
  s.db.insert(season).values({ season: 2027, phase: 'TRAINING_CAMP_PRESEASON' }).run();
  s.db.update(saveMeta).set({ currentDate: '2027-10-01' }).run();
  const before = s.db.select().from(saveMeta).get();
  expect(() => s.sqlite.transaction(() => { reviewOwnerSeason(s, 2026, '2027-10-01'); throw Error('rollback'); })()).toThrow('rollback');
  expect(s.db.select().from(saveMeta).get()).toEqual(before);
  const writes = changes(s); s.sqlite.transaction(() => reviewOwnerSeason(s, 2026, '2027-10-01'))();
  expect(changes(s) - writes).toBe(2); // one saved row + settingsMemo TEMP invalidation
  const view = ownerOffice(s); expect(view.package!.season).toBe(2027); expect(view.package!.commitment).toBeUndefined();
  expect(view.history[0]!.review!.grade).toBe('A+'); expect(view.budget).toBe(11_500_003);
  const after = changes(s); s.sqlite.transaction(() => reviewOwnerSeason(s, 2026, '2027-10-01'))(); expect(changes(s)).toBe(after);
});
it('prevents actual dismissal in Cannot Be Fired saves and retains career evidence on normal dismissal', () => {
  for (const protectedSeat of [false, true]) {
    const s = setupOwner(); reviewable(s, false);
    const state = ownershipState(s)!; state.trust = 20; writeOwnership(s, state);
    setOwnerSandbox(s, protectedSeat);
    const originalCareer = s.db.select().from(saveMeta).get()!.settings.gmCareer;
    s.sqlite.transaction(() => reviewOwnerSeason(s, 2026, '2027-10-01'))();
    expect(s.db.select().from(saveMeta).get()!.userTeamId).toBe(protectedSeat ? 'T05' : null);
    expect(s.db.select().from(saveMeta).get()!.settings.gmCareer).toEqual(originalCareer);
    expect(ownerOffice(s).seat).toBe('TERMINATED'); expect(ownerOffice(s).history[0]!.review!.protected).toBe(protectedSeat);
  }
});
it('requires 30 actual injury absences, excludes forecasts, and applies relief only on explicit request', () => {
  const s = setupOwner(), pkg = promise(s), state = ownershipState(s)!;
  s.db.insert(person).values({ id: 'injured-star', firstName: 'Test', lastName: 'Star', kind: 'PLAYER', nationality: [], birthDate: '2000-01-01' }).run();
  s.db.insert(player).values({ personId: 'injured-star', positions: ['PG'], yos: 3, sourceOverall: 95, noTradeClause: false, injuryStatus: 'INJURED' }).run();
  s.db.insert(rosterSlot).values({ id: 'star-slot', teamId: 'T05', playerId: 'injured-star', slotType: 'STANDARD', since: '2026-10-01', twoWayActiveGames: 0, isInactive: false }).run();
  pkg.evidence.topTwo = ['injured-star']; pkg.commitment!.goals[0] = { category: 'COMPETITIVE', target: 'TITLE', threshold: 1, label: 'Win title' };
  state.packages[pkg.id] = pkg; writeOwnership(s, state);
  s.db.insert(injury).values({ id: 'long-injury', playerId: 'injured-star', class: 'MAJOR', bodyPart: 'knee', dateOccurred: '2026-11-01', expectedReturn: '2027-05-01', earlyReturnOverride: false }).run();
  s.db.update(saveMeta).set({ currentDate: '2027-02-01' }).run();
  expect(ownerOffice(s).relief).toBeNull();
  for (let i = 0; i < 30; i++) s.db.insert(game).values({ id: `missed-${i}`, season: 2026, seasonType: 'REGULAR_SEASON', date: `2026-11-${String(i + 1).padStart(2, '0')}`, homeTeamId: 'T05', awayTeamId: 'T00', neutralSite: false, status: 'FINAL', homeScore: 100, awayScore: 90, isPlayoffs: false, isCupGame: false, userInvolved: true }).run();
  const view = ownerOffice(s); expect(view.relief!.actualMissed).toBe(30); expect(view.package!.relief).toBeUndefined();
  const result = requestOwnerRelief(s, { stateVersion: view.stateVersion, requestId: 'relief' });
  expect(result.package!.relief!.goals[0]!.target).toBe('FINALS'); expect(result.package!.commitment!.goals[0]!.target).toBe('TITLE');
  const after = changes(s); requestOwnerRelief(s, { requestId: 'relief' }); expect(changes(s)).toBe(after);
});
