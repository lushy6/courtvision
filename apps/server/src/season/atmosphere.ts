import { CHEMISTRY_EFFECTS, RIVALRY_EFFECTS, type GameSimInput } from '@nba/engine';
import type { SaveHandle } from '@nba/schema';
import { chemistryScores } from '../chemistry/service.js';

/**
 * P14-2/P14-3 engine atmosphere inputs for one game. Keys are included only when an effect tier is reached
 * (chemistry High/Fractured, rivalry grudge), so every other game's stored input stays byte-identical.
 * Evidence is read as of the game date: chemistry from the latest weekly snapshot on or before it, rivalry from
 * the pair's dated ledger receipts (clamped 0-100 after each receipt, as the rivalry view computes it).
 */
export function atmosphereEnv(save: SaveHandle, homeTeamId: string, awayTeamId: string, date: string): Pick<GameSimInput['env'], 'chemistry' | 'rivalryIntensity'> {
  const out: Pick<GameSimInput['env'], 'chemistry' | 'rivalryIntensity'> = {};
  const scores = chemistryScores(save);
  const at = (id: string) => { const c = scores[id]; return c && c.date <= date ? c.score : undefined; };
  const h = at(homeTeamId), a = at(awayTeamId);
  const tier = (v: number | undefined) => v !== undefined && (v >= CHEMISTRY_EFFECTS.high || v <= CHEMISTRY_EFFECTS.fractured);
  if (tier(h) || tier(a)) out.chemistry = { ...(tier(h) ? { home: h! } : {}), ...(tier(a) ? { away: a! } : {}) };
  const [x, y] = [homeTeamId, awayTeamId].sort();
  // Same receipt order as rivalriesView (date, kind priority, id): the clamped running sum is order-dependent.
  const priority: Record<string, number> = { HISTORIC_SEED: 0, PLAYOFF_MEETING: 1, SEVEN_GAME_SERIES: 2, ANNUAL_DECAY: 3 };
  const rows = (save.sqlite.prepare('SELECT id, date, kind, delta FROM rivalry_ledger WHERE team_a_id=? AND team_b_id=? AND date<=?').all(x, y, date) as { id: string; date: string; kind: string; delta: number }[])
    .sort((p, q) => p.date.localeCompare(q.date) || (priority[p.kind] ?? 9) - (priority[q.kind] ?? 9) || p.id.localeCompare(q.id));
  if (rows.length) {
    const intensity = rows.reduce((s, r) => Math.max(0, Math.min(100, s + r.delta)), 0);
    if (intensity >= RIVALRY_EFFECTS.grudge) out.rivalryIntensity = intensity;
  }
  return out;
}
