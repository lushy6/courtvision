import { readNamespace } from '../save/namespaceStore.js';
import { saveMeta, type SaveHandle } from '@nba/schema';
import { savedPublicStats } from '../save/publicStats.js';

const REQUIRED = ['pts', 'fg', 'fga', 'ft', 'fta', 'orb', 'drb', 'stl', 'ast', 'blk', 'pf', 'tov'] as const;
const MIN_PRIOR_GAMES = 40;

/**
 * Same linear Game Score formula as simulated player logs. Season totals / GP give its exact
 * average without manufacturing historical game rows. Current-season ratings are never a baseline.
 */
export function priorMipGameScores(save: SaveHandle, season: number, currentDate: string): Map<string, number> {
  const prior = new Map<string, number>();
  const simulated = save.sqlite.prepare(`SELECT l.player_id AS id, COUNT(*) AS gp,
      SUM(l.game_score IS NOT NULL) AS scored, AVG(l.game_score) AS gs
    FROM player_game_log l JOIN game g ON g.id=l.game_id
    WHERE g.season=? AND l.season=? AND g.season_type='REGULAR_SEASON' AND g.status='FINAL'
      AND l.seconds_played_ds > 0 GROUP BY l.player_id`).all(season - 1, season - 1) as { id: string; gp: number; scored: number; gs: number | null }[];
  const simulatedIds = new Set(simulated.map(r => r.id));
  for (const r of simulated) if (r.gp >= MIN_PRIOR_GAMES && r.scored === r.gp && r.gs !== null && Number.isFinite(r.gs)) prior.set(r.id, r.gs);
  const meta = save.db.select().from(saveMeta).get();
  const source = savedPublicStats(readNamespace(save, 'publicStatsSource'), season, currentDate);
  if (!source) return prior;
  for (const [id, player] of Object.entries(source.players)) {
    if (simulatedIds.has(id)) continue;
    const t = player.totals;
    if (!t || !Number.isInteger(t.games) || t.games! < MIN_PRIOR_GAMES
      || REQUIRED.some(k => typeof t[k] !== 'number' || !Number.isFinite(t[k]) || t[k]! < 0)) continue;
    const n = (key: typeof REQUIRED[number]) => t[key]!;
    if (n('fg') > n('fga') || n('ft') > n('fta')) continue;
    const total = n('pts') + 0.4 * n('fg') - 0.7 * n('fga') - 0.4 * (n('fta') - n('ft'))
      + 0.7 * n('orb') + 0.3 * n('drb') + n('stl') + 0.7 * n('ast') + 0.7 * n('blk') - 0.4 * n('pf') - n('tov');
    prior.set(id, total / t.games!);
  }
  return prior;
}
