import { readNamespace } from '../save/namespaceStore.js';
import { and, eq } from 'drizzle-orm';
import { person, player, playerSeasonStats, saveMeta, team, type SaveHandle } from '@nba/schema';
import { readEffectivePlayerAccolades } from '../contracts/extensionEvidence.js';
import { HISTORY_AWARDS, storedHistoryAwards } from './archive.js';
import { storedAwardOrigin } from './conferenceFinalsHistory.js';
import { preFranchisePlayerStatistics } from './nbaSeasonStatistics.js';
import { nbaAwardArchive } from './nbaAwardArchive.js';

export interface PlayerAccoladesDto {
  playerId: string;
  pedigree?: { draftYear: number | null; round: number | null; pick: number | null; draftTeam: string | null; label: string };
  trophies: { label: string; count: number | null }[];
  seasons: { season: number; games: number | null; ppg: number | null; rpg: number | null; apg: number | null;
    statsSource?: 'IMPORTED' | 'SIMULATED';
    awards: { type: string; label: string; provenance: 'IMPORTED' | 'SIMULATED' | 'STORED' }[] }[];
  coverage: string;
}

export function playerAccoladesView(save: SaveHandle, playerId: string): PlayerAccoladesDto | null {
  const p = save.db.select().from(player).where(eq(player.personId, playerId)).get();
  if (!p) return null;
  const draftedBy = p.draftTeamId ? save.db.select().from(team).where(eq(team.id, p.draftTeamId)).get() : null;
  const draftTeam = draftedBy ? `${draftedBy.city} ${draftedBy.name}` : p.draftTeamId;
  const meta = save.db.select().from(saveMeta).get()!;
  const evidence = meta.settings.draftEvidence as { version?: number; undrafted?: unknown } | undefined;
  const undrafted = evidence?.version === 1 && Array.isArray(evidence.undrafted) && evidence.undrafted.includes(playerId);
  const pedigree = { draftYear: p.draftYear, round: p.draftRound, pick: p.draftPick, draftTeam,
    label: undrafted ? 'Undrafted' : p.draftYear === null && p.draftRound === null && p.draftPick === null && draftTeam === null ? 'Draft history unavailable'
      : `${p.draftYear ?? 'Year unavailable'} · Round ${p.draftRound ?? 'unavailable'} · Pick ${p.draftPick ?? 'unavailable'} · ${draftTeam ?? 'Draft team unavailable'}` };
  const date = meta.currentDate;
  const stored = storedHistoryAwards(save).filter(a => a.personId === playerId);
  const people = save.db.select({ playerId:person.id, first:person.firstName, last:person.lastName, birthDate: person.birthDate }).from(person).all()
    .map(p => ({ playerId:p.playerId, name:`${p.first} ${p.last}`.trim(), birthDate: p.birthDate }));
  const published = nbaAwardArchive(save, date, people);
  const publishedAwards = new Set(published.map(a => `${a.season}:${a.type}`));
  const priorAwards = published.filter(a => a.playerId === playerId
    && !stored.some(saved => saved.season === a.season && saved.type === a.type));
  const storedCount = (types: string[]) => { const rows = [...stored, ...priorAwards].filter(a => types.includes(a.type)); return rows.length ? new Set(rows.map(a => a.season)).size : null; };
  const awards = readEffectivePlayerAccolades(save, playerId, `${date}T23:59:59.999Z`)
    .filter(a => a.recognition === 'SIMULATED_FINAL' || a.recognition === 'OFFICIAL_FINAL' && !publishedAwards.has(`${a.season}:${a.type}`));
  const rows = save.db.select().from(playerSeasonStats).where(and(eq(playerSeasonStats.playerId, playerId), eq(playerSeasonStats.seasonType, 'REGULAR_SEASON'))).all();
  const name = people.find(p => p.playerId === playerId)?.name ?? '';
  const importedStats = new Map(preFranchisePlayerStatistics(save, readNamespace(save, 'publicStatsSource'), playerId, name, date).map(row => [row.season, row]));
  const years = [...new Set([...awards.map(a => a.season), ...stored.map(a => a.season), ...priorAwards.map(a => a.season), ...rows.map(r => r.season), ...importedStats.keys()])].sort((a, b) => b - a);
  const count = (types: string[]) => new Set([...awards, ...priorAwards].filter(a => types.includes(a.type)).map(a => a.season)).size;
  return { playerId, pedigree, trophies: [
    { label: 'League championships', count: null }, { label: 'MVP', count: count(['MVP']) }, { label: 'Defensive Player of the Year', count: count(['DPOY']) },
    { label: 'All-League', count: count(['ALL_NBA_1', 'ALL_NBA_2', 'ALL_NBA_3']) }, { label: 'All-Star', count: storedCount(['ALL_STAR']) }, { label: 'All-Defensive', count: storedCount(['ALL_DEF_1', 'ALL_DEF_2']) },
    { label: 'Finals MVP', count: storedCount(['FINALS_MVP']) }, { label: 'All-Rookie', count: storedCount(['ALL_ROOKIE_1', 'ALL_ROOKIE_2']) },
    { label: 'Rookie of the Year', count: storedCount(['ROY']) }, { label: 'Sixth Man of the Year', count: storedCount(['SMOY']) },
    { label: 'Most Improved Player', count: storedCount(['MIP']) }, { label: 'Clutch Player of the Year', count: storedCount(['CLUTCH']) },
    { label: 'Eastern Conference Finals MVP', count: storedCount(['ECF_MVP']) }, { label: 'Western Conference Finals MVP', count: storedCount(['WCF_MVP']) },
    { label: 'League Cup champion', count: storedCount(['CUP']) }, { label: 'League Cup MVP', count: storedCount(['CUP_MVP']) },
  ], seasons: years.map(season => {
    const stats = rows.filter(r => r.season === season);
    const imported = stats.length ? undefined : importedStats.get(season);
    const games = stats.length ? stats.reduce((n, r) => n + r.gp, 0) : imported?.games ?? null;
    const average = (get: (r: typeof rows[number]) => number) => games ? stats.reduce((n, r) => n + get(r), 0) / games : null;
    const tags: PlayerAccoladesDto['seasons'][number]['awards'] = awards.filter(a => a.season === season).map(a => ({ type: a.type, label: HISTORY_AWARDS.find(([type]) => type === a.type)?.[1] ?? a.type,
      provenance: a.recognition === 'OFFICIAL_FINAL' ? 'IMPORTED' as const : 'SIMULATED' as const }));
    tags.push(...stored.filter(a => a.season === season).map(a => ({ type: a.type, label: HISTORY_AWARDS.find(([type]) => type === a.type)?.[1] ?? a.type, provenance: storedAwardOrigin(save, a).provenance })));
    tags.push(...priorAwards.filter(a => a.season === season).map(a => ({ type: a.type, label: HISTORY_AWARDS.find(([type]) => type === a.type)?.[1] ?? a.type, provenance: a.provenance })));
    return { season, games, ppg: imported ? imported.ppg : average(r => r.pts), rpg: imported ? imported.rpg : average(r => r.orb + r.drb), apg: imported ? imported.apg : average(r => r.ast),
      ...(imported ? { statsSource: 'IMPORTED' as const } : stats.length ? { statsSource: 'SIMULATED' as const } : {}),
      awards: [...new Map(tags.map(a => [`${a.type}:${a.provenance}`, a])).values()] };
  }), coverage: 'Counts reflect the available award history. Championships lack player-level evidence. Missing draft fields do not establish undrafted status. The season table labels imported League totals and simulated regular-season totals.' };
}
