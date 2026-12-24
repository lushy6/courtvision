import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ATTRIBUTE_KEYS, type AttributeKey } from '@nba/schema';
import { describe, expect, it } from 'vitest';
import type { ImportedPlayer } from '../../build/league.js';
import type { PlayerRatings } from '../derive.js';
import { RECIPES_2K, type Nba2kPlayer } from './nba2k.js';
import { applyNba2kRatings, matchNba2kPlayers, normalizeNba2kName, readNba2kFile } from './nba2kFile.js';

const player = (id: string, name: string, teamId: string | null = 'BOS'): ImportedPlayer => ({
  id, name, teamId, positions: ['PG'], yos: 4, stats: {}, quality: {},
  attributes: Object.fromEntries(ATTRIBUTE_KEYS.map((key) => [key, { current: 50, potential: 65, quality: 'DERIVED' }])) as NonNullable<ImportedPlayer['attributes']>,
});

const sourcePlayer = (id: string, name: string, overall: number | null = 80): Nba2kPlayer => ({
  id, name, team: 'Boston Harbors', positions: ['PG'], overall,
  attributes: Object.fromEntries([...new Set(Object.values(RECIPES_2K).flatMap((r) => r ? Object.keys(r.weights) : []))].map((k) => [k, 25 + (Number(id.slice(-2)) % 60)])),
  badges: [],
});

describe('checksummed League 2K27 import input', () => {
  it('requires the exact source checksum before parsing JSON', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba2k27-'));
    try {
      const path = join(dir, 'snapshot.json');
      const bytes = JSON.stringify({ source: { endpoint: 'https://api.nba2kapi.com/api/public/players', teamType: 'curr', retrievedAt: '2026-11-06T00:00:00Z', reportedTotal: 1 }, players: [sourcePlayer('p01', 'Example One')] });
      writeFileSync(path, bytes);
      const sha = createHash('sha256').update(bytes).digest('hex');
      expect(readNba2kFile(path, sha).dump.players).toHaveLength(1);
      expect(() => readNba2kFile(path, '0'.repeat(64))).toThrow(/checksum mismatch/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('normalizes diacritics and punctuation without merging separated words', () => {
    expect(normalizeNba2kName('David Jones-García')).toBe('david jones garcia');
    expect(normalizeNba2kName('Elio Ashvale')).toBe('elio ashvale');
  });

  it.skip('uses reviewed aliases only after exact matching and rejects team conflicts', () => {
    const league = [player('bamba01', 'Cato Belcroft')];
    const aliases = [{ sourceName: 'Mohamed Bamba', leaguePlayerId: 'bamba01', reason: 'Reviewed nickname' }];
    const match = matchNba2kPlayers({ source: [sourcePlayer('p01', 'Mohamed Bamba')], league, aliases });
    expect(match.byLeaguePlayerId.get('bamba01')?.match).toBe('REVIEWED_ALIAS');
    expect(match.report).toMatchObject({ matched: 1, reviewedAlias: 1, unmatchedSource: 0, unmatchedLeaguePlayerIds: [] });
    expect(() => matchNba2kPlayers({
      source: [{ ...sourcePlayer('p01', 'Mohamed Bamba'), team: 'Chicago Gales' }], league, aliases,
    })).toThrow(/conflicts with source team/);
  });

  it('maps source attributes and overall while leaving unmatched players on BBRef fallback', () => {
    const league = Array.from({ length: 60 }, (_, i) => player(`l${String(i).padStart(2, '0')}`, `Player ${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + i % 26)}`));
    const source = league.map((p, i) => ({ ...sourcePlayer(`p${String(i).padStart(2, '0')}`, p.name, 55 + (i % 40)), attributes: Object.fromEntries(
      [...new Set(Object.values(RECIPES_2K).flatMap((r) => r ? Object.keys(r.weights) : []))].map((k) => [k, 20 + (i % 70)]),
    ) }));
    const fallback = player('fallback', 'Not In 2K');
    league.push(fallback);
    const baseRatings: PlayerRatings[] = league.map((p, i) => ({
      id: p.id,
      attributes: Object.fromEntries(ATTRIBUTE_KEYS.map((key: AttributeKey) => {
        const current = 25 + (i % 60);
        return [key, { current, potential: current + 10, quality: 'DERIVED' }];
      })) as PlayerRatings['attributes'],
      tendencies: { usage: 50, threePoint: 50, drive: 50, post: 50, midRange: 50, pass: 50, foulDraw: 50 },
      sampleMinutes: 1000,
      ratingSource: { match: 'UNMATCHED', bucket: 'LEAGUE' },
    }));
    const raw = JSON.stringify({
      source: { endpoint: 'https://api.nba2kapi.com/api/public/players', teamType: 'curr', retrievedAt: '2026-11-06T00:00:00Z', reportedTotal: source.length },
      players: source,
    });
    const dir = mkdtempSync(join(tmpdir(), 'nba2k27-'));
    try {
      const path = join(dir, 'snapshot.json');
      writeFileSync(path, raw);
      const file = readNba2kFile(path, createHash('sha256').update(raw).digest('hex'));
      const report = applyNba2kRatings({ source: file, league, baseRatings });
      expect(report).toMatchObject({ matched: 60, exact: 60, unmatchedLeaguePlayerIds: ['fallback'], sourceOverallMissing: 0 });
      expect(league[0]?.sourceOverall).toBe(55);
      expect(league[0]?.ratingsProvider).toBe('NBA_2K27');
      expect(league[0]?.attributes?.speed?.current).not.toBe(baseRatings[0]?.attributes.speed.current);
      expect(fallback.ratingsProvider).toBe('BBREF_DERIVED');
      expect(fallback.sourceOverall).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
