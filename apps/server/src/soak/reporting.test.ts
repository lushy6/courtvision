import { afterEach, expect, it } from 'vitest';
import { cleanup, fixture, insertFinancials } from '../draft/testFixture.js';
import { distribution, reportingSnapshot, reportingSummary, rosterRatings, seasonReport, tradeSideValues, unsignedStars, wholeRunReport } from './reporting.js';
import type { SeasonMetrics } from './fiveSeasonSoak.js';
import { moraleEventLog, person, player, promise, rosterSlot, saveMeta, trade, tradeAsset, transactionLedger } from '@nba/schema';
import { eq } from 'drizzle-orm';

afterEach(cleanup);
const metrics = (season: number, byTeam: Record<string, number>): SeasonMetrics => ({ season, wins: { byTeam, min: 0, max: 0, mean: 0, sd: 0 },
  wallMs: 0, dbBytes: 0, champion: null, games: { regular: 0, playIn: 0, playoffs: 0 }, ratingSpread: null, payroll: null,
  trades: { attempted: 0, committed: 0, noMatch: 0, rejectionCodes: {} }, ledger: {}, faSignings: 0, offerSheets: {},
  rookies: { drafted: 0, rookieScaleSigned: 0 }, retirements: 0, injuries: 0, autoGm: {} });

it('reports a short two-season fixture run as JSON and text, with league-wide events and subsequent rebuild outcomes', () => {
  const save = fixture();
  insertFinancials(save, 2027, []);
  const initial = reportingSnapshot(save);
  const beforeSql = save.sqlite.serialize();
  const end = reportingSnapshot(save);
  expect(save.sqlite.serialize()).toEqual(beforeSql); // report collection is read-only
  // Two boundary fixtures stand in for the lengthy public-route simulation.
  end.date = '2027-10-01';
  initial.cpuDirections = {};
  end.cpuDirections = {};
  end.trades.push({ id: 'cpu-cpu-trade', players: 3, picks: 2, swaps: 1, draftRights: 0 });
  end.features['ledger:EXTEND'] = 2;
  end.features['ledger:CONVERT_TWO_WAY'] = 1;
  end.strategies.push({ id: 'rebuild-1', teamId: 'T01', season: 2026, date: '2027-01-01', direction: 'REBUILD' });
  end.payroll = { T01: 100, T02: 200 };
  end.talent = { T01: 60, T02: 80 };
  const first = metrics(2026, Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`T${String(i).padStart(2, '0')}`, 60 - i])));
  first.diagnostics = seasonReport(initial, end, end, first, null, 'T05');
  const next = structuredClone(end);
  next.date = '2028-10-01';
  // Repeated REBUILD observations are not new entries; user strategy changes are excluded.
  next.strategies.push({ id: 'rebuild-2', teamId: 'T01', season: 2027, date: '2028-01-01', direction: 'REBUILD' },
    { id: 'user-rebuild', teamId: 'T05', season: 2027, date: '2028-01-01', direction: 'REBUILD' });
  const second = metrics(2027, { ...first.wins.byTeam, T01: 65, T09: 66 });
  second.diagnostics = seasonReport(end, next, next, second, first.wins.byTeam, 'T05');
  const run = wholeRunReport([first, second]);
  expect(first.diagnostics).toMatchObject({ tradeVolume: { trades: 1, players: 3, picks: 2, swaps: 1 },
    payroll: { distribution: { min: 100, median: 150, max: 200, std: 50 } },
    talent: { distribution: { min: 60, max: 80, std: 10, spread: 20 } },
    contenders: { topN: 8, previousTeams: null, overlap: null },
    featureUsage: { 'ledger:EXTEND': 2, 'ledger:CONVERT_TWO_WAY': 1, 'ledger:BUYOUT': 0 },
    endState: { unresolvedPromises: { total: 0 }, temporaryRosterSlots: { total: 0 } }, jerseyRetirements: { count: 0 } });
  expect(second.diagnostics.rebuilds).toEqual([]);
  expect(second.diagnostics.contenders).toMatchObject({ overlap: 7, entered: ['T09'], exited: ['T07'] });
  expect(run.rebuilds).toEqual([{ teamId: 'T01', season: 2026, date: '2027-01-01', wins: 59, followingSeasons: [{ season: 2027, wins: 65, change: 6 }] }]);
  expect(run.tradeVolume).toMatchObject({ trades: 1, players: 3, picks: 2 });
  expect(run.payroll).toMatchObject({ count: 4, median: 150, std: 50 });
  expect(run.featureUsage['ledger:EXTEND']).toBe(2);
  expect(run.seasonEnds).toHaveLength(2);
  expect(JSON.parse(JSON.stringify(run))).toEqual(run);
  const text = reportingSummary([first, second], run).join('\n');
  for (const section of ['tradeVolume', 'tradeValueBalance', 'ratingTiers', 'ratingByAge', 'unsignedStarsAfterFaDay7',
    'rebuilds', 'payroll', 'talent', 'contenders', 'featureUsage', 'unresolvedPromises', 'temporaryRosterSlots', 'jerseyRetirements']) expect(text).toContain(section);
});

it('reads saved trade legs, deduplicates multi-team ledger events and lists unresolved promises and temporary places', () => {
  const s = fixture();
  const before = reportingSnapshot(s);
  s.db.insert(person).values({ id: 'report-player', firstName: 'Report', lastName: 'Player', nationality: [], kind: 'PLAYER' }).run();
  s.db.insert(player).values({ personId: 'report-player', positions: ['SF'], yos: 1, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
  s.db.insert(rosterSlot).values({ id: 'temporary', playerId: 'report-player', teamId: 'T01', slotType: 'HARDSHIP', since: '2027-06-01', twoWayActiveGames: 0, isInactive: false }).run();
  s.db.insert(promise).values({ id: 'world-promise', playerId: 'report-player', teamId: 'T01', type: 'PLAYING_TIME', params: {}, madeDate: '2027-06-01', status: 'ACTIVE', credibility: 1 }).run();
  const settings = s.db.select().from(saveMeta).get()!.settings;
  s.db.update(saveMeta).set({ settings: { ...settings, contractPromises: { promises: { p: { id: 'contract-promise', teamId: 'T01', playerId: 'report-player', status: 'ACTIVE' } } } } }).where(eq(saveMeta.id, 'save')).run();
  s.db.insert(trade).values({ id: 'executed', date: '2027-06-20', season: 2026, teamIds: ['T01', 'T02'],
    matchingPlan: { _acceptance: { teamId: 'T02', incomingValue: 120, outgoingValue: 80 } },
    createdTpeIds: [], hardCapsTriggered: [], consents: [], status: 'EXECUTED' }).run();
  s.db.insert(tradeAsset).values([
    { id: 'leg-player', tradeId: 'executed', assetType: 'PLAYER', fromTeamId: 'T01', toTeamId: 'T02', refId: 'report-player' },
    { id: 'leg-pick', tradeId: 'executed', assetType: 'PICK', fromTeamId: 'T02', toTeamId: 'T01', refId: 'r1-T02' },
  ]).run();
  for (const teamId of ['T01', 'T02']) s.db.insert(transactionLedger).values({ id: `ledger-${teamId}`, transactionId: 'one-event', seq: 0, timestamp: '2027-06-20T00:00:00Z',
    date: '2027-06-20', season: 2026, phase: 'POST_FINALS_PRE_DRAFT', type: 'BUYOUT', teamId, teamIds: ['T01', 'T02'], playerIds: ['report-player'], pickIds: [], salaryDelta: 0, cashDelta: 0 }).run();
  s.db.insert(moraleEventLog).values({ id: 'event', eventId: 'event', eventKind: 'CONTRACT_PROMISE_RESOLVED', date: '2027-06-20', consumedAt: '2027-06-20T00:00:00Z' }).run();
  const after = reportingSnapshot(s), m = metrics(2026, { T01: 30 });
  const report = seasonReport(before, after, after, m, null, 'T05');
  expect(report.tradeVolume).toEqual({ trades: 1, players: 1, picks: 1, swaps: 0, draftRights: 0 });
  expect(report.tradeValueBalance).toEqual({ details: [{ tradeId: 'executed', sides: { T01: 80, T02: 120 } }],
    summary: { trades: 1, measuredTrades: 1, meanAbsImbalance: 40 } });
  expect(report.featureUsage).toMatchObject({ 'ledger:BUYOUT': 1, 'morale:CONTRACT_PROMISE_RESOLVED': 1 });
  expect(report.endState).toMatchObject({ unresolvedPromises: { total: 2, world: [{ id: 'world-promise' }], contracts: [{ id: 'contract-promise' }] },
    temporaryRosterSlots: { total: 1, byType: { HARDSHIP: 1 }, slots: [{ id: 'temporary' }] } });
});

it('does not turn partial standings into measured rebuild outcomes and handles an empty run', () => {
  const empty = wholeRunReport([]);
  expect(empty).toMatchObject({ seasonsObserved: 0, payroll: null, talent: null, rebuilds: [], tradeVolume: { trades: 0 } });
  expect(distribution([])).toBeNull();
  expect(distribution([4])).toMatchObject({ median: 4, std: 0 });
  expect(distribution([1, 2, 9])).toMatchObject({ median: 2 });
  const s = fixture(), start = reportingSnapshot(s), end = structuredClone(start);
  end.strategies.push({ id: 'r', teamId: 'T01', season: 2026, date: '2027-01-01', direction: 'REBUILD' });
  const a = metrics(2026, { T01: 20 }), b = metrics(2027, { T01: 2 });
  a.diagnostics = seasonReport(start, end, end, a, null, 'T05');
  b.partial = true;
  expect(wholeRunReport([a, b]).rebuilds[0]!.followingSeasons).toEqual([]);
});

it('separates imported accepted extensions from acceptances observed during the run', () => {
  const s = fixture(), before = reportingSnapshot(s), after = structuredClone(before);
  before.features['extension:ACCEPTED'] = 4;
  after.features['extension:ACCEPTED'] = 5;
  const m = metrics(2026, { T01: 30 });
  m.diagnostics = seasonReport(before, after, after, m, null, 'T05');
  const run = wholeRunReport([m]);
  expect(run.featureBaseline['extension:ACCEPTED']).toBe(4);
  expect(run.featureUsage['extension:ACCEPTED']).toBe(1);
  expect(reportingSummary([m], run).join('\n')).toContain('imported/pre-run extensions');
});

it('groups roster ratings by age on the snapshot date and lists unsigned stars at the inclusive cutoff', () => {
  const date = '2027-07-07';
  const players = [
    { id: 'a', birth: '2002-07-07', rostered: true, ovr: 90 },
    { id: 'b', birth: '2002-07-08', rostered: true, ovr: 80 },
    { id: 'c', birth: '2002-07-06', rostered: true, ovr: 79 },
    { id: 'd', birth: null, rostered: true, ovr: 91 },
    { id: 'e', birth: '2002-07-07', rostered: false, ovr: 80 },
    { id: 'f', birth: null, rostered: false, ovr: 79 },
    { id: 'g', birth: null, rostered: false, ovr: 95 },
  ];
  expect(rosterRatings(date, players)).toEqual({ ratingTiers: { ninetyPlus: 2, eightyPlus: 3 },
    ratingByAge: { 24: { n: 1, meanOvr: 80 }, 25: { n: 2, meanOvr: 84.5 } } });
  expect(unsignedStars(date, players)).toEqual({ date, players: [{ id: 'g', ovr: 95 }, { id: 'e', ovr: 80 }] });
  expect(unsignedStars(date, [])).toEqual({ date, players: [] });
});

it('reports measured trade imbalances and preserves the separate July snapshot', () => {
  const before = reportingSnapshot(fixture());
  const after = structuredClone(before);
  const teams = ['T01', 'T02'];
  const receipt = { teamId: 'T01', incomingValue: 30, outgoingValue: -10 };
  for (const id of ['old', 'one', 'two', 'missing']) after.trades.push({ id, players: 0, picks: 0, swaps: 0, draftRights: 0 });
  before.trades.push(after.trades[0]!);
  after.tradeValues = [
    tradeSideValues('old', teams, [receipt]),
    tradeSideValues('one', teams, [receipt]),
    tradeSideValues('two', teams, [receipt, { teamId: 'T02', incomingValue: 20, outgoingValue: 90 }]),
    tradeSideValues('missing', teams, []),
  ];
  const end = { ...before, ratingTiers: { ninetyPlus: 2, eightyPlus: 8 }, ratingByAge: { 27: { n: 2, meanOvr: 84 } } };
  const july = { date: '2027-07-07', players: [] };
  const m = metrics(2026, {});
  m.diagnostics = seasonReport(before, end, after, m, null, 'T05', 8, null, july);
  expect(m.diagnostics).toMatchObject({ ratingTiers: end.ratingTiers, ratingByAge: end.ratingByAge, unsignedStarsAfterFaDay7: july });
  expect(m.diagnostics.tradeValueBalance).toEqual({ details: [
    { tradeId: 'one', sides: { T01: 30, T02: -10 } }, { tradeId: 'two', sides: { T01: 30, T02: 20 } },
    { tradeId: 'missing', sides: {} },
  ], summary: { trades: 3, measuredTrades: 2, meanAbsImbalance: 25 } });
  expect(wholeRunReport([m]).tradeValueBalance).toEqual(m.diagnostics.tradeValueBalance.summary);
  expect(seasonReport(after, end, after, m, null, 'T05')).toMatchObject({
    unsignedStarsAfterFaDay7: null, tradeValueBalance: { summary: { trades: 0, measuredTrades: 0, meanAbsImbalance: null } },
  });
});
