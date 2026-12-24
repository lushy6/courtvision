import { readNamespace } from '../save/namespaceStore.js';
import { coachHeadshot } from '../coaching/portraits.js';
import { and, eq, inArray } from 'drizzle-orm';
import { award, cbaEvidence, person, playerAccolade, playerSeasonStats, saveMeta, season, seasonAwardRun, staff, team, teamSeasonStats, type SaveHandle } from '@nba/schema';
import { readEffectivePlayerAccolades } from '../contracts/extensionEvidence.js';
import { championId, ROUND_LABEL, seasonSeries, type PlayoffRound } from '../season/postseason.js';
import { cupHonors, recordedCups } from './cupHonors.js';
import { CONFERENCE_MVP_WINNERS, conferenceHistory, storedAwardOrigin } from './conferenceFinalsHistory.js';
import { leagueStatsView, type LeagueStatsDto } from '../stats/leagueStats.js';
import { nbaAwardArchive, nbaCupChampion, nbaSeasonChampion } from './nbaAwardArchive.js';
import { nbaPostseasonBracket, nbaSeasonVoting } from './nbaPostseasonArchive.js';
import { importedTeamSeasons } from '../save/publicStats.js';
import seriesJson from './conference-finals-series-stats.json' with { type: 'json' };
import { nbaHistoryIdentity, nbaLeagueStatistics, nbaSeasonsBeforeSave, nbaStatisticsSourceFor } from './nbaSeasonStatistics.js';

const seriesAsset = seriesJson as unknown as { version: number; source: string; retrievedOn: string; lines: Array<{ season: number; conference: string; playerId: string; games: number; seriesGames: number; pts: number; reb: number; ast: number }>; unavailable: Array<never> };

export const HISTORY_AWARDS = [
  ['CUP', 'League Cup champion'], ['CUP_MVP', 'League Cup MVP'],
  ['MVP', 'Most Valuable Player'], ['DPOY', 'Defensive Player of the Year'], ['FINALS_MVP', 'Finals MVP'], ['ECF_MVP', 'Eastern Conference Finals MVP'], ['WCF_MVP', 'Western Conference Finals MVP'],
  ['ROY', 'Rookie of the Year'], ['SMOY', 'Sixth Man of the Year'], ['MIP', 'Most Improved Player'],
  ['CLUTCH', 'Clutch Player of the Year'], ['COY', 'Coach of the Year'], ['EOY', 'Executive of the Year'],
  ['ALL_NBA_1', 'All-League First Team'], ['ALL_NBA_2', 'All-League Second Team'], ['ALL_NBA_3', 'All-League Third Team'],
  ['ALL_DEF_1', 'All-Defensive First Team'], ['ALL_DEF_2', 'All-Defensive Second Team'],
  ['ALL_ROOKIE_1', 'All-Rookie First Team'], ['ALL_ROOKIE_2', 'All-Rookie Second Team'],
  ['ALL_STAR', 'All-Star selections'],
] as const;
type NamedPlayer = { playerId: string; name: string; photoId?: string;
  selection?: string; replacedPlayer?: string | null; injuryReplacement?: boolean; commissionerAddition?: boolean; note?: string | null };
export interface HistoryArchiveDto {
  asOf: string; seasons: number[]; selectedSeason: number | null;
  champion: { teamId: string; name: string; source?: string } | null;
  cupChampion?: { teamId: string; name: string } | null;
  awards: { type: string; label: string; winners: (NamedPlayer & { provenance: 'IMPORTED' | 'SIMULATED' | 'STORED'; source: string | null; stat?: string | null; coachPortrait?: { id: string; headshotUrl?: string | undefined; playerId?: string | undefined } })[] }[];
  standings: { teamId: string; name: string; conference: string; division?: string; wins: number; losses: number; winPct: number | null; seed: number | null; netRating: number | null; ppg?: number | null; oppg?: number | null; ortg?: number | null; drtg?: number | null; pace?: number | null }[];
  standingsSource?: string;
  standingsProvider?: NonNullable<LeagueStatsDto['importedSource']>;
  playerStats?: LeagueStatsDto;
  bracket: { id: string; round: string; conference: string | null; highTeam: string; lowTeam: string; highTeamId?: string; lowTeamId?: string; highSeed: number | null; lowSeed: number | null; highWins: number; lowWins: number; winner: string | null }[];
  bracketSource?: string;
  voting: { award: string; model: string; label: string; source?: string; finishers: (NamedPlayer & { rank: number; score: number })[] | null }[];
  leaders: { stat: string; label: string; players: (NamedPlayer & { total: number; games: number })[] }[];
  notes: string[];
}

/** Uses effective accolade heads, including revocations, rather than recounting superseded receipts. */
export function effectiveArchiveAccolades(save: SaveHandle, asOf: string) {
  const ids = save.db.selectDistinct({ playerId: playerAccolade.playerId }).from(playerAccolade).all();
  return ids.flatMap(({ playerId }) => readEffectivePlayerAccolades(save, playerId, asOf))
    .filter(a => a.recognition === 'OFFICIAL_FINAL' || a.recognition === 'SIMULATED_FINAL');
}
/** Broad history awards are separate from contract-eligibility accolades. Keep their unknown provenance explicit. */
export function storedHistoryAwards(save: SaveHandle) {
  return [...save.db.select().from(award).all().filter(a => ['FINALS_MVP', 'ECF_MVP', 'WCF_MVP', 'COY', 'EOY', 'ROY', 'SMOY', 'MIP', 'CLUTCH', 'ALL_ROOKIE_1', 'ALL_ROOKIE_2', 'ALL_DEF_1', 'ALL_DEF_2', 'ALL_STAR'].includes(a.type)), ...cupHonors(save)];
}

/** No settlement, award voting, stat recomputation or history backfill occurs on read. */
export function historyArchiveView(save: SaveHandle, requestedSeason?: number): HistoryArchiveDto {
  const meta = save.db.select().from(saveMeta).get()!;
  const asOf = `${meta.currentDate}T23:59:59.999Z`;
  const effectiveAccolades = effectiveArchiveAccolades(save, asOf);
  const storedAwards = storedHistoryAwards(save);
  const people = save.db.select({ id: person.id, first: person.firstName, last: person.lastName, birthDate: person.birthDate }).from(person).all();
  const names = new Map(people.map(p => [p.id, `${p.first} ${p.last}`.trim()]));
  const priorAwards = nbaAwardArchive(save, meta.currentDate, people.map(p => ({ playerId: p.id, name: names.get(p.id)!, birthDate: p.birthDate })))
    .filter(a => !storedAwards.some(saved => saved.season === a.season && saved.type === a.type)
      && !effectiveAccolades.some(saved => saved.recognition === 'SIMULATED_FINAL' && saved.season === a.season && saved.type === a.type));
  const publishedAwards = new Set(priorAwards.map(a => `${a.season}:${a.type}`));
  const accolades = effectiveAccolades.filter(a => a.recognition !== 'OFFICIAL_FINAL' || !publishedAwards.has(`${a.season}:${a.type}`));
  const teams = new Map(save.db.select().from(team).all().map(t => [t.id, t]));
  const priorTeamStats = importedTeamSeasons(readNamespace(save, 'publicStatsSource'), meta.currentDate)
    .filter(entry => entry.rows.every(row => teams.has(row.teamId)));
  const nbaSeasons = nbaSeasonsBeforeSave(save, meta.currentDate);
  const cups = recordedCups(save);
  const runs = save.db.select().from(seasonAwardRun).all().filter(r => r.effectiveAt <= asOf && r.status === 'RECOGNIZED');
  const seasons = [...new Set([
    ...save.db.select({ season: season.season }).from(season).all().map(r => r.season),
    ...accolades.map(a => a.season), ...storedAwards.map(a => a.season), ...priorAwards.map(a => a.season), ...priorTeamStats.map(entry => entry.season), ...nbaSeasons.map(entry => entry.season),
    ...runs.map(r => r.season), ...Object.keys(cups).map(Number),
    ...save.db.selectDistinct({ season: teamSeasonStats.season }).from(teamSeasonStats).all().map(r => r.season),
    ...save.db.selectDistinct({ season: playerSeasonStats.season }).from(playerSeasonStats).all().map(r => r.season),
  ])].sort((a, b) => b - a);
  const selectedSeason = requestedSeason ?? seasons[0] ?? null;
  if (requestedSeason !== undefined && !seasons.includes(requestedSeason)) throw new RangeError('Season history unavailable');
  const teamName = (id: string) => { const t = teams.get(id); return t ? `${t.city} ${t.name}` : id; };
  const playerName = (id: string): NamedPlayer => ({ playerId: id, name: names.get(id) ?? id });
  const evidenceIds = [...new Set(accolades.filter(a => a.season === selectedSeason).map(a => a.evidenceId))];
  const sources = new Map((evidenceIds.length ? save.db.select({ id: cbaEvidence.id, source: cbaEvidence.sourceRef }).from(cbaEvidence)
    .where(inArray(cbaEvidence.id, evidenceIds)).all() : []).map(e => [e.id, e.source]));
  const staffPeople = new Map(save.db.select({ id: staff.id, personId: staff.personId }).from(staff).all().map(s => [s.personId, s.id]));
  const identities = (meta.settings.coachingEcosystem as { profiles?: Record<string, { playerId?: string }> } | undefined)?.profiles;
  const awards = HISTORY_AWARDS.map(([type, label]) => ({ type, label, winners: [
    ...accolades.filter(a => a.season === selectedSeason && a.type === type).map(a => ({ ...playerName(a.playerId), provenance: a.recognition === 'OFFICIAL_FINAL' ? 'IMPORTED' as const : 'SIMULATED' as const, source: sources.get(a.evidenceId) ?? null })),
    ...[...new Map(storedAwards.filter(a => a.season === selectedSeason && a.type === type).map(a => [a.personId, a])).values()].map(a => ({ ...playerName(a.personId), ...storedAwardOrigin(save, a) })),
    ...priorAwards.filter(a => a.season === selectedSeason && a.type === type && !storedAwards.some(saved => saved.season === a.season && saved.type === a.type
      && (saved.personId === a.playerId || a.type === 'ECF_MVP' || a.type === 'WCF_MVP'))),
  ].map(w => type === 'COY' || type === 'EOY' ? { ...w, coachPortrait: { id: staffPeople.get(w.playerId) ?? w.playerId, headshotUrl: coachHeadshot(w.name), playerId: identities?.[staffPeople.get(w.playerId) ?? '']?.playerId } } : w) }));
  const series = selectedSeason === null ? [] : [...seasonSeries(save, selectedSeason).values()].filter(s => s.round in ROUND_LABEL);
  const champ = selectedSeason === null ? null : championId(save, selectedSeason);
  const recordedTeams = selectedSeason === null ? [] : save.db.select().from(teamSeasonStats)
    .where(and(eq(teamSeasonStats.season, selectedSeason), eq(teamSeasonStats.seasonType, 'REGULAR_SEASON'))).all();
  const standings = recordedTeams.map(r => {
      const first = series.find(s => s.round === 'R1' && (s.highSeedTeamId === r.teamId || s.lowSeedTeamId === r.teamId));
      return { teamId: r.teamId, name: teamName(r.teamId), conference: teams.get(r.teamId)?.conference ?? 'Unavailable', wins: r.w, losses: r.l,
        winPct: r.w + r.l ? r.w / (r.w + r.l) : null, seed: first ? first.highSeedTeamId === r.teamId ? first.highSeed : first.lowSeed : null, netRating: r.netRtg,
        ppg: r.gp ? r.pts / r.gp : null, oppg: r.gp && typeof r.opp.pts === 'number' ? r.opp.pts / r.gp : null, ortg: r.ortg, drtg: r.drtg, pace: r.pace };
    });
  // The active season includes teams that have not played yet. Do not fabricate missing historical records.
  const activeSeason = save.db.select().from(season).all().map(row => row.season).sort((a, b) => b - a)[0];
  const importedChampion = !champ && selectedSeason !== null && selectedSeason !== activeSeason && !series.length
    ? nbaSeasonChampion(save, meta.currentDate, selectedSeason) : null;
  const nbaSeason = selectedSeason !== activeSeason ? nbaSeasons.find(entry => entry.season === selectedSeason) : undefined;
  const historicalTeamName = (id: string) => nbaSeason?.teams.find(row => row.teamId === id)?.name ?? teamName(id);
  const importedStandings = selectedSeason !== activeSeason && !standings.length ? priorTeamStats.find(entry => entry.season === selectedSeason) : undefined;
  const bundledStandings = !standings.length && !importedStandings ? nbaSeason : undefined;
  if (importedStandings) for (const row of importedStandings.rows) {
    standings.push({ teamId: row.teamId, name: teamName(row.teamId), conference: teams.get(row.teamId)!.conference,
      wins: row.wins, losses: row.losses, winPct: row.wins / (row.wins + row.losses), ppg: row.ppg, oppg: row.oppg,
      seed: null, netRating: null, ortg: null, drtg: null, pace: null });
  }
  if (bundledStandings) for (const row of bundledStandings.teams) {
    standings.push({ ...row, name: historicalTeamName(row.teamId), conference: teams.get(row.teamId)?.conference ?? 'Unavailable',
      winPct: row.wins / (row.wins + row.losses), seed: null });
  }
  if (selectedSeason === activeSeason) for (const t of teams.values()) {
    if (!standings.some(row => row.teamId === t.id)) standings.push({ teamId: t.id, name: teamName(t.id), conference: t.conference,
      wins: 0, losses: 0, winPct: null, seed: null, netRating: null, ppg: null, oppg: null, ortg: null, drtg: null, pace: null });
  }
  standings.sort((a, b) => a.conference.localeCompare(b.conference) || (b.winPct ?? -1) - (a.winPct ?? -1) || b.wins - a.wins || a.teamId.localeCompare(b.teamId));
  const historicalBracket = importedChampion && selectedSeason !== null ? nbaPostseasonBracket(selectedSeason, historicalTeamName) : [];
  // Bundled League results have sourced first-round seeds; never infer them from tied standings.
  if (bundledStandings) for (const row of standings) {
    const first = historicalBracket.find(s => s.round === 'First Round' && (s.highTeamId === row.teamId || s.lowTeamId === row.teamId));
    if (first) row.seed = first.highTeamId === row.teamId ? first.highSeed : first.lowSeed;
  }
  const bracket = historicalBracket.length ? historicalBracket : series.sort((a, b) => Object.keys(ROUND_LABEL).indexOf(a.round) - Object.keys(ROUND_LABEL).indexOf(b.round) || a.id.localeCompare(b.id))
    .map(s => ({ id: s.id, round: ROUND_LABEL[s.round as PlayoffRound], conference: s.conference, highTeam: teamName(s.highSeedTeamId), lowTeam: teamName(s.lowSeedTeamId),
      highTeamId: s.highSeedTeamId, lowTeamId: s.lowSeedTeamId, highSeed: s.highSeed, lowSeed: s.lowSeed, highWins: s.highWins, lowWins: s.lowWins, winner: s.winnerTeamId ? teamName(s.winnerTeamId) : null }));
  const voting: HistoryArchiveDto['voting'] = runs.filter(r => r.season === selectedSeason).flatMap(run => (['MVP', 'DPOY'] as const).map(award => {
    const candidates = run.pool.filter(p => p.status === 'ELIGIBLE' && run.coverageEvidenceIds.includes(`award-coverage:v1:${run.season}:${p.playerId}`));
    const complete = candidates.length > 0 && candidates.every(p => p.ballots?.[award] && p.ballots[award]!.voterCount > 0 && p.tieKeys?.[award]);
    return { award, model: run.modelVersion, label: run.label, finishers: complete ? [...candidates]
      .sort((a, b) => b.ballots![award]!.scoreMicroPointSum - a.ballots![award]!.scoreMicroPointSum || a.tieKeys![award].localeCompare(b.tieKeys![award]))
      .slice(0, 5).map((p, i) => ({ ...playerName(p.playerId), rank: i + 1, score: p.ballots![award]!.scoreMicroPointSum / p.ballots![award]!.voterCount })) : null };
  }));
  if (!voting.length && importedChampion && selectedSeason !== null) voting.push(...nbaSeasonVoting(selectedSeason));
  const playerRows = selectedSeason === null ? [] : save.db.select().from(playerSeasonStats)
    .where(and(eq(playerSeasonStats.season, selectedSeason), eq(playerSeasonStats.seasonType, 'REGULAR_SEASON'))).all();
  const totals = new Map<string, { games: number; pts: number; rebounds: number; ast: number; stl: number; blk: number }>();
  for (const row of playerRows) {
    const t = totals.get(row.playerId) ?? { games: 0, pts: 0, rebounds: 0, ast: 0, stl: 0, blk: 0 };
    t.games += row.gp; t.pts += row.pts; t.rebounds += row.orb + row.drb; t.ast += row.ast; t.stl += row.stl; t.blk += row.blk;
    totals.set(row.playerId, t);
  }
  const leaders = ([['pts', 'Points'], ['rebounds', 'Rebounds'], ['ast', 'Assists'], ['stl', 'Steals'], ['blk', 'Blocks']] as const).map(([stat, label]) => ({ stat, label,
    players: [...totals].filter(([, t]) => t.games > 0).sort((a, b) => b[1][stat] - a[1][stat] || a[0].localeCompare(b[0])).slice(0, 5)
      .map(([id, t]) => ({ ...playerName(id), total: t[stat], games: t.games })) }));
  const cupChampion = selectedSeason === null ? undefined : cups[selectedSeason]?.winnerTeamId ?? nbaCupChampion(save, meta.currentDate, selectedSeason);
  const recordedStats = selectedSeason === null ? undefined : leagueStatsView(save, 'REGULAR_SEASON', selectedSeason);
  const playerStats = nbaSeason && !recordedStats?.rows.length ? nbaLeagueStatistics(nbaSeason, names, new Map(people.map(p => [p.id, p.birthDate]))) : recordedStats;
  const champion = champ ? { teamId: champ, name: teamName(champ) } : importedChampion && { ...importedChampion, name: historicalTeamName(importedChampion.teamId) };
  // Winner stat lines: players show season averages, ECF/WCF MVPs the averages of their conference-finals series,
  // coaches and executives their team's record. Missing evidence is left null, never filled from another sample.
  const perGame = (g: number, pts: number, reb: number, ast: number) => g > 0 ? `${(pts / g).toFixed(1)} PTS · ${(reb / g).toFixed(1)} REB · ${(ast / g).toFixed(1)} AST` : null;
  const importedRows = new Map((playerStats?.rows ?? []).map(r => [r.playerId, r]));
  const seriesLine = (playerId: string, conference: 'EAST' | 'WEST') => {
    if (selectedSeason === null) return null;
    const r = save.sqlite.prepare(`SELECT COUNT(*) AS g, SUM(l.pts) AS pts, SUM(l.orb + l.drb) AS reb, SUM(l.ast) AS ast
      FROM player_game_log l JOIN game g ON g.id = l.game_id JOIN playoff_series s ON s.id = g.series_id
      WHERE s.season = ? AND s.round = 'CONF_FINALS' AND s.conference = ? AND g.status = 'FINAL' AND l.player_id = ? AND l.seconds_played_ds > 0`)
      .get(selectedSeason, conference, playerId) as { g: number; pts: number | null; reb: number | null; ast: number | null };
    if (r.g > 0) return perGame(r.g, r.pts ?? 0, r.reb ?? 0, r.ast ?? 0);
    // Imported seasons carry no per-game rows: use the sourced series totals (Basketball-Reference box scores, see the asset).
    const sourcedId = playerId.startsWith('nba-history:') && conferenceHistory(save)
      ? CONFERENCE_MVP_WINNERS.find(([year, side]) => year === selectedSeason + 1 && side === conference)?.[2] : playerId;
    const sourced = seriesAsset.lines.find(l => l.season === selectedSeason && l.conference === conference && l.playerId === sourcedId);
    return sourced ? perGame(sourced.games, sourced.pts, sourced.reb, sourced.ast) : null;
  };
  const recordOf = (teamId: string | undefined) => { const r = teamId ? standings.find(x => x.teamId === teamId) : undefined; return r && r.wins + r.losses > 0 ? `${r.wins}-${r.losses}` : null; };
  const stored = storedAwards.filter(a => a.season === selectedSeason);
  const statted = awards.map(a => ({ ...a, winners: a.winners.map(w => {
    let stat: string | null = null;
    if (a.type === 'COY' || a.type === 'EOY') stat = recordOf(stored.find(x => x.type === a.type && x.personId === w.playerId)?.teamId
      ?? priorAwards.find(x => x.season === selectedSeason && x.type === a.type && x.playerId === w.playerId)?.teamId ?? undefined);
    else if (a.type === 'ECF_MVP' || a.type === 'WCF_MVP') stat = seriesLine(w.playerId, a.type === 'ECF_MVP' ? 'EAST' : 'WEST');
    else if (!a.type.startsWith('ALL_') && !a.type.startsWith('CUP')) {
      const t = totals.get(w.playerId), imp = importedRows.get(w.playerId);
      stat = t ? perGame(t.games, t.pts, t.rebounds, t.ast) : imp && imp.gp > 0 ? perGame(imp.gp, imp.pts, imp.rebounds ?? (imp.orb ?? 0) + (imp.drb ?? 0), imp.ast) : null;
    }
    const identity = selectedSeason === null ? undefined : nbaHistoryIdentity(selectedSeason, w.name);
    return { ...w, ...(stat ? { stat } : {}), ...(identity?.nbaId ? { photoId: `nba-${identity.nbaId}` } : {}) };
  }) }));
  return { asOf: meta.currentDate, seasons, selectedSeason, champion, cupChampion: cupChampion ? { teamId: cupChampion, name: teamName(cupChampion) } : null, awards: statted,
    standings: standings.map(row => { const t = teams.get(row.teamId); return t ? { ...row, division: t.division } : row; }), bracket, voting, leaders,
    ...(importedStandings ? { standingsSource: importedStandings.source } : {}),
    ...(bundledStandings ? { standingsProvider: nbaStatisticsSourceFor(bundledStandings.season) } : {}),
    ...(historicalBracket.length && selectedSeason !== null ? { bracketSource: selectedSeason <= 2020 ? `https://www.nba.com/news/history-season-review-${selectedSeason}-${String(selectedSeason + 1).slice(-2)}` : `https://www.nba.com/news/${selectedSeason + 1}-nba-playoffs-schedule` } : {}),
    ...(playerStats ? { playerStats } : {}),
    notes: ['Imported awards retain their source labels; simulated awards retain their saved recognition. Unavailable means no supported evidence, not that no award was won.',
      `Conference Finals MVP awards began in 2022 (2021–22 season). ${conferenceHistory(save) ? 'Sourced import coverage: ' + (conferenceHistory(save)!.unavailable.length ? conferenceHistory(save)!.unavailable.map(a => `${a.awardYear} ${a.conference}: ${a.reason}`).join('; ') : 'all listed recipients are present.') : 'Historical import evidence is unavailable for this save.'}`,
      'Standings use retained regular-season totals, sorted by win percentage within conference. Ties are not re-adjudicated; seeds come only from recorded first-round brackets.',
      'Statistical leaders use regular-season totals across all teams, without a games qualification. Current and partial seasons contain only recorded games.',
      'Historical award voting shows published League point totals. Simulated voting uses the saved final ballots.',
      'League Cup history includes sourced champions and MVPs from before the save and saved results from play. Player titles require recorded championship-game participation. Cup honors are separate from League championships and CBA award eligibility.'] };
}
