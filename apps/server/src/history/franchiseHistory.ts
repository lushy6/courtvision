import { and, desc, eq } from 'drizzle-orm';
import { playerSeasonStats, rosterSlot, saveMeta, season, staff, team, teamApronHistory, teamSeasonStats, type SaveHandle } from '@nba/schema';
import { offseasonSettings } from '../offseason/store.js';
import { championId, seasonSeries } from '../season/postseason.js';
import { effectiveArchiveAccolades, storedHistoryAwards } from './archive.js';
import { readLeagueHistoryBaseline, recordedJerseyNumber } from './leagueHistoryBaseline.js';
import { savedSettingsIfAny, updateSettingsNamespace } from '../save/settingsMemo.js';
import { mergedColdNamespace } from '../save/coldSettings.js';

const STATS = ['points', 'rebounds', 'assists', 'steals', 'blocks'] as const;
type Stat = typeof STATS[number];
type Production = { playerId: string; season: number; teamId: string; games: number; totals: Record<Stat, number> };
export type Holder = { playerId: string; value: number; seasons: number[] };
export interface FranchiseSeason {
  key: string; season: number; teamId: string; capturedOn: string;
  record: { wins: number; losses: number } | null;
  playoffFinish: string;
  championshipContributors: string[];
  playoffEvidence: ReturnType<typeof seasonSeries> extends Map<string, infer T> ? T[] : never;
  awards: { playerId: string; type: string; origin: string; franchiseEvidence: 'SEASON_STATS' | 'UNAVAILABLE' }[];
  financials: { closeBooks: unknown; taxAssessment: unknown; apron: typeof teamApronHistory.$inferSelect | null };
  roster: { playerId: string; number: string | null; observedOn: string; since: string }[];
  coaches: (typeof staff.$inferSelect)[];
  production: Production[];
  baseline: { version: string; allTimeTotals: unknown; bestRecord: unknown; worstRecord: unknown } | null;
  inProgress?: boolean;
}
export interface FranchiseHistory {
  version: 1;
  seasons: Record<string, FranchiseSeason>;
  records: Record<string, { scope: 'SIMULATED_ONLY'; holders: Holder[] }>;
  milestones: Record<string, { key: string; season: number; teamId: string; stat: Stat; kind: 'SINGLE_SEASON' | 'CAREER'; result: 'ESTABLISHED' | 'BROKEN' | 'TIED'; previous: Holder[]; holders: Holder[]; evidence: Production[] }>;
}

/** Pure museum reader: missing pre-save coverage is never promoted to a zero record. */
export function franchiseHistory(save: SaveHandle): FranchiseHistory {
  return (mergedColdNamespace(save, 'franchiseHistory', savedSettingsIfAny(save)?.franchiseHistory) as unknown as FranchiseHistory | undefined)
    ?? { version: 1, seasons: {}, records: {}, milestones: {} };
}

/** Museum reader enriching archived franchise history with live in-progress season stats without writes. */
export function franchiseMuseumHistory(save: SaveHandle, teamId: string): { history: FranchiseHistory; inProgressSeason: number | null } {
  const history = structuredClone(franchiseHistory(save));
  const seasons: Record<string, FranchiseSeason> = Object.fromEntries(
    Object.entries(history.seasons).filter(([, s]) => s.teamId === teamId)
  );
  const records: Record<string, { scope: 'SIMULATED_ONLY'; holders: Holder[] }> = Object.fromEntries(
    Object.entries(history.records).filter(([key]) => key.startsWith(`${teamId}:`))
  );
  const milestones = Object.fromEntries(
    Object.entries(history.milestones).filter(([, m]) => m.teamId === teamId)
  );

  const currentSeasonRow = save.db.select({ season: season.season }).from(season).orderBy(desc(season.season)).get();
  const currentSeason = currentSeasonRow?.season ?? null;

  // Archived seasons keep precedence; never double count a season
  const isArchived = currentSeason !== null && Boolean(seasons[`${currentSeason}:${teamId}`]);

  let inProgressSeason: number | null = null;

  if (currentSeason !== null && !isArchived) {
    const standings = save.db.select()
      .from(teamSeasonStats)
      .where(and(
        eq(teamSeasonStats.season, currentSeason),
        eq(teamSeasonStats.seasonType, 'REGULAR_SEASON'),
        eq(teamSeasonStats.teamId, teamId)
      ))
      .get();

    const playerRows = save.db.select()
      .from(playerSeasonStats)
      .where(and(
        eq(playerSeasonStats.season, currentSeason),
        eq(playerSeasonStats.seasonType, 'REGULAR_SEASON'),
        eq(playerSeasonStats.teamId, teamId)
      ))
      .all();

    const liveProduction: Production[] = playerRows
      .filter(r => r.gp > 0)
      .map(r => ({
        playerId: r.playerId,
        teamId,
        season: currentSeason,
        games: r.gp,
        totals: { points: r.pts, rebounds: r.orb + r.drb, assists: r.ast, steals: r.stl, blocks: r.blk }
      }));

    const hasLiveStandings = standings && (standings.w + standings.l > 0);
    const hasLiveStats = liveProduction.length > 0;

    if (hasLiveStandings || hasLiveStats) {
      inProgressSeason = currentSeason;
      const liveKey = `${currentSeason}:${teamId}`;
      const currentDate = save.db.select({ d: saveMeta.currentDate }).from(saveMeta).get()?.d ?? '';
      seasons[liveKey] = {
        key: liveKey,
        season: currentSeason,
        teamId,
        capturedOn: currentDate,
        record: standings ? { wins: standings.w, losses: standings.l } : null,
        playoffFinish: 'IN_PROGRESS',
        championshipContributors: [],
        playoffEvidence: [],
        awards: [],
        financials: { closeBooks: null, taxAssessment: null, apron: null },
        roster: [],
        coaches: [],
        production: liveProduction,
        baseline: null,
        inProgress: true,
      };

      const archivedProduction = Object.values(seasons)
        .filter(s => s.teamId === teamId && !s.inProgress)
        .flatMap(s => s.production);

      for (const kind of ['SINGLE_SEASON', 'CAREER'] as const) {
        for (const stat of STATS) {
          const recordKey = `${teamId}:${kind}:${stat}`;
          if (kind === 'SINGLE_SEASON') {
            type Candidate = { playerId: string; value: number; season: number; isLive: boolean };
            const candidates: Candidate[] = [];
            const archivedByPlayerSeason = new Map<string, Candidate>();
            for (const p of archivedProduction) {
              const val = p.totals[stat];
              if (val > 0) {
                const k = `${p.playerId}:${p.season}`;
                const existing = archivedByPlayerSeason.get(k);
                if (existing) {
                  existing.value += val;
                } else {
                  archivedByPlayerSeason.set(k, { playerId: p.playerId, value: val, season: p.season, isLive: false });
                }
              }
            }
            candidates.push(...archivedByPlayerSeason.values());

            const liveByPlayer = new Map<string, Candidate>();
            for (const p of liveProduction) {
              const val = p.totals[stat];
              if (val > 0) {
                const existing = liveByPlayer.get(p.playerId);
                if (existing) {
                  existing.value += val;
                } else {
                  liveByPlayer.set(p.playerId, { playerId: p.playerId, value: val, season: currentSeason, isLive: true });
                }
              }
            }
            candidates.push(...liveByPlayer.values());

            if (candidates.length > 0) {
              const maxVal = Math.max(...candidates.map(c => c.value));
              const topCandidates = candidates.filter(c => c.value === maxVal);
              const playerMap = new Map<string, { playerId: string; value: number; seasons: number[]; isLive: boolean }>();
              for (const c of topCandidates) {
                const existing = playerMap.get(c.playerId);
                if (existing) {
                  if (!existing.seasons.includes(c.season)) existing.seasons.push(c.season);
                  if (!c.isLive) existing.isLive = false;
                } else {
                  playerMap.set(c.playerId, { playerId: c.playerId, value: c.value, seasons: [c.season], isLive: c.isLive });
                }
              }
              const holders: Holder[] = [...playerMap.values()]
                .sort((a, b) => (a.isLive ? 1 : 0) - (b.isLive ? 1 : 0) || a.playerId.localeCompare(b.playerId))
                .map(h => ({ playerId: h.playerId, value: h.value, seasons: h.seasons.sort((x, y) => x - y) }));

              records[recordKey] = { scope: 'SIMULATED_ONLY', holders };
            }
          } else {
            type CareerEntry = { playerId: string; value: number; seasons: number[]; hasArchived: boolean; hasLive: boolean };
            const careerMap = new Map<string, CareerEntry>();
            for (const p of archivedProduction) {
              const val = p.totals[stat];
              const entry = careerMap.get(p.playerId) ?? { playerId: p.playerId, value: 0, seasons: [], hasArchived: false, hasLive: false };
              entry.value += val;
              entry.hasArchived = true;
              if (!entry.seasons.includes(p.season)) entry.seasons.push(p.season);
              careerMap.set(p.playerId, entry);
            }
            for (const p of liveProduction) {
              const val = p.totals[stat];
              const entry = careerMap.get(p.playerId) ?? { playerId: p.playerId, value: 0, seasons: [], hasArchived: false, hasLive: false };
              entry.value += val;
              entry.hasLive = true;
              if (!entry.seasons.includes(p.season)) entry.seasons.push(p.season);
              careerMap.set(p.playerId, entry);
            }

            const activeHolders = [...careerMap.values()].filter(e => e.value > 0);
            if (activeHolders.length > 0) {
              const maxVal = Math.max(...activeHolders.map(e => e.value));
              const topHolders = activeHolders.filter(e => e.value === maxVal);
              topHolders.sort((a, b) => {
                const aPureArchived = a.hasArchived && !a.hasLive;
                const bPureArchived = b.hasArchived && !b.hasLive;
                if (aPureArchived !== bPureArchived) return aPureArchived ? -1 : 1;
                return a.playerId.localeCompare(b.playerId);
              });
              const holders: Holder[] = topHolders.map(h => ({
                playerId: h.playerId,
                value: h.value,
                seasons: h.seasons.sort((x, y) => x - y),
              }));
              records[recordKey] = { scope: 'SIMULATED_ONLY', holders };
            }
          }
        }
      }
    }
  }

  return {
    history: {
      version: 1,
      seasons,
      records,
      milestones,
    },
    inProgressSeason,
  };
}

/** Rollover only, before roster trimming/retirement; caller owns the atomic transaction. */
export function archiveFranchiseSeason(save: SaveHandle, year: number, date: string): void {
  if (!save.sqlite.inTransaction) throw new Error('Franchise history requires the rollover transaction.');
  const history = structuredClone(franchiseHistory(save));
  const baseline = readLeagueHistoryBaseline(save);
  const off = offseasonSettings(save);
  const rows = save.db.select().from(playerSeasonStats).where(and(eq(playerSeasonStats.season, year), eq(playerSeasonStats.seasonType, 'REGULAR_SEASON'))).all();
  const standings = save.db.select().from(teamSeasonStats).where(and(eq(teamSeasonStats.season, year), eq(teamSeasonStats.seasonType, 'REGULAR_SEASON'))).all();
  const series = [...seasonSeries(save, year).values()];
  const champion = championId(save, year);
  const postseason = save.db.select().from(playerSeasonStats).where(and(eq(playerSeasonStats.season, year), eq(playerSeasonStats.seasonType, 'PLAYOFFS'))).all();
  const awards = [
    ...effectiveArchiveAccolades(save, `${date}T23:59:59.999Z`).filter(a => a.season === year).map(a => ({ playerId: a.playerId, type: a.type, origin: a.recognition })),
    ...storedHistoryAwards(save).filter(a => a.season === year).map(a => ({ playerId: a.personId, type: a.type, origin: 'STORED' })),
  ];
  const slots = save.db.select().from(rosterSlot).all();
  const coaches = save.db.select().from(staff).all();
  const aprons = save.db.select().from(teamApronHistory).where(eq(teamApronHistory.season, year)).all();
  for (const t of save.db.select().from(team).all()) {
    const key = `${year}:${t.id}`;
    if (history.seasons[key]) continue;
    const f = baseline?.snapshot.franchises.find(f => f.teamId === t.id);
    const record = standings.find(r => r.teamId === t.id);
    const playoffs = series.filter(s => s.highSeedTeamId === t.id || s.lowSeedTeamId === t.id);
    const eliminated = playoffs.find(s => s.winnerTeamId && s.winnerTeamId !== t.id);
    const production: Production[] = rows.filter(r => r.teamId === t.id && r.gp > 0).map(r => ({ playerId: r.playerId, teamId: t.id, season: year, games: r.gp,
      totals: { points: r.pts, rebounds: r.orb + r.drb, assists: r.ast, steals: r.stl, blocks: r.blk } }));
    history.seasons[key] = { key, season: year, teamId: t.id, capturedOn: date,
      record: record ? { wins: record.w, losses: record.l } : null,
      playoffFinish: champion === t.id ? 'CHAMPION' : eliminated ? `ELIMINATED_${eliminated.round}` : playoffs.length ? 'UNAVAILABLE' : record ? 'NO_RECORDED_PLAYOFF_APPEARANCE' : 'UNAVAILABLE',
      championshipContributors: champion === t.id ? postseason.filter(r => r.teamId === t.id && r.gp > 0).map(r => r.playerId) : [],
      playoffEvidence: playoffs,
      awards: awards.map(a => ({ ...a, franchiseEvidence: rows.filter(r => r.playerId === a.playerId && r.gp > 0).every(r => r.teamId === t.id)
        && production.some(r => r.playerId === a.playerId) ? 'SEASON_STATS' : 'UNAVAILABLE' })),
      financials: { closeBooks: off.seasonCloseBooks?.[year] ? { date: off.seasonCloseBooks[year]!.date, financials: off.seasonCloseBooks[year]!.financials,
        contractYears: off.seasonCloseBooks[year]!.contractYears.filter(c => c.year.teamId === t.id), deadMoney: off.seasonCloseBooks[year]!.deadMoney.filter(d => d.teamId === t.id) } : null,
        taxAssessment: off.seasonTaxAssessments?.[year] ? { status: off.seasonTaxAssessments[year]!.status, date: off.seasonTaxAssessments[year]!.date,
          reason: off.seasonTaxAssessments[year]!.reason, measurement: off.seasonTaxAssessments[year]!.measurement, financials: off.seasonTaxAssessments[year]!.financials,
          team: off.seasonTaxAssessments[year]!.teams[t.id] ?? null } : null, apron: aprons.find(a => a.teamId === t.id) ?? null },
      roster: slots.filter(s => s.teamId === t.id).map(s => ({ playerId: s.playerId, number: recordedJerseyNumber(save, t.id, s.playerId), observedOn: date, since: s.since })),
      coaches: coaches.filter(c => c.teamId === t.id), production,
      baseline: f && baseline ? { version: baseline.version, allTimeTotals: f.allTimeTotals, bestRecord: f.bestRecord, worstRecord: f.worstRecord } : null };
    const evidence = Object.values(history.seasons).filter(s => s.teamId === t.id && s.season <= year).flatMap(s => s.production);
    for (const kind of ['SINGLE_SEASON', 'CAREER'] as const) for (const stat of STATS) {
      const candidates = new Map<string, Holder>();
      for (const row of kind === 'SINGLE_SEASON' ? production : evidence) {
        const holder = candidates.get(row.playerId) ?? { playerId: row.playerId, value: 0, seasons: [] };
        holder.value += row.totals[stat]; holder.seasons.push(row.season); candidates.set(row.playerId, holder);
      }
      if (!candidates.size) continue;
      const recordKey = `${t.id}:${kind}:${stat}`, previous = history.records[recordKey]?.holders ?? [];
      const max = Math.max(...[...candidates.values()].map(h => h.value));
      const oldMax = previous[0]?.value;
      if (oldMax !== undefined && max < oldMax) continue;
      const leaders = [...candidates.values()].filter(h => h.value === max).sort((a, b) => a.playerId.localeCompare(b.playerId));
      const holders = oldMax === max ? [...previous, ...leaders.filter(h => !previous.some(p => p.playerId === h.playerId && p.seasons.join() === h.seasons.join()))] : leaders;
      if (JSON.stringify(holders) === JSON.stringify(previous)) continue;
      history.records[recordKey] = { scope: 'SIMULATED_ONLY', holders };
      const milestoneKey = `${key}:${kind}:${stat}`;
      history.milestones[milestoneKey] = { key: milestoneKey, season: year, teamId: t.id, stat, kind,
        result: oldMax === undefined ? 'ESTABLISHED' : max === oldMax ? 'TIED' : 'BROKEN', previous, holders,
        evidence: evidence.filter(r => holders.some(h => h.playerId === r.playerId)) };
    }
  }
  updateSettingsNamespace(save, 'franchiseHistory', () => history as unknown as Record<string, unknown>);
}
