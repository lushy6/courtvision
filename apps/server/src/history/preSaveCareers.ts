import assert from 'node:assert/strict';
import asset from './pre-save-careers.json' with { type: 'json' };
import leadersAsset from './franchise-career-leaders.json' with { type: 'json' };
import type { FranchiseSeason } from './franchiseHistory.js';

export interface CareerSeason {
  season: number; games: number; points: number; rebounds: number; assists: number;
  allStar: boolean; allNba: 1 | 2 | 3 | null; mvp: boolean; finalsMvp: boolean;
  championship: boolean; number: string | null;
}
export interface PreSaveCareer {
  name: string; bbrefId: string; source: string; sha256: string; retrievedOn: string;
  franchises: Record<string, { firstSeason: number; lastSeason: number; seasons: CareerSeason[];
    games: number; points: number; rebounds: number; assists: number; lastNumber: string | null;
    allStar: number; allNba: Record<1 | 2 | 3, number>; mvp: number; finalsMvp: number; championships: number }>;
}
export interface CareerLedger {
  schemaVersion: 1; throughSeason: number; players: Record<string, PreSaveCareer>;
  missing: { playerId: string; name: string; reason: string }[];
  /** Requires sourced certification of every player from franchise inception, including relocations. */
  franchiseCoverage?: Record<string, { firstSeason: number; throughSeason: number; allPlayers: true; source: string; sha256: string }>;
  calibration?: { threshold: number; tiebreakScore: number; tiebreakRequiresChampionship: boolean;
    honorees: { name: string; teamId: string; seasons: number; score: number; passes: boolean }[];
    examples: { name: string; teamId: string; seasons: number; score: number; passes: boolean }[] };
}
export function parseCareerLedger(input: unknown): CareerLedger {
  const ledger = input as CareerLedger;
  assert(ledger?.schemaVersion === 1 && ledger.throughSeason === 2025 && ledger.players && Array.isArray(ledger.missing), 'Unsupported career ledger');
  for (const [id, player] of Object.entries(ledger.players)) {
    assert(player.bbrefId === id && typeof player.name === 'string' && /^https:\/\/www.basketball-reference.com\/players\//.test(player.source) && /^[a-f0-9]{64}$/.test(player.sha256), `Invalid career identity ${id}`);
    assert(/^\d{4}-\d{2}-\d{2}$/.test(player.retrievedOn), 'Career source retrieval date required');
    for (const career of Object.values(player.franchises)) {
      assert(career.seasons.length > 0 && new Set(career.seasons.map(s => s.season)).size === career.seasons.length, 'Duplicate/empty franchise seasons');
      assert(career.firstSeason === career.seasons[0]!.season && career.lastSeason === career.seasons.at(-1)!.season, 'Career endpoints disagree');
      for (const s of career.seasons) {
        assert(Number.isInteger(s.season) && s.season <= ledger.throughSeason && s.season >= 1946, 'Invalid pre-save season');
        for (const key of ['games', 'points', 'rebounds', 'assists'] as const) assert(Number.isInteger(s[key]) && s[key] >= 0, `Invalid career ${key}`);
        assert(s.games > 0 && [null, 1, 2, 3].includes(s.allNba), 'Invalid participation/All-League team');
        for (const key of ['allStar', 'mvp', 'finalsMvp', 'championship'] as const) assert(typeof s[key] === 'boolean', 'Missing career award evidence');
        assert(s.number === null || /^(?:0|00|[1-9]\d?)$/.test(s.number), 'Invalid career jersey');
      }
      for (const key of ['games', 'points', 'rebounds', 'assists'] as const) assert(career[key] === career.seasons.reduce((sum, s) => sum + s[key], 0), 'Career totals disagree');
      for (const key of ['allStar', 'mvp', 'finalsMvp'] as const) assert(career[key] === career.seasons.filter(s => s[key]).length, 'Career award counts disagree');
      assert(career.championships === career.seasons.filter(s => s.championship).length, 'Career title counts disagree');
      assert(career.allNba && ([1, 2, 3] as const).every(n => career.allNba[n] === career.seasons.filter(s => s.allNba === n).length), 'Career All-League counts disagree');
    }
  }
  assert(ledger.missing.every(m => typeof m.playerId === 'string' && typeof m.reason === 'string' && m.reason.length > 0), 'Missing career reasons required');
  for (const c of Object.values(ledger.franchiseCoverage ?? {})) {
    assert(c.allPlayers === true && Number.isInteger(c.firstSeason) && c.firstSeason >= 1946 && c.firstSeason <= ledger.throughSeason
      && c.throughSeason === ledger.throughSeason && /^https:\/\//.test(c.source) && /^[a-f0-9]{64}$/.test(c.sha256), 'Invalid full franchise history certification');
  }
  return ledger;
}
export const preSaveCareers = parseCareerLedger(asset);

/** In-save observations replace a whole overlapping franchise season, including its awards. */
export function mergeFranchiseCareer(playerId: string, teamId: string, history: FranchiseSeason[], ledger: CareerLedger = preSaveCareers): CareerSeason[] {
  const seasons = new Map((ledger.players[playerId]?.franchises[teamId]?.seasons ?? []).map(s => [s.season, s]));
  for (const s of history.filter(s => s.teamId === teamId).sort((a, b) => a.season - b.season)) {
    const production = s.production.filter(p => p.playerId === playerId && p.games > 0);
    // Even an observed season with no production supersedes a pre-save row.
    seasons.delete(s.season);
    if (!production.length) continue;
    const awards = new Set(s.awards.filter(a => a.playerId === playerId && a.franchiseEvidence === 'SEASON_STATS').map(a => a.type));
    const number = s.roster.filter(r => r.playerId === playerId && r.number !== null).sort((a, b) => a.observedOn.localeCompare(b.observedOn)).at(-1)?.number ?? null;
    seasons.set(s.season, { season: s.season, games: production.reduce((n, p) => n + p.games, 0),
      points: production.reduce((n, p) => n + p.totals.points, 0), rebounds: production.reduce((n, p) => n + p.totals.rebounds, 0), assists: production.reduce((n, p) => n + p.totals.assists, 0),
      allStar: awards.has('ALL_STAR'), allNba: awards.has('ALL_NBA_1') ? 1 : awards.has('ALL_NBA_2') ? 2 : awards.has('ALL_NBA_3') ? 3 : null,
      mvp: awards.has('MVP'), finalsMvp: awards.has('FINALS_MVP'), championship: s.championshipContributors.includes(playerId), number });
  }
  return [...seasons.values()].sort((a, b) => a.season - b.season);
}

export const FRANCHISE_CAREER_STATS = ['points', 'rebounds', 'assists'] as const;
export interface FranchiseCareerLeaders {
  teamId: string; verified: boolean; reason: string | null;
  leaders: Record<typeof FRANCHISE_CAREER_STATS[number], { playerId: string; total: number; rank: number }[]>;
}

/** Sourced Basketball-Reference franchise career leaders (top `depth` per category) through `throughSeason`. */
export interface FranchiseLeaderTable {
  schemaVersion: 1; throughSeason: number; depth: number;
  franchises: Record<string, { sourceUrl: string; retrievedOn: string; sha256: string } & Record<typeof FRANCHISE_CAREER_STATS[number], { bbrefId: string; name: string; total: number }[]>>;
}
export function parseFranchiseLeaderTable(input: unknown): FranchiseLeaderTable {
  const t = input as FranchiseLeaderTable;
  assert(t?.schemaVersion === 1 && t.throughSeason === 2025 && t.depth >= 3 && t.franchises, 'Unsupported franchise leader table');
  for (const [team, f] of Object.entries(t.franchises)) {
    assert(/^https:\/\/www.basketball-reference.com\/teams\//.test(f.sourceUrl) && /^\d{4}-\d{2}-\d{2}$/.test(f.retrievedOn) && /^[a-f0-9]{64}$/.test(f.sha256), `Invalid leader source ${team}`);
    for (const stat of FRANCHISE_CAREER_STATS) {
      assert(f[stat].length === t.depth && f[stat].every((r, i) => r.bbrefId && Number.isInteger(r.total) && r.total > 0 && (i === 0 || r.total <= f[stat][i - 1]!.total)), `Invalid leader rows ${team} ${stat}`);
    }
  }
  return t;
}
export const franchiseLeaderTable = parseFranchiseLeaderTable(leadersAsset);

/**
 * Pre-save totals come from the sourced leader table (matched by BRef id) plus in-save totals after `throughSeason`.
 * A franchise is verified when its leader table loaded; players outside the table keep a lower-bound total
 * (ledger seasons + in-save), which cannot reach the sourced top three unless their pre-save total was understated.
 */
export function franchiseCareerLeaders(teamId: string, history: FranchiseSeason[], ledger: CareerLedger = preSaveCareers, table: FranchiseLeaderTable = franchiseLeaderTable): FranchiseCareerLeaders {
  const observed = history.filter(s => s.teamId === teamId);
  const sourced = table.franchises[teamId];
  const ids = new Set([...Object.entries(ledger.players).filter(([, p]) => p.franchises[teamId]).map(([id]) => id),
    ...observed.flatMap(s => s.production.map(p => p.playerId)), ...(sourced ? FRANCHISE_CAREER_STATS.flatMap(st => sourced[st].map(r => r.bbrefId)) : [])]);
  const careers = [...ids].map(playerId => ({ playerId, seasons: mergeFranchiseCareer(playerId, teamId, observed, ledger) }));
  const certificate = ledger.franchiseCoverage?.[teamId];
  const verified = !!sourced || (certificate?.allPlayers === true && certificate.throughSeason === ledger.throughSeason);
  const first = Math.min(...careers.flatMap(c => c.seasons.map(s => s.season)));
  const reason = verified ? null : `Full franchise history unavailable: the sourced ledger contains selected player careers${Number.isFinite(first) ? ` beginning in ${first}` : ''}, without certification of every player from franchise inception through ${ledger.throughSeason} (including relocations). In-save stats cannot fill missing pre-save careers.`;
  const leaders = Object.fromEntries(FRANCHISE_CAREER_STATS.map(stat => {
    const base = new Map((sourced?.[stat] ?? []).map(r => [r.bbrefId, r.total]));
    const ranked = careers.map(c => ({ playerId: c.playerId, rank: 0, total: base.has(c.playerId)
      ? base.get(c.playerId)! + c.seasons.filter(s => s.season > table.throughSeason).reduce((n, s) => n + s[stat], 0)
      : c.seasons.reduce((n, s) => n + s[stat], 0) }))
      .filter(c => c.total > 0).sort((a, b) => b.total - a.total || a.playerId.localeCompare(b.playerId));
    ranked.forEach((c, i) => { c.rank = i > 0 && c.total === ranked[i - 1]!.total ? ranked[i - 1]!.rank : i + 1; });
    return [stat, ranked.filter(c => c.rank <= 3)];
  })) as FranchiseCareerLeaders['leaders'];
  return { teamId, verified, reason, leaders };
}

export function franchiseTopThree(playerId: string, records?: FranchiseCareerLeaders) {
  return { verified: records?.verified === true, reason: records?.reason ?? (records ? null : 'Franchise career comparison unavailable.'),
    stats: records?.verified ? FRANCHISE_CAREER_STATS.filter(stat => records.leaders[stat].some(p => p.playerId === playerId)) : [] };
}

/** GAME rubric; all-time bonuses require complete franchise history, independently of baseline v1. */
export const JERSEY_RETIREMENT_RUBRIC = Object.freeze({ minimumSeasons: 5, threshold: 20, tiebreakScore: 19, tiebreakRequiresChampionship: true, season: 1, seasonCap: 12,
  allStar: 2, allNba: Object.freeze({ 1: 4, 2: 3, 3: 2 }), mvp: 6, finalsMvp: 5, championship: 4, ledChampionship: 6, topThree: 3 });
export function scoreFranchiseCareer(seasons: CareerSeason[], topThree = franchiseTopThree('')): { points: number; qualifies: boolean } {
  const { points, qualifies } = franchiseCareerScoreBreakdown(seasons, new Set(), topThree);
  return { points, qualifies };
}

/** Capped season points belong to the earliest evidenced seasons; overlapping save rows win. */
export function franchiseCareerScoreBreakdown(seasons: CareerSeason[], inSaveSeasons = new Set<number>(), topThree = franchiseTopThree('')) {
  const r = JERSEY_RETIREMENT_RUBRIC;
  const breakdown = { seasons: 0, allStar: 0, allNba: 0, mvp: 0, finalsMvp: 0, titles: 0, franchiseTop3: 0 };
  const sourcePoints = { preSave: 0, inSave: 0 };
  for (const [i, s] of [...seasons].sort((a, b) => a.season - b.season).entries()) {
    const row = { seasons: Math.max(0, Math.min(r.season, r.seasonCap - i * r.season)), allStar: s.allStar ? r.allStar : 0,
      allNba: s.allNba ? r.allNba[s.allNba] : 0, mvp: s.mvp ? r.mvp : 0, finalsMvp: s.finalsMvp ? r.finalsMvp : 0,
      titles: s.championship ? s.finalsMvp || s.allNba ? r.ledChampionship : r.championship : 0, franchiseTop3: 0 };
    for (const k of Object.keys(breakdown) as (keyof typeof breakdown)[]) breakdown[k] += row[k];
    sourcePoints[inSaveSeasons.has(s.season) ? 'inSave' : 'preSave'] += Object.values(row).reduce((n, v) => n + v, 0);
  }
  breakdown.franchiseTop3 = topThree.verified ? topThree.stats.length * r.topThree : 0;
  // Career ranking combines both sources; attribute the bonus in proportion to evidenced production.
  const totals = { preSave: 0, inSave: 0 };
  for (const s of seasons) for (const stat of topThree.stats) totals[inSaveSeasons.has(s.season) ? 'inSave' : 'preSave'] += s[stat];
  const total = totals.preSave + totals.inSave;
  const saveBonus = total ? breakdown.franchiseTop3 * totals.inSave / total : 0;
  sourcePoints.inSave += saveBonus;
  sourcePoints.preSave += breakdown.franchiseTop3 - saveBonus;
  const points = Object.values(breakdown).reduce((n, v) => n + v, 0);
  const tiebreak = points === r.tiebreakScore && (!r.tiebreakRequiresChampionship || seasons.some(s => s.championship));
  return { points, qualifies: seasons.length >= r.minimumSeasons && (points >= r.threshold || tiebreak), breakdown, sourcePoints,
    sourceShare: { preSave: points ? sourcePoints.preSave / points : 0, inSave: points ? sourcePoints.inSave / points : 0 }, franchiseTop3: topThree };
}
