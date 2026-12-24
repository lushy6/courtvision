import { afterEach, expect, it } from 'vitest';
import { game, saveMeta } from '@nba/schema';
import { fixture, cleanup } from '../draft/testFixture.js';
import { initialGmCareer } from './gmCareer.js';
import { ownershipAchievementFacts, seasonReview, writeOwnership, type MandatePackage, type ReviewEvidence } from './ownerMandates.js';
import { ExecutiveStore } from '../executive/store.js';
import { collectExecutiveEvidence } from '../executive/collect.js';
afterEach(cleanup);
function proof() {
  const s = fixture({ open: false });
  const pkg: MandatePackage = { id: 'T05:2026-10-01:2026', teamId: 'T05', tenureStart: '2026-10-01', season: 2026, generatedDate: '2026-10-01', eligibility: 'PRESEASON',
    profile: { spending: 'PENNY_PINCHER', patience: 'BALANCED_STEADY', intervention: 'HANDS_OFF', protectedPlayerId: null, rationale: 'GAME', source: 'GAME' },
    evidence: { rank: 25, averageAge: 22, priorNetRating: null, apron: 'BELOW_SECOND', payroll: 100, topTwo: [], roster: [] }, proposed: [],
    commitment: { choice: 'AGGRESSIVE', date: '2026-10-01', initialTrust: 20, trustDelta: 10, penaltyMultiplier: 1.5, budgetBase: 10_000_000, budgetBonus: 1_500_000, receipt: 'preseason', goals: [
      { category: 'COMPETITIVE', target: 'PLAY_IN', threshold: 1, label: 'Earn Play-In berth' },
      { category: 'FINANCIAL', target: 'TAX', threshold: 1, label: 'Duck tax at deadline' },
      { category: 'DEVELOPMENT', target: 'DEFENSE', threshold: 5, label: 'Top five defense' },
    ] } };
  const snapshot: ReviewEvidence = { date: '2027-10-01', gp: 82, wins: 55, leagueRank: 4, conferenceRank: 2, netRating: 8, defenseRank: 1, playoffRound: 4,
    championship: true, playoffSeriesWins: 4, payroll: 250, tax: 200, apron2: 300, financialSource: 'REGULAR_SEASON_CLOSING_BOOKS', completeSeason: true };
  pkg.deadline = { date: '2027-02-04', memo: 'Pleased', snapshot: { ...snapshot, date: '2027-02-04', payroll: 100, financialSource: 'DEADLINE_CAP_SHEET' },
    progress: [{ category: 'FINANCIAL', label: 'Duck tax', progress: 1, grade: 'PASSED', evidence: 'Saved deadline salary 100 < 200' }] };
  pkg.review = seasonReview(pkg, snapshot, 30, false);
  const persist = () => writeOwnership(s, { version: 1, trust: pkg.review!.finalTrust, cannotBeFired: false, packages: { [pkg.id]: pkg } });
  persist();
  return { s, pkg, persist };
}
it('awards all four from persisted preseason/deadline/rollover evidence and never credits a copy twice', () => {
  const { s } = proof(), facts = ownershipAchievementFacts(s), store = new ExecutiveStore(':memory:');
  try {
    expect(facts[0]!.metrics).toEqual({ ownerOverdeliverer: 1, ownerCalledShot: 1, ownerHotSeat: 1, ownerTaxArtist: 1 });
    expect(store.sync('same-lineage', {}, facts).unlocked.filter(id => id.startsWith('owner_'))).toHaveLength(4);
    expect(store.sync('same-lineage', {}, facts).unlocked).toEqual([]);
    expect(store.claim('owner_called_shot').claimed).toBe(true); expect(store.claim('owner_called_shot').claimed).toBe(false);
    const fork = structuredClone(facts); fork[0]!.sourceId = 'fresh-request-from-restored-branch';
    store.sync('same-lineage', {}, fork); expect(store.view().metrics.ownerCalledShot).toBe(1);
  } finally { store.close(); }
});
it('requires original preseason difficulty and original aggressive goals, even after emergency relief', () => {
  const { s, pkg, persist } = proof();
  pkg.commitment!.goals[0] = { category: 'COMPETITIVE', target: 'TITLE', wins: 60, threshold: 1, label: '60 wins and title' };
  pkg.relief = { date: '2027-03-01', requestId: 'relief', injuryId: 'injury', playerId: 'star', actualMissed: 30, forecastOnly: false,
    goals: [{ category: 'COMPETITIVE', target: 'PLAY_IN', threshold: 1, label: 'Revised Play-In' }, ...pkg.commitment!.goals.slice(1)] };
  persist();
  expect(ownershipAchievementFacts(s)[0]!.metrics).toMatchObject({ ownerOverdeliverer: 0, ownerCalledShot: 0 });
});
it('requires HOT_SEAT 15–24, strict finish above 75, and deadline tax rather than season-end payroll', () => {
  const { s, pkg, persist } = proof();
  for (const trust of [14, 25]) { pkg.commitment!.initialTrust = trust; persist(); expect(ownershipAchievementFacts(s)[0]!.metrics.ownerHotSeat).toBe(0); }
  pkg.commitment!.initialTrust = 20; pkg.review!.finalTrust = 75; persist(); expect(ownershipAchievementFacts(s)[0]!.metrics.ownerHotSeat).toBe(0);
  pkg.deadline!.snapshot.payroll = 201; pkg.review!.snapshot.payroll = 100; persist(); expect(ownershipAchievementFacts(s)[0]!.metrics.ownerTaxArtist).toBe(0);
});
it('leaves legacy or missing deadline proof unavailable and exposes ownership facts through the existing collector', () => {
  const { s, pkg, persist } = proof();
  const meta = s.db.select().from(saveMeta).get()!;
  s.db.update(saveMeta).set({ currentDate: '2027-10-01', settings: { ...meta.settings, gmCareer: initialGmCareer('T05', '2026-10-01'), executiveIdentity: { version: 1, lineageId: 'ownership-test' } } }).run();
  expect(collectExecutiveEvidence(s)!.facts.some(f => f.slot === 'ownership:T05:2026')).toBe(true);
  delete pkg.deadline; persist(); expect(ownershipAchievementFacts(s)).toEqual([]);
  pkg.eligibility = 'MIDSEASON_UNAVAILABLE'; persist(); expect(ownershipAchievementFacts(s)).toEqual([]);
});
it('retains ownership receipts after dismissal without crediting later observer games', () => {
  const { s, pkg } = proof();
  const meta = s.db.select().from(saveMeta).get()!;
  s.db.update(saveMeta).set({ currentDate: '2028-01-01', settings: { ...meta.settings, gmCareer: initialGmCareer('T05', '2026-10-01'), executiveIdentity: { version: 1, lineageId: 'dismissed-test' } } }).run();
  writeOwnership(s, { version: 1, trust: 0, cannotBeFired: false, packages: { [pkg.id]: pkg }, dismissal: { packageId: pkg.id, date: '2027-10-01', teamId: 'T05' } });
  s.db.insert(game).values({ id: 'observer-win', season: 2026, seasonType: 'REGULAR_SEASON', date: '2027-11-01', homeTeamId: 'T05', awayTeamId: 'T00', neutralSite: false, status: 'FINAL', homeScore: 100, awayScore: 90, isPlayoffs: false, isCupGame: false, userInvolved: false }).run();
  const evidence = collectExecutiveEvidence(s)!;
  expect(evidence.facts.some(f => f.slot === 'ownership:T05:2026')).toBe(true);
  expect(evidence.facts.some(f => f.slot === 'game:observer-win')).toBe(false);
});
