import { expect, it } from 'vitest';
import type { FranchiseSeason } from './franchiseHistory.js';
import { JERSEY_RETIREMENT_RUBRIC, franchiseCareerLeaders, franchiseTopThree, franchiseCareerScoreBreakdown, mergeFranchiseCareer, parseCareerLedger, preSaveCareers, scoreFranchiseCareer, franchiseLeaderTable, type CareerLedger, type CareerSeason } from './preSaveCareers.js';

const row = (season: number, values: Partial<CareerSeason> = {}): CareerSeason => ({ season, games: 82,
  points: 1000, rebounds: 100, assists: 100, allStar: false, allNba: null, mvp: false, finalsMvp: false,
  championship: false, number: '12', ...values });
const career = (seasons: CareerSeason[]) => ({ firstSeason: seasons[0]!.season, lastSeason: seasons.at(-1)!.season, seasons,
  games: seasons.reduce((n, s) => n + s.games, 0), points: seasons.reduce((n, s) => n + s.points, 0),
  rebounds: seasons.reduce((n, s) => n + s.rebounds, 0), assists: seasons.reduce((n, s) => n + s.assists, 0), lastNumber: '12',
  allStar: seasons.filter(s => s.allStar).length, mvp: seasons.filter(s => s.mvp).length, finalsMvp: seasons.filter(s => s.finalsMvp).length,
  championships: seasons.filter(s => s.championship).length, allNba: { 1: seasons.filter(s => s.allNba === 1).length, 2: seasons.filter(s => s.allNba === 2).length, 3: seasons.filter(s => s.allNba === 3).length } });
function ledger(): CareerLedger {
  return { schemaVersion: 1, throughSeason: 2025, players: { legend: { name: 'Legend Player', bbrefId: 'legend',
    source: 'https://www.basketball-reference.com/players/l/legend.html', sha256: 'a'.repeat(64), retrievedOn: '2026-11-22',
    franchises: { GSW: career([row(2024), row(2025, { allNba: 1, championship: true })]),
      MIL: career([row(2025, { mvp: true })]) } } }, missing: [] };
}

it('validates career identity, totals, duplicate seasons and missing reasons', () => {
  expect(parseCareerLedger(ledger()).players.legend!.franchises.GSW!.games).toBe(164);
  const duplicate = ledger(); duplicate.players.legend!.franchises.GSW!.seasons.push(row(2025));
  expect(() => parseCareerLedger(duplicate)).toThrow('Duplicate');
  const wrong = ledger(); wrong.players.legend!.franchises.GSW!.points++;
  expect(() => parseCareerLedger(wrong)).toThrow('totals');
  const missing = ledger(); missing.missing.push({ playerId: 'unknown', name: 'Unknown', reason: '' });
  expect(() => parseCareerLedger(missing)).toThrow('reasons');
});

it('merges only one franchise and replaces the overlapping 2025 season including its awards', () => {
  const observed = { season: 2025, teamId: 'GSW', production: [{ playerId: 'legend', games: 10, totals: { points: 50, rebounds: 20, assists: 10 } }],
    awards: [], championshipContributors: [], roster: [{ playerId: 'legend', number: '30', observedOn: '2026-06-30' }] } as unknown as FranchiseSeason;
  const merged = mergeFranchiseCareer('legend', 'GSW', [observed], ledger());
  expect(merged.map(s => s.season)).toEqual([2024, 2025]);
  expect(merged[1]).toMatchObject({ games: 10, allNba: null, championship: false, mvp: false, number: '30' });
  expect(merged.reduce((n, s) => n + s.points, 0)).toBe(1050);
  expect(mergeFranchiseCareer('legend', 'MIL', [observed], ledger())[0]!.mvp).toBe(true);
});

it('applies the tenure gate, season cap and per-season led championship bonus', () => {
  const seasons = Array.from({ length: 5 }, (_, i) => row(2020 + i));
  seasons[0] = row(2020, { allStar: true, allNba: 1, mvp: true, finalsMvp: true, championship: true });
  expect(scoreFranchiseCareer(seasons)).toEqual({ points: 28, qualifies: true });
  expect(scoreFranchiseCareer(seasons.slice(0, 4))).toEqual({ points: 27, qualifies: false });
  expect(scoreFranchiseCareer(Array.from({ length: 20 }, (_, i) => row(2000 + i)))).toEqual({ points: 12, qualifies: false });
  seasons[0] = row(2020, { championship: true });
  expect(scoreFranchiseCareer(seasons).points).toBe(9);
});

// Tiebreak only (no franchise top-3 inputs). With the sourced top-3 bonus, Beal WAS qualifies (user ruling 2026-11-22).
it('admits Hamilton at 19 with a title while excluding 19-point careers without one or a top-3 bonus', () => {
  const hamilton = Array.from({ length: 9 }, (_, i) => row(2002 + i, { allStar: i < 3, championship: i === 2 }));
  const beal = Array.from({ length: 11 }, (_, i) => row(2012 + i, { allStar: i < 3, allNba: i === 0 ? 3 : null }));
  const horford = Array.from({ length: 9 }, (_, i) => row(2007 + i, { allStar: i < 4, allNba: i === 0 ? 3 : null }));
  expect(JERSEY_RETIREMENT_RUBRIC).toMatchObject({ threshold: 20, tiebreakScore: 19, tiebreakRequiresChampionship: true });
  expect(scoreFranchiseCareer(hamilton)).toEqual({ points: 19, qualifies: true });
  expect(scoreFranchiseCareer(beal)).toEqual({ points: 19, qualifies: false });
  expect(scoreFranchiseCareer(horford)).toEqual({ points: 19, qualifies: false });
});

it.skip('ships verified modern careers and preserves Seattle franchise lineage in OKC', () => {
  expect(parseCareerLedger(preSaveCareers)).toBe(preSaveCareers);
  expect(preSaveCareers.players.curryst01!.franchises.GSW!.firstSeason).toBe(2009);
  expect(preSaveCareers.players.curryst01!.franchises.GSW!.lastNumber).toBe('30');
  expect(preSaveCareers.players.duranke01!.franchises.OKC!.firstSeason).toBe(2007);
});

it.skip('applies the sourced franchise top-3 bonus on top of the shipped honoree calibration', () => {
  const calibration = preSaveCareers.calibration!;
  expect(calibration.honorees).toHaveLength(36);
  expect(calibration.examples).toHaveLength(11);
  const results = [...calibration.honorees, ...calibration.examples].map(expected => {
    const id = Object.entries(preSaveCareers.players).find(([, p]) => p.name === expected.name)![0];
    const records = franchiseCareerLeaders(expected.teamId, []);
    expect(records.verified).toBe(true);
    const top = franchiseTopThree(id, records);
    const result = scoreFranchiseCareer(preSaveCareers.players[id]!.franchises[expected.teamId]!.seasons, top);
    expect(result.points, `${expected.name} ${expected.teamId}`).toBe(expected.score + JERSEY_RETIREMENT_RUBRIC.topThree * top.stats.length);
    return { expected, result };
  });
  // Honoree pass count is unchanged by the bonus; Cato Ashvale (WAS, #2 in points and top 3 in assists) crosses the threshold.
  expect(results.slice(0, 36).filter(r => r.result.qualifies)).toHaveLength(29);
  expect(results.slice(36).filter(r => r.result.qualifies).map(r => r.expected.name).sort()).toEqual(['Cato Ashvale', 'Joren Ashvale', 'Rafe Ashvale', 'Galen Belcroft', 'Ivo Belcroft']);
});

it.skip('verifies all 30 franchises from the sourced leader table and ranks sourced top 3 correctly', () => {
  expect(Object.keys(franchiseLeaderTable.franchises)).toHaveLength(30);
  for (const team of Object.keys(franchiseLeaderTable.franchises)) {
    const records = franchiseCareerLeaders(team, []);
    expect(records.verified, team).toBe(true);
    expect(records.reason).toBeNull();
    expect(records.leaders.points[0]!.total, team).toBe(franchiseLeaderTable.franchises[team]!.points[0]!.total);
    expect(franchiseTopThree(records.leaders.points[0]!.playerId, records).stats).toContain('points');
  }
});

it.skip('adds in-save totals after the sourced pre-save total and can push a player into the top three', () => {
  const third = franchiseLeaderTable.franchises.WAS!.points[2]!;
  const fourth = franchiseLeaderTable.franchises.WAS!.points[3]!;
  const gain = third.total - fourth.total + 1;
  const observed = { season: 2026, teamId: 'WAS', awards: [], roster: [], championshipContributors: [],
    production: [{ playerId: fourth.bbrefId, games: 60, totals: { points: gain, rebounds: 0, assists: 0 } }] } as unknown as FranchiseSeason;
  const records = franchiseCareerLeaders('WAS', [observed]);
  expect(records.leaders.points.find(p => p.playerId === fourth.bbrefId)).toMatchObject({ total: fourth.total + gain, rank: 3 });
  expect(franchiseTopThree(fourth.bbrefId, records).stats).toContain('points');
});

it('combines sourced and in-save careers once, ranks ties and applies only certified top-three bonuses', () => {
  const l = ledger();
  l.franchiseCoverage = { GSW: { firstSeason: 2024, throughSeason: 2025, allPlayers: true, source: 'https://example.com/full-ledger', sha256: 'a'.repeat(64) } };
  for (let i = 0; i < 4; i++) {
    l.players[`rival${i}`] = { ...l.players.legend!, bbrefId: `rival${i}`, franchises: { GSW: career([row(2024, { points: 3000, rebounds: 300, assists: 300 })]) } };
  }
  const observed = { season: 2025, teamId: 'GSW', awards: [], roster: [], championshipContributors: [],
    production: [{ playerId: 'legend', games: 10, totals: { points: 2500, rebounds: 250, assists: 250 } },
      { playerId: 'newcomer', games: 10, totals: { points: 4000, rebounds: 10, assists: 10 } }] } as unknown as FranchiseSeason;
  const records = franchiseCareerLeaders('GSW', [observed], l, { ...franchiseLeaderTable, franchises: {} });
  expect(records.verified).toBe(true);
  expect(records.leaders.points.find(p => p.playerId === 'legend')).toEqual({ playerId: 'legend', total: 3500, rank: 2 });
  expect(records.leaders.points.filter(p => p.playerId.startsWith('rival')).map(p => p.rank)).toEqual([3, 3, 3, 3]);
  const bonus = franchiseTopThree('legend', records);
  expect(bonus.stats).toEqual(['points', 'rebounds', 'assists']);
  const merged = mergeFranchiseCareer('legend', 'GSW', [observed], l);
  const score = franchiseCareerScoreBreakdown(merged, new Set([2025]), bonus);
  expect(score).toMatchObject({ points: 11, qualifies: false, breakdown: { franchiseTop3: 9 } });
  expect(score.sourcePoints.preSave + score.sourcePoints.inSave).toBeCloseTo(score.points);
  expect(score.sourceShare.preSave + score.sourceShare.inSave).toBeCloseTo(1);
  const fiveSeasons = Array.from({ length: 5 }, (_, i) => row(2020 + i, { allStar: i < 3 }));
  expect(scoreFranchiseCareer(fiveSeasons, bonus)).toEqual({ points: 20, qualifies: true });
  expect(scoreFranchiseCareer(fiveSeasons, { ...bonus, verified: false })).toEqual({ points: 11, qualifies: false });
});
