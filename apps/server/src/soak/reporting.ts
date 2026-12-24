import type { SaveHandle } from '@nba/schema';
import type { TradeEvaluation } from '@nba/ai';
import { jerseyRetirementReport } from '../history/jerseyRetirement.js';
import { savedSettingsIfAny } from '../save/settingsMemo.js';
import { cpuBudgetTiers } from '../offseason/cpuBudget.js';
import { leagueSnapshot, saveClock, tableRows } from './invariants.js';
import type { SeasonMetrics } from './fiveSeasonSoak.js';
import { ageOn, SaveReader } from '../save/readModel.js';

export function distribution(values: number[]) {
  if (!values.length) return null;
  const xs = [...values].sort((a, b) => a - b), mid = Math.floor(xs.length / 2);
  const mean = xs.reduce((n, v) => n + v, 0) / xs.length;
  return { count: xs.length, min: xs[0]!, median: xs.length % 2 ? xs[mid]! : (xs[mid - 1]! + xs[mid]!) / 2,
    max: xs.at(-1)!, std: Math.sqrt(xs.reduce((n, v) => n + (v - mean) ** 2, 0) / xs.length), spread: xs.at(-1)! - xs[0]! };
}

function activePopulation(save: SaveHandle) {
  const rows = tableRows(save, `select p.person_id as id, pe.birth_date as birth,
    exists(select 1 from roster_slot rs where rs.player_id = p.person_id) as rostered
    from player p join person pe on pe.id = p.person_id where p.retired_season is null`);
  const ratings = new SaveReader(save).ratings(rows.map(p => String(p.id)));
  const players = rows.flatMap(p => {
    const id = String(p.id), ovr = ratings.get(id)?.overall;
    return ovr === undefined ? [] : [{ id, birth: p.birth as string | null, rostered: Boolean(p.rostered), ovr }];
  });
  return { players, ratings };
}

type RatedPlayer = ReturnType<typeof activePopulation>['players'][number];

export function rosterRatings(date: string, players: readonly RatedPlayer[]) {
  const ratingTiers = { ninetyPlus: 0, eightyPlus: 0 };
  const ages = new Map<number, { n: number; total: number }>();
  for (const p of players) {
    if (!p.rostered) continue;
    if (p.ovr >= 90) ratingTiers.ninetyPlus++;
    if (p.ovr >= 80) ratingTiers.eightyPlus++;
    const age = ageOn(p.birth, date);
    if (age === null || !Number.isInteger(age)) continue;
    const group = ages.get(age) ?? { n: 0, total: 0 };
    group.n++;
    group.total += p.ovr;
    ages.set(age, group);
  }
  const ratingByAge = Object.fromEntries([...ages].map(([age, { n, total }]) => [String(age), { n, meanOvr: total / n }]));
  return { ratingTiers, ratingByAge };
}

export function unsignedStars(date: string, players: readonly RatedPlayer[]) {
  return { date, players: players.filter(p => !p.rostered && p.ovr >= 80)
    .map(({ id, ovr }) => ({ id, ovr })).sort((a, b) => b.ovr - a.ovr || a.id.localeCompare(b.id)) };
}

export function unsignedStarsSnapshot(save: SaveHandle) {
  return unsignedStars(saveClock(save).date, activePopulation(save).players);
}

type SideEvaluation = Pick<TradeEvaluation, 'teamId' | 'incomingValue' | 'outgoingValue'>;
type TradeValue = { tradeId: string; sides: Record<string, number> };

/** Package values in surplus dollars from the CPU trade evaluator's saved receipts. */
export function tradeSideValues(tradeId: string, teamIds: readonly string[], evaluations: readonly SideEvaluation[]): TradeValue {
  const sides = new Map<string, number>();
  for (const e of evaluations) {
    if (teamIds.includes(e.teamId) && Number.isFinite(e.incomingValue)) sides.set(e.teamId, e.incomingValue);
  }
  // In a two-team trade, each team's outgoing package is the other team's incoming package.
  if (teamIds.length === 2 && sides.size === 1) {
    const e = evaluations.find(e => sides.has(e.teamId))!;
    const other = teamIds.find(id => id !== e.teamId);
    if (other !== undefined && Number.isFinite(e.outgoingValue)) sides.set(other, e.outgoingValue);
  }
  return { tradeId, sides: Object.fromEntries(sides) };
}

function summarizeTradeValues(trades: TradeValue[]) {
  // The committed records carry two-team evaluations. A trade without both values has no measured imbalance.
  const imbalances = trades.flatMap(t => {
    const values = Object.values(t.sides);
    return values.length === 2 ? [Math.abs(values[0]! - values[1]!)] : [];
  });
  return { details: trades, summary: { trades: trades.length, measuredTrades: imbalances.length,
    meanAbsImbalance: imbalances.length ? imbalances.reduce((sum, value) => sum + value, 0) / imbalances.length : null } };
}

/** All queries are measurements. Event counters use saved records, never the auto-GM probe tally. */
export function reportingSnapshot(save: SaveHandle) {
  const clock = saveClock(save), league = leagueSnapshot(save);
  const features: Record<string, number> = {};
  for (const r of tableRows(save, 'select type, count(distinct transaction_id) as n from transaction_ledger group by type')) features[`ledger:${r.type}`] = r.n as number;
  for (const r of tableRows(save, 'select event_kind, count(*) as n from morale_event_log group by event_kind')) features[`morale:${r.event_kind}`] = r.n as number;
  features['cup:completedGames'] = tableRows(save, "select count(*) as n from game where season_type = 'CUP_FINAL' and status = 'FINAL'")[0]!.n as number;
  features['cup:completedSeries'] = tableRows(save, "select count(*) as n from playoff_series where round like 'CUP_%' and winner_team_id is not null")[0]!.n as number;
  const ceremonies = jerseyRetirementReport(save);
  features['jersey:ceremonies'] = ceremonies.length;
  // Accepted extensions are recorded on extension_offer, not as EXTEND ledger rows.
  for (const r of tableRows(save, 'select status, count(*) as n from extension_offer group by status')) features[`extension:${r.status}`] = r.n as number;
  // Cup games only exist when the schedule includes the Cup; 0 here can mean "not scheduled".
  features['cup:scheduledGames'] = tableRows(save, "select count(*) as n from game where season_type like 'CUP%'")[0]!.n as number;
  // Include the common recent features even when they were not used in this run.
  for (const key of ['ledger:EXTEND', 'ledger:CONVERT_TWO_WAY', 'ledger:BUYOUT']) features[key] ??= 0;
  const promises = tableRows(save, "select id, team_id as teamId, player_id as playerId from promise where status = 'ACTIVE'");
  const contractPromises = Object.values((savedSettingsIfAny(save)?.contractPromises as {
    promises?: Record<string, { id: string; teamId: string; playerId: string; status: string }>
  } | undefined)?.promises ?? {}).filter(p => p.status === 'ACTIVE').map(({ id, teamId, playerId }) => ({ id, teamId, playerId }));
  const temporarySlots = tableRows(save, "select id, team_id as teamId, player_id as playerId, slot_type as slotType from roster_slot where slot_type in ('TEN_DAY', 'HARDSHIP') order by id");
  const { players, ratings } = activePopulation(save);
  const ageBands = [[18, 21], [22, 24], [25, 27], [28, 30], [31, 33], [34, 99]].map(([lo, hi]) => {
    const values = players.filter(p => { const age = ageOn(p.birth, clock.date); return age !== null && age >= lo! && age <= hi!; })
      .map(p => p.ovr);
    return { ages: `${lo}-${hi}`, distribution: distribution(values), above80: values.filter(v => v >= 80).length, above90: values.filter(v => v >= 90).length };
  });
  const classRows = tableRows(save, `select p.draft_year_eligible as year, h.prospect_id as id, h.potential_peak as peak from prospect p
    join prospect_hidden h on h.prospect_id = p.person_id order by p.draft_year_eligible`);
  const draftClasses = [...new Set(classRows.map(c => Number(c.year)))].map(year => {
    const rows = classRows.filter(c => Number(c.year) === year);
    const peaks = rows.map(c => Number(c.peak));
    const current = rows.flatMap(c => { const o = ratings.get(String(c.id))?.overall; return o === undefined ? [] : [o]; });
    return { year, size: rows.length, bestPeak: Math.max(...peaks), count90: peaks.filter(v => v >= 90).length, count95: peaks.filter(v => v >= 95).length,
      bestCurrentOverall: current.length ? Math.max(...current) : null };
  });
  return { date: clock.date, features, ceremonies, cpuDirections: Object.fromEntries(cpuBudgetTiers(save)),
    financials: league.lines, ageBands, draftClasses, ...rosterRatings(clock.date, players),
    payroll: league.payroll ? Object.fromEntries(league.payroll.map(p => [p.teamId, p.salary])) : null,
    talent: Object.fromEntries(league.ratings.map(r => [r.teamId, r.top8])),
    trades: tableRows(save, `select t.id, count(case when a.asset_type = 'PLAYER' then 1 end) as players,
      count(case when a.asset_type = 'PICK' then 1 end) as picks,
      count(case when a.asset_type = 'SWAP' then 1 end) as swaps,
      count(case when a.asset_type = 'DRAFT_RIGHTS' then 1 end) as draftRights
      from trade t left join trade_asset a on a.trade_id = t.id where t.status = 'EXECUTED' group by t.id`),
    tradeValues: tableRows(save, `select id, team_ids as teamIds,
      json_extract(matching_plan, '$._acceptance') as acceptance,
      json_extract(matching_plan, '$._proposer') as proposer
      from trade where status = 'EXECUTED' order by id`).map(t => {
      const evaluations = [t.acceptance, t.proposer].flatMap(value => value == null ? [] : [JSON.parse(String(value)) as SideEvaluation]);
      return tradeSideValues(String(t.id), JSON.parse(String(t.teamIds)) as string[], evaluations);
    }),
    strategies: tableRows(save, 'select id, team_id as teamId, season, date, direction from team_strategy_state order by date, id'),
    endState: { date: clock.date, unresolvedPromises: { total: promises.length + contractPromises.length, world: promises, contracts: contractPromises },
      temporaryRosterSlots: { total: temporarySlots.length, byType: counts(temporarySlots.map(s => String(s.slotType))), slots: temporarySlots } } };
}
type Snapshot = ReturnType<typeof reportingSnapshot>;
type Ceremony = Snapshot['ceremonies'][number];
export interface RebuildEntry { teamId: string; season: number; date: string; wins: number | null;
  followingSeasons: { season: number; wins: number; change: number | null }[] }
export interface SeasonReport {
  season: number; partial: boolean; eventThrough: string;
  tradeVolume: { trades: number; players: number; picks: number; swaps: number; draftRights: number };
  tradeValueBalance: ReturnType<typeof summarizeTradeValues>;
  rebuilds: RebuildEntry[];
  rebuildObservation: string;
  rebuildTeamsAtEnd: string[];
  payroll: { byTeam: Record<string, number>; distribution: ReturnType<typeof distribution> } | null;
  /** Team OVR is the mean OVR of its eight highest-rated standard roster players. */
  talent: { definition: string; byTeam: Record<string, number>; distribution: ReturnType<typeof distribution> };
  financials: Snapshot['financials'];
  ageBands: Snapshot['ageBands'];
  ratingTiers: Snapshot['ratingTiers'];
  ratingByAge: Snapshot['ratingByAge'];
  unsignedStarsAfterFaDay7: ReturnType<typeof unsignedStars> | null;
  /** Generated draft classes: best hidden peak OVR and 90+/95+ peak counts (superstar-ceiling check). */
  draftClasses: Snapshot['draftClasses'];
  contenders: { topN: number; teams: string[]; previousTeams: string[] | null; overlap: number | null; entered: string[]; exited: string[] };
  featureUsage: Record<string, number>;
  featureBaseline: Record<string, number>;
  endState: Snapshot['endState'];
  jerseyRetirements: { count: number; completed: number; byTeam: Record<string, number>; ceremonies: Ceremony[] };
}
const counts = (keys: string[]) => keys.reduce<Record<string, number>>((out, k) => { out[k] = (out[k] ?? 0) + 1; return out; }, {});
const topTeams = (wins: Record<string, number>, n: number) => Object.keys(wins).sort((a, b) => wins[b]! - wins[a]! || a.localeCompare(b)).slice(0, n);

/** End is sampled before rollover; after includes that rollover's events and ceremonies. */
export function seasonReport(before: Snapshot, end: Snapshot, after: Snapshot, metrics: Pick<SeasonMetrics, 'season' | 'wins' | 'partial'>,
  previousWins: Record<string, number> | null, userTeam: string, topN = 8, previousRebuildTeams: string[] | null = null,
  unsignedStarsAfterFaDay7: SeasonReport['unsignedStarsAfterFaDay7'] = null): SeasonReport {
  const tradeIds = new Set(before.trades.map(t => t.id));
  const trades = after.trades.filter(t => !tradeIds.has(t.id));
  const values = new Map(after.tradeValues.map(t => [t.tradeId, t]));
  const ceremonyIds = new Set(before.ceremonies.map(c => c.id));
  const ceremonies = after.ceremonies.filter(c => !ceremonyIds.has(c.id));
  const oldStrategies = new Set(before.strategies.map(s => s.id));
  const directions = new Map<string, string>();
  const rebuilds: RebuildEntry[] = [];
  const rebuildTeams = (snapshot: Snapshot) => Object.keys(snapshot.cpuDirections).filter(t => t !== userTeam && snapshot.cpuDirections[t] === 'REBUILD').sort();
  const atStart = rebuildTeams(before), atEnd = rebuildTeams(end);
  for (const t of atStart.filter(t => !previousRebuildTeams?.includes(t))) rebuilds.push({ teamId: t, season: metrics.season,
    date: before.date, wins: metrics.wins.byTeam[t] ?? null, followingSeasons: [] });
  for (const t of atEnd.filter(t => !atStart.includes(t))) rebuilds.push({ teamId: t, season: metrics.season,
    date: end.date, wins: metrics.wins.byTeam[t] ?? null, followingSeasons: [] });
  for (const s of after.strategies) {
    const teamId = String(s.teamId), direction = String(s.direction);
    if (!oldStrategies.has(s.id) && Number(s.season) <= metrics.season && teamId !== userTeam && direction === 'REBUILD' && directions.get(teamId) !== 'REBUILD') {
      if (!rebuilds.some(r => r.teamId === teamId)) rebuilds.push({ teamId, season: Number(s.season), date: String(s.date), wins: metrics.wins.byTeam[teamId] ?? null, followingSeasons: [] });
    }
    directions.set(teamId, direction);
  }
  const teams = topTeams(metrics.wins.byTeam, topN), previousTeams = previousWins ? topTeams(previousWins, topN) : null;
  return { season: metrics.season, partial: !!metrics.partial, eventThrough: after.date,
    tradeVolume: { trades: trades.length, players: trades.reduce((n, t) => n + Number(t.players), 0), picks: trades.reduce((n, t) => n + Number(t.picks), 0),
      swaps: trades.reduce((n, t) => n + Number(t.swaps), 0), draftRights: trades.reduce((n, t) => n + Number(t.draftRights), 0) }, rebuilds,
    tradeValueBalance: summarizeTradeValues(trades.map(t => values.get(String(t.id)) ?? { tradeId: String(t.id), sides: {} })),
    rebuildObservation: 'CPU budget REBUILD tiers at season start/end (initial rebuilds included); recorded strategy transitions when available', rebuildTeamsAtEnd: atEnd,
    payroll: end.payroll ? { byTeam: end.payroll, distribution: distribution(Object.values(end.payroll)) } : null,
    talent: { definition: 'mean top-eight standard roster OVR', byTeam: end.talent, distribution: distribution(Object.values(end.talent)) },
    financials: end.financials, ageBands: end.ageBands, draftClasses: end.draftClasses,
    ratingTiers: end.ratingTiers, ratingByAge: end.ratingByAge, unsignedStarsAfterFaDay7,
    contenders: { topN, teams, previousTeams, overlap: previousTeams ? teams.filter(t => previousTeams.includes(t)).length : null,
      entered: previousTeams ? teams.filter(t => !previousTeams.includes(t)) : [], exited: previousTeams ? previousTeams.filter(t => !teams.includes(t)) : [] },
    featureUsage: Object.fromEntries(Object.entries(after.features).map(([k, v]) => [k, v - (before.features[k] ?? 0)])),
    // Imported accepted offers predate the run and are not new feature use.
    featureBaseline: Object.fromEntries(Object.entries(before.features).filter(([key]) => key.startsWith('extension:'))),
    endState: end.endState, jerseyRetirements: { count: ceremonies.length, completed: ceremonies.filter(c => c.status === 'COMPLETED').length,
      byTeam: counts(ceremonies.map(c => c.teamId)), ceremonies } };
}

/** Aggregate only observed seasons. Partial standings never count as following-season outcomes. */
export function wholeRunReport(seasons: SeasonMetrics[]) {
  const reports = seasons.flatMap(s => s.diagnostics ? [s.diagnostics] : []);
  for (const r of reports) for (const entry of r.rebuilds) entry.followingSeasons = seasons
    .filter(s => !s.partial && s.season > entry.season && s.wins.byTeam[entry.teamId] !== undefined)
    .map(s => ({ season: s.season, wins: s.wins.byTeam[entry.teamId]!, change: entry.wins === null ? null : s.wins.byTeam[entry.teamId]! - entry.wins }));
  const sum: Record<string, number> = {};
  for (const r of reports) for (const [key, n] of Object.entries(r.featureUsage)) sum[key] = (sum[key] ?? 0) + n;
  const ceremonies = reports.flatMap(r => r.jerseyRetirements.ceremonies);
  return { seasonsObserved: reports.length, tradeVolume: {
    trades: reports.reduce((n, r) => n + r.tradeVolume.trades, 0), players: reports.reduce((n, r) => n + r.tradeVolume.players, 0),
    picks: reports.reduce((n, r) => n + r.tradeVolume.picks, 0), swaps: reports.reduce((n, r) => n + r.tradeVolume.swaps, 0),
    draftRights: reports.reduce((n, r) => n + r.tradeVolume.draftRights, 0), bySeason: reports.map(r => ({ season: r.season, ...r.tradeVolume })) },
    tradeValueBalance: summarizeTradeValues(reports.flatMap(r => r.tradeValueBalance.details)).summary,
    ratingTiers: reports.map(r => ({ season: r.season, ...r.ratingTiers })),
    ratingByAge: reports.map(r => ({ season: r.season, ages: r.ratingByAge })),
    unsignedStarsAfterFaDay7: reports.map(r => ({ season: r.season, snapshot: r.unsignedStarsAfterFaDay7 })),
    rebuilds: reports.flatMap(r => r.rebuilds),
    distributionBasis: 'pooled end-of-season team observations; population standard deviation',
    payroll: distribution(reports.flatMap(r => Object.values(r.payroll?.byTeam ?? {}))),
    talent: distribution(reports.flatMap(r => Object.values(r.talent.byTeam))),
    contenderTurnover: reports.map(r => ({ season: r.season, ...r.contenders })), featureUsage: sum,
    featureBaseline: reports[0]?.featureBaseline ?? {},
    seasonEnds: reports.map(r => ({ season: r.season, partial: r.partial, ...r.endState })),
    jerseyRetirements: { count: ceremonies.length, completed: ceremonies.filter(c => c.status === 'COMPLETED').length,
      bySeason: counts(ceremonies.map(c => String(c.season))), byTeam: counts(ceremonies.map(c => c.teamId)), ceremonies } };
}

/** The text summary carries every report section and ceremony's complete rubric evidence. */
export function reportingSummary(seasons: SeasonMetrics[], run: ReturnType<typeof wholeRunReport>): string[] {
  const lines: string[] = [];
  const spread = (d: ReturnType<typeof distribution>) => d ? `min ${d.min.toFixed(2)}, median ${d.median.toFixed(2)}, max ${d.max.toFixed(2)}, std ${d.std.toFixed(2)}, spread ${d.spread.toFixed(2)} (n=${d.count})` : 'unavailable';
  const jerseys = (label: string, j: { count: number; completed: number; byTeam: Record<string, number>; ceremonies: Ceremony[] }) => {
    lines.push(`${label} jerseyRetirements: ${j.count} ceremonies, ${j.completed} numbers retired; byTeam ${JSON.stringify(j.byTeam)}`);
    for (const c of j.ceremonies) lines.push(`${label} jersey: S${c.season} ${c.player} (${c.playerId}), ${c.teamId} No. ${c.number ?? 'UNAVAILABLE'}; ${c.trigger}; ${c.points} points; rubric ${JSON.stringify(c.breakdown)}; sourcePoints ${JSON.stringify(c.sourcePoints)}; sourceShare ${JSON.stringify(c.sourceShare)}`);
  };
  for (const s of seasons) if (s.diagnostics) {
    const r = s.diagnostics, label = `S${s.season}${r.partial ? ' partial' : ''}`;
    lines.push(`${label} tradeVolume: ${JSON.stringify(r.tradeVolume)}; events through ${r.eventThrough}`,
      `${label} tradeValueBalance: ${JSON.stringify(r.tradeValueBalance.summary)}`,
      `${label} ratingTiers: ${r.ratingTiers.ninetyPlus} at 90+, ${r.ratingTiers.eightyPlus} at 80+`,
      `${label} ratingByAge (age=mean OVR/count): ${Object.entries(r.ratingByAge).map(([age, { n, meanOvr }]) => `${age}=${meanOvr.toFixed(1)}/${n}`).join(', ')}`,
      `${label} unsignedStarsAfterFaDay7: ${r.unsignedStarsAfterFaDay7 ? `${r.unsignedStarsAfterFaDay7.players.length} on ${r.unsignedStarsAfterFaDay7.date}` : 'unavailable'}`,
      `${label} rebuilds: ${JSON.stringify(r.rebuilds)}; ${r.rebuildObservation}; teams at end ${r.rebuildTeamsAtEnd.join(',')}`,
      `${label} payroll: ${spread(r.payroll?.distribution ?? null)}; talent (${r.talent.definition}): ${spread(r.talent.distribution)}`,
      `${label} contenders: top ${r.contenders.topN} ${r.contenders.teams.join(',')}; overlap ${r.contenders.overlap ?? 'N/A'}; entered ${r.contenders.entered.join(',')}; exited ${r.contenders.exited.join(',')}`,
      `${label} draftClasses (best peak OVR; 90+/95+ peak counts; best current OVR): ${r.draftClasses.map(c => `${c.year}: ${c.bestPeak}/${c.count90}/${c.count95}/${c.bestCurrentOverall}`).join(', ')}`,
      `${label} featureUsage: ${JSON.stringify(r.featureUsage)}`,
      `${label} financials: ${JSON.stringify(r.financials)}; active players (including free agents) by age: ${JSON.stringify(r.ageBands)}`,
      `${label} end ${r.endState.date}: unresolvedPromises ${JSON.stringify(r.endState.unresolvedPromises)}; temporaryRosterSlots ${JSON.stringify(r.endState.temporaryRosterSlots)}`);
    jerseys(label, r.jerseyRetirements);
  }
  lines.push(`whole-run tradeVolume: ${JSON.stringify(run.tradeVolume)}`,
    `whole-run tradeValueBalance: ${JSON.stringify(run.tradeValueBalance)}`,
    `whole-run rebuilds: ${JSON.stringify(run.rebuilds)}`,
    `whole-run payroll: ${spread(run.payroll)}; talent: ${spread(run.talent)}; ${run.distributionBasis}`,
    `whole-run contenderTurnover: ${JSON.stringify(run.contenderTurnover)}`,
    `whole-run featureUsage: ${JSON.stringify(run.featureUsage)}`,
    `whole-run featureBaseline (imported/pre-run extensions): ${JSON.stringify(run.featureBaseline)}`,
    `whole-run seasonEnds: ${JSON.stringify(run.seasonEnds)}`);
  jerseys('whole-run', run.jerseyRetirements);
  return lines;
}
