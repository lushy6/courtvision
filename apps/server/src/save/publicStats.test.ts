import { readNamespace } from './namespaceStore.js';
import type { LeagueFile } from '@nba/league-import';
import { openSaveDb, playerSeasonAdvanced, playerSeasonStats, saveMeta } from '@nba/schema';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createSaveFromLeague, seedSave } from './newSave.js';
import { capturePublicStats, importedPlayerSeasons, savedPublicStats, type PublicStatsSource } from './publicStats.js';
import { playerStatsView } from '../stats/playerStats.js';
import { playerAccoladesView } from '../history/playerAccolades.js';

export function publicStatsLeague(): LeagueFile {
  return {
    meta: { formatVersion: 2, season: 2026, asOf: '2026-11-01', sources: ['https://www.basketball-reference.com/leagues/NBA_2026_advanced.html'] },
    teams: ['A', 'B'].map(id => ({ id, bbref: id, bsl: id, city: id, name: id, conference: 'EAST', division: 'ATLANTIC' })),
    players: ['b', 'c', 'rookie'].map(id => ({ id, name: id, teamId: id === 'b' ? 'B' : 'A', positions: ['PG'], yos: 4, quality: {},
      stats: id === 'rookie' ? {} : {
        2025: { totals: { games: 73, games_started: 57, mp: 1745, pts: 736, fg: 316 }, advanced: { bpm: id === 'c' ? 6 : 0, ts_pct: 0.558, ws_per_48: 0.081 },
          perGame: { pts_per_g: 10.1 }, shooting: { fg_dunk: 68 }, pbp: { plus_minus_on: -7.2 } },
        2026: { totals: { games: 7, mp: 200 }, advanced: { bpm: 20 } },
      } })), contracts: [], deadMoney: [], injuries: [], validation: [],
  };
}

describe('new-save prior-season public statistics', () => {
  it('shows three completed years on player views and keeps the previous-season gameplay snapshot intact', () => {
    const league = publicStatsLeague();
    league.players[0]!.stats[2024] = { totals: { games: 20, pts: 300, fg: 50, fga: 100 } };
    league.players[0]!.stats[2023] = { totals: { games: 10, pts: 50 } };
    const save = createSaveFromLeague(':memory:', league, { name: 'history', saveSeed: 42 });
    try {
      const view = playerStatsView(save, 'b')!;
      expect(view.importedHistory?.map(row => row.season)).toEqual([2025, 2024, 2023]);
      expect(view.importedHistory?.[1]).toMatchObject({ games: 20, ppg: 15, fgPct: 50, apg: null });
      expect(view.line).toBeNull();
      expect(playerStatsView(save, 'b', undefined, 'PLAYOFFS')?.importedHistory).toBeUndefined();
      expect(playerAccoladesView(save, 'b')?.seasons[0]).toMatchObject({ season: 2025, games: 73, statsSource: 'IMPORTED' });
      const snapshot = capturePublicStats(league);
      snapshot.history![0]!.players.b!.totals!.pts = 999;
      expect(savedPublicStats(snapshot, 2026, '2026-11-01')?.players.b?.totals?.pts).toBe(736);
      expect(importedPlayerSeasons(snapshot, 'b', '2026-11-01').map(row => row.season)).toEqual([2025, 2023]);
    } finally { save.close(); }
  });
  it('persists completed-season source tables, units and provenance without inventing team or plus/minus', () => {
    const league = publicStatsLeague();
    const h = createSaveFromLeague(':memory:', league, { name: 'public stats', saveSeed: 42 });
    try {
      const source = readNamespace(h, 'publicStatsSource') as PublicStatsSource;
      expect(source).toEqual(capturePublicStats(league));
      expect(source).toMatchObject({ version: 1, season: 2025, seasonType: 'REGULAR_SEASON', asOf: '2026-11-01', provider: 'BASKETBALL_REFERENCE',
        teamScope: 'PLAYER_SEASON_ALL_TEAMS', sourceSha256: expect.stringMatching(/^[a-f0-9]{64}$/), sources: league.meta.sources });
      expect(source.players.c).toMatchObject({ teamId: null, plusMinus: null, totals: { games: 73, mp: 1745, pts: 736, fg: 316, ast: null },
        advanced: { bpm: 6, ts_pct: 0.558, ws_per_48: 0.081, vorp: null }, perGame: { pts_per_g: 10.1 }, shooting: { fg_dunk: 68 }, pbp: { plus_minus_on: -7.2 } });
      expect(source.players.rookie).toMatchObject({ totals: null, advanced: null });
      expect(h.db.select().from(playerSeasonStats).all()).toEqual([]);
      expect(h.db.select().from(playerSeasonAdvanced).all()).toEqual([]);
      expect(h.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { h.close(); }
  });

  it('round-trips evidence on reopen and never seeds an existing save on open', () => {
    const dir = mkdtempSync(join(tmpdir(), 'public-stats-'));
    const path = join(dir, 'save.sqlite');
    const h = createSaveFromLeague(path, publicStatsLeague(), { name: 'test', saveSeed: 42 });
    const expected = h.db.select().from(saveMeta).get()!;
    h.close();
    const reopened = openSaveDb(path);
    try {
      expect(reopened.db.select().from(saveMeta).get()).toEqual(expected);
      expect(() => seedSave(reopened, publicStatsLeague(), { name: 'replace', saveSeed: 1 })).toThrow();
      expect(reopened.db.select().from(saveMeta).get()).toEqual(expected);
      reopened.db.update(saveMeta).set({ settings: {} }).run();
    } finally { reopened.close(); }
    const legacy = openSaveDb(path);
    try { expect(legacy.db.select().from(saveMeta).get()!.settings).toEqual({}); }
    finally { legacy.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('captures explicit nulls for nonfinite data and never uses an older or current season instead', () => {
    const league = publicStatsLeague();
    league.players[0]!.stats[2025]!.advanced!.bpm = NaN;
    league.players[1]!.stats = { 2024: { advanced: { bpm: 6 } } };
    const source = capturePublicStats(league);
    expect(source.players.b!.advanced!.bpm).toBeNull();
    expect(source.players.c!.advanced).toBeNull();
    expect(capturePublicStats(league)).toEqual(source);
  });
});
