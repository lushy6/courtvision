import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AttributeKey } from '@nba/schema';
import type { ImportedPlayer } from '../../build/league.js';
import { ATTRIBUTE_KEYS } from '@nba/schema';
import { TEAMS } from '../../teams.js';
import {
  fitNba2kMapping,
  mapNba2kPlayer,
  moments,
  type Nba2kPlayer,
} from './nba2k.js';
import type { PlayerRatings } from '../derive.js';

const ENDPOINT = 'https://api.nba2kapi.com/api/public/players';
export const NBA2K27_ADAPTER_VERSION = 'nba2k27-v1';
export const NBA2K27_GAME_PROFILE_ID = 'nba2k27-v1';

export interface Nba2kSnapshot {
  source: {
    endpoint: string;
    teamType: string;
    retrievedAt: string;
    reportedTotal: number;
    overallOverlay?: { url: string; publishedDate: string; appliedAt: string; count: number };
  };
  players: Nba2kPlayer[];
}

export interface Nba2kAliasEntry {
  sourceName: string;
  leaguePlayerId: string;
  reason: string;
}

export interface Nba2kFile {
  dump: Nba2kSnapshot;
  sha256: string;
  path: string;
}

export interface Nba2kAliasFile {
  entries: Nba2kAliasEntry[];
  sha256: string;
  path: string;
}

export interface Nba2kMatch {
  byLeaguePlayerId: ReadonlyMap<string, { source: Nba2kPlayer; match: 'EXACT' | 'REVIEWED_ALIAS' }>;
  unmatchedSource: readonly Nba2kPlayer[];
  ambiguousSource: readonly Nba2kPlayer[];
  report: {
    sourceRostered: number;
    matched: number;
    exact: number;
    reviewedAlias: number;
    unmatchedSource: number;
    ambiguousSource: number;
    unmatchedLeaguePlayerIds: string[];
    teamMismatchCount: number;
    unknownSourceTeamCount: number;
  };
}

export interface Nba2kValidation {
  provider: 'NBA_2K27';
  adapterVersion: string;
  gameProfileId: typeof NBA2K27_GAME_PROFILE_ID;
  sourceSha256: string;
  sourceRetrievedAt: string;
  sourceReportedTotal: number;
  overallOverlay?: Nba2kSnapshot['source']['overallOverlay'];
  aliasesSha256?: string;
  sourceRostered: number;
  matched: number;
  exact: number;
  reviewedAlias: number;
  unmatchedSource: number;
  ambiguousSource: number;
  unmatchedLeaguePlayerIds: string[];
  teamMismatchCount: number;
  unknownSourceTeamCount: number;
  sourceOverallMissing: number;
  mappedAttributes: AttributeKey[];
  fallbackAttributes: { attr: AttributeKey; reason: string }[];
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function expectedHash(value: string): string {
  if (!/^[a-f\d]{64}$/i.test(value)) throw new Error('Expected a 64-character SHA256 checksum');
  return value.toLowerCase();
}

/** Read only a local, explicitly checksummed snapshot. This module never fetches the provider. */
export function readNba2kFile(path: string, expectedSha256: string): Nba2kFile {
  const bytes = readFileSync(path);
  const actual = sha256(bytes);
  const expected = expectedHash(expectedSha256);
  if (actual !== expected) throw new Error(`League 2K27 source checksum mismatch: expected ${expected}, got ${actual}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8')) as unknown;
  } catch (error) {
    throw new Error(`League 2K27 source is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!record(parsed) || !record(parsed.source) || !Array.isArray(parsed.players)) {
    throw new Error('League 2K27 source must contain source metadata and a players array');
  }
  const source = parsed.source;
  if (source.endpoint !== ENDPOINT || source.teamType !== 'curr') {
    throw new Error(`League 2K27 source must be a current-roster dump from ${ENDPOINT}`);
  }
  if (typeof source.retrievedAt !== 'string' || !Number.isFinite(Date.parse(source.retrievedAt))) {
    throw new Error('League 2K27 source has no valid retrievedAt timestamp');
  }
  if (typeof source.reportedTotal !== 'number' || !Number.isInteger(source.reportedTotal) || source.reportedTotal < 0) {
    throw new Error('League 2K27 source has an invalid reportedTotal');
  }
  const ids = new Set<string>();
  const players: Nba2kPlayer[] = parsed.players.map((raw, index) => {
    if (!record(raw) || typeof raw.id !== 'string' || raw.id.trim() === '' || typeof raw.name !== 'string' || raw.name.trim() === '') {
      throw new Error(`League 2K27 source player ${index} has no id or name`);
    }
    if (ids.has(raw.id)) throw new Error(`League 2K27 source repeats player id ${raw.id}`);
    ids.add(raw.id);
    if (raw.team !== null && typeof raw.team !== 'string') throw new Error(`League 2K27 source player ${raw.name} has an invalid team`);
    if (!Array.isArray(raw.positions) || raw.positions.some((p) => typeof p !== 'string')) {
      throw new Error(`League 2K27 source player ${raw.name} has invalid positions`);
    }
    if (raw.overall !== null && (typeof raw.overall !== 'number' || !Number.isInteger(raw.overall) || raw.overall < 0 || raw.overall > 99)) {
      throw new Error(`League 2K27 source player ${raw.name} has an invalid overall`);
    }
    if (!record(raw.attributes) || Object.entries(raw.attributes).some(([k, v]) => !k || typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100)) {
      throw new Error(`League 2K27 source player ${raw.name} has invalid attributes`);
    }
    if (!Array.isArray(raw.badges) || raw.badges.some((b) => !record(b) || typeof b.name !== 'string' || typeof b.tier !== 'string')) {
      throw new Error(`League 2K27 source player ${raw.name} has invalid badges`);
    }
    return {
      id: raw.id,
      name: raw.name,
      team: raw.team as string | null,
      positions: raw.positions as string[],
      overall: raw.overall as number | null,
      attributes: raw.attributes as Record<string, number>,
      badges: raw.badges as { name: string; tier: string }[],
    };
  });
  const overlay = record(source.overallOverlay) && typeof source.overallOverlay.url === 'string'
    ? source.overallOverlay as NonNullable<Nba2kSnapshot['source']['overallOverlay']>
    : undefined;
  return {
    dump: {
      source: {
        endpoint: source.endpoint,
        teamType: source.teamType,
        retrievedAt: source.retrievedAt,
        reportedTotal: source.reportedTotal,
        ...(overlay ? { overallOverlay: overlay } : {}),
      },
      players,
    },
    sha256: actual,
    path,
  };
}

export function readNba2kAliases(path: string, expectedSha256: string): Nba2kAliasFile {
  const bytes = readFileSync(path);
  const actual = sha256(bytes);
  const expected = expectedHash(expectedSha256);
  if (actual !== expected) throw new Error(`League 2K27 alias checksum mismatch: expected ${expected}, got ${actual}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8')) as unknown;
  } catch (error) {
    throw new Error(`League 2K27 alias file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!record(parsed) || !Array.isArray(parsed.entries)) throw new Error('League 2K27 alias file must contain an entries array');
  const seen = new Set<string>();
  const entries = parsed.entries.map((raw, index): Nba2kAliasEntry => {
    if (!record(raw) || typeof raw.sourceName !== 'string' || !raw.sourceName.trim() ||
        typeof raw.leaguePlayerId !== 'string' || !raw.leaguePlayerId.trim() ||
        typeof raw.reason !== 'string' || !raw.reason.trim()) {
      throw new Error(`League 2K27 alias entry ${index} needs sourceName, leaguePlayerId and reason`);
    }
    const key = normalizeNba2kName(raw.sourceName);
    if (seen.has(key)) throw new Error(`League 2K27 alias file repeats source name ${raw.sourceName}`);
    seen.add(key);
    return { sourceName: raw.sourceName, leaguePlayerId: raw.leaguePlayerId, reason: raw.reason };
  });
  return { entries, sha256: actual, path };
}

/** Normalize punctuation as separators so "Jones-García" and "Jones García" agree. */
export function normalizeNba2kName(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/-/g, ' ')
    .replace(/[^a-z\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s+(jr|sr|ii|iii|iv|v)$/i, '')
    .trim();
}

function teamMap(): Map<string, string> {
  const out = new Map<string, string>();
  for (const t of TEAMS) {
    for (const name of [`${t.city} ${t.name}`, ...(t.id === 'LAC' ? ['Adan Belcroft'] : [])]) {
      out.set(normalizeNba2kName(name), t.id);
    }
  }
  return out;
}

export function matchNba2kPlayers(args: {
  source: readonly Nba2kPlayer[];
  league: readonly Pick<ImportedPlayer, 'id' | 'name' | 'teamId'>[];
  aliases?: readonly Nba2kAliasEntry[];
  /** Unsigned-player import only: also match source rows labelled "Free Agency". Off by default so a normal import never does. */
  includeFreeAgency?: boolean;
}): Nba2kMatch {
  const { source, league, aliases = [], includeFreeAgency = false } = args;
  const leagueById = new Map(league.map((p) => [p.id, p]));
  const byName = new Map<string, typeof league>();
  for (const p of league) {
    const key = normalizeNba2kName(p.name);
    byName.set(key, [...(byName.get(key) ?? []), p]);
  }
  const aliasByName = new Map<string, Nba2kAliasEntry>();
  for (const alias of aliases) {
    const key = normalizeNba2kName(alias.sourceName);
    if (aliasByName.has(key)) throw new Error(`Duplicate League 2K27 alias for ${alias.sourceName}`);
    if (!leagueById.has(alias.leaguePlayerId)) throw new Error(`League 2K27 alias ${alias.sourceName} targets unknown player ${alias.leaguePlayerId}`);
    aliasByName.set(key, alias);
  }

  const tmap = teamMap();
  const byLeaguePlayerId = new Map<string, { source: Nba2kPlayer; match: 'EXACT' | 'REVIEWED_ALIAS' }>();
  const unmatchedSource: Nba2kPlayer[] = [];
  const ambiguousSource: Nba2kPlayer[] = [];
  const usedAliases = new Set<string>();
  let exact = 0;
  let reviewedAlias = 0;
  let teamMismatchCount = 0;
  let unknownSourceTeamCount = 0;
  const rostered = source.filter((p) => p.team !== null && (includeFreeAgency || p.team !== 'Free Agency'));

  for (const p of rostered) {
    const key = normalizeNba2kName(p.name);
    let hits = byName.get(key) ?? [];
    let match: 'EXACT' | 'REVIEWED_ALIAS' = 'EXACT';
    const sourceTeamId = p.team === null ? undefined : tmap.get(normalizeNba2kName(p.team));
    if (sourceTeamId === undefined) unknownSourceTeamCount++;
    if (hits.length > 1 && sourceTeamId !== undefined) hits = hits.filter((h) => h.teamId === sourceTeamId);
    if (hits.length === 0) {
      const alias = aliasByName.get(key);
      if (alias) {
        const target = leagueById.get(alias.leaguePlayerId)!;
        if (sourceTeamId !== undefined && target.teamId !== sourceTeamId) {
          throw new Error(`League 2K27 alias ${p.name} -> ${target.name} conflicts with source team ${p.team}`);
        }
        hits = [target];
        match = 'REVIEWED_ALIAS';
        usedAliases.add(key);
      }
    } else if (aliasByName.has(key)) {
      throw new Error(`League 2K27 alias for ${p.name} is unnecessary; exact matching succeeded`);
    }
    if (hits.length === 0) { unmatchedSource.push(p); continue; }
    if (hits.length !== 1) { ambiguousSource.push(p); continue; }
    const target = hits[0]!;
    if (byLeaguePlayerId.has(target.id)) {
      throw new Error(`Multiple League 2K27 rows claim league player ${target.id} (${target.name})`);
    }
    byLeaguePlayerId.set(target.id, { source: p, match });
    if (match === 'EXACT') exact++; else reviewedAlias++;
    if (sourceTeamId !== undefined && target.teamId !== null && target.teamId !== sourceTeamId) teamMismatchCount++;
  }
  const unusedAliases = aliases.filter((a) => !usedAliases.has(normalizeNba2kName(a.sourceName)));
  if (unusedAliases.length > 0) throw new Error(`Unused League 2K27 aliases: ${unusedAliases.map((a) => a.sourceName).join(', ')}`);
  const unmatchedLeaguePlayerIds = league.filter((p) => p.teamId !== null && !byLeaguePlayerId.has(p.id)).map((p) => p.id).sort();
  return {
    byLeaguePlayerId,
    unmatchedSource,
    ambiguousSource,
    report: {
      sourceRostered: rostered.length,
      matched: byLeaguePlayerId.size,
      exact,
      reviewedAlias,
      unmatchedSource: unmatchedSource.length,
      ambiguousSource: ambiguousSource.length,
      unmatchedLeaguePlayerIds,
      teamMismatchCount,
      unknownSourceTeamCount,
    },
  };
}

export function applyNba2kRatings(args: {
  source: Nba2kFile;
  aliases?: Nba2kAliasFile;
  league: ImportedPlayer[];
  baseRatings: readonly PlayerRatings[];
  includeFreeAgency?: boolean;
}): Nba2kValidation {
  const { source, aliases, league, baseRatings, includeFreeAgency } = args;
  const match = matchNba2kPlayers({ source: source.dump.players, league, ...(aliases ? { aliases: aliases.entries } : {}), ...(includeFreeAgency ? { includeFreeAgency } : {}) });
  const baseById = new Map(baseRatings.map((r) => [r.id, r]));
  const targetMoments: Partial<Record<AttributeKey, { mean: number; sd: number }>> = {};
  for (const attr of ATTRIBUTE_KEYS) {
    const values = baseRatings.map((r) => r.attributes[attr]?.current).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    if (values.length > 0) targetMoments[attr] = moments(values);
  }
  const rosteredSource = source.dump.players.filter((p) => p.team !== null && p.team !== 'Free Agency');
  const mapping = fitNba2kMapping(rosteredSource, targetMoments);
  for (const p of league) {
    const hit = match.byLeaguePlayerId.get(p.id);
    if (!hit) {
      p.ratingsProvider = 'BBREF_DERIVED';
      continue;
    }
    const base = baseById.get(p.id);
    if (!base) throw new Error(`Missing BBRef fallback ratings for ${p.id}`);
    const mapped = mapNba2kPlayer(hit.source, mapping);
    for (const attr of mapping.mapped) {
      const next = mapped.attributes[attr];
      if (next === undefined) continue;
      const old = base.attributes[attr]!;
      const headroom = Math.max(0, old.potential - old.current);
      const potential = Math.min(99, Math.max(next, next + headroom));
      p.attributes![attr] = { current: next, potential, quality: 'DERIVED' };
    }
    p.ratingsProvider = 'NBA_2K27';
    p.nba2k27Match = hit.match;
    if (mapped.overall !== null) p.sourceOverall = mapped.overall;
  }
  const sourceOverallMissing = [...match.byLeaguePlayerId.values()].filter((hit) => hit.source.overall === null).length;
  return {
    provider: 'NBA_2K27',
    adapterVersion: NBA2K27_ADAPTER_VERSION,
    gameProfileId: NBA2K27_GAME_PROFILE_ID,
    sourceSha256: source.sha256,
    sourceRetrievedAt: source.dump.source.retrievedAt,
    sourceReportedTotal: source.dump.source.reportedTotal,
    ...(source.dump.source.overallOverlay ? { overallOverlay: source.dump.source.overallOverlay } : {}),
    ...(aliases ? { aliasesSha256: aliases.sha256 } : {}),
    ...match.report,
    sourceOverallMissing,
    mappedAttributes: [...mapping.mapped],
    fallbackAttributes: mapping.skipped,
  };
}
