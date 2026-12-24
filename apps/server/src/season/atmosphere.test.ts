import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { LeagueFile } from '@nba/league-import';
import { rivalryLedger, saveMeta } from '@nba/schema';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { atmosphereEnv } from './atmosphere.js';

const league = existsSync(DEFAULT_LEAGUE) ? JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile : undefined;
describe.skipIf(!league)('P14-2/P14-3 atmosphere inputs', () => {
  it('adds rivalry intensity only at grudge level, dated, and chemistry only at a tier', () => {
    const save = createSaveFromLeague(':memory:', league!, { name: 'atm', saveSeed: 41, userTeamId: 'CHI' });
    try {
      expect(atmosphereEnv(save, 'BOS', 'LAL', '2026-12-01')).toEqual({});
      const add = (id: string, date: string, kind: string, delta: number) => save.db.insert(rivalryLedger).values({ id, teamAId: 'BOS', teamBId: 'LAL', season: 2026, date, kind, sourceId: id, delta }).run();
      add('seed', '2026-07-01', 'HISTORIC_SEED', 40);
      expect(atmosphereEnv(save, 'LAL', 'BOS', '2026-12-01')).toEqual({});
      add('series', '2026-11-01', 'SEVEN_GAME_SERIES', 35);
      expect(atmosphereEnv(save, 'LAL', 'BOS', '2026-10-31')).toEqual({});
      expect(atmosphereEnv(save, 'LAL', 'BOS', '2026-12-01')).toEqual({ rivalryIntensity: 75 });

      const st = save.db.select().from(saveMeta).get()!.settings as Record<string, unknown>;
      const state = (teamId: string, score: number) => ({ teamId, season: 2026, date: '2026-11-20', score, starters: null, lastGameId: null, streak: null, notes: [], tradedStarterIds: [],
        delta: { continuity: 0, departures: 0, streak: 0, feud: 0, total: 0 }, graph: { nodes: [], edges: [], feudPlayerIds: [] } });
      save.db.update(saveMeta).set({ settings: { ...st, teamChemistry: { version: 1, teams: { BOS: state('BOS', 85), LAL: state('LAL', 55) } } } }).run();
      expect(atmosphereEnv(save, 'BOS', 'LAL', '2026-12-01')).toEqual({ chemistry: { home: 85 }, rivalryIntensity: 75 });
      expect(atmosphereEnv(save, 'BOS', 'LAL', '2026-11-19').chemistry).toBeUndefined();
    } finally { save.close(); }
  }, 300_000);
});
