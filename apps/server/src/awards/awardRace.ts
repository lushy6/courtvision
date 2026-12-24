import { addDays } from '@nba/core';
import { saveMeta, season as seasonTable, type SaveHandle } from '@nba/schema';
import { desc } from 'drizzle-orm';
import { priorMipGameScores } from './mipBaseline.js';
import { awardModelContext, awardModelRows, scoreAwardModel, type ModelAward, type ScoredPlayer } from './awardModel.js';

/**
 * P10-8 award race ladders (read only), AWARD_MODEL_V2 (`awardModel.ts`): the same score the season-end vote
 * (`seasonAwards.ts`) and the extra awards feed to their voters, so the ladder previews the real vote minus voter
 * noise and repeat-winner fatigue. Only qualified players are shown (≥50% of team games, award MPG floor);
 * players who can no longer reach 65 counted games drop out, and AT_RISK players rank below ON_PACE ones.
 * Movement compares with the same ladder computed from games up to 7 days earlier.
 */
export const AWARD_RACE_MODEL = 'P10_8_AWARD_RACE_V2';
export const AWARD_RACE_SIZE = 10;
export const MOVEMENT_DAYS = 7;
const GAMES_REQUIRED = 65;
const SEASON_GAMES = 82;

export type RaceAward = ModelAward;
export type EligibilityPace = 'ON_PACE' | 'AT_RISK' | 'INELIGIBLE';
export interface RaceEntryDto {
  rank: number; previousRank: number | null; playerId: string; name: string; teamId: string;
  score: number;
  /** The score's parts, in score points (they add up to `score`). */
  components: { label: string; value: number; detail: string }[];
  gamesPlayed: number; countedGames: number; teamGames: number; pace: EligibilityPace;
}
export interface AwardRaceDto { season: number; asOf: string; comparedTo: string; model: string; races: Record<RaceAward, RaceEntryDto[]> }

/** Projects the 65-game count to 82 team games; INELIGIBLE once even playing every remaining game falls short. */
export function eligibilityPace(counted: number, teamGames: number): EligibilityPace {
  const remaining = Math.max(0, SEASON_GAMES - teamGames);
  if (counted + remaining < GAMES_REQUIRED) return 'INELIGIBLE';
  return teamGames === 0 || (counted / teamGames) * SEASON_GAMES >= GAMES_REQUIRED ? 'ON_PACE' : 'AT_RISK';
}

/** Ladder order: qualified, not ruled out by the 65-game rule, ON_PACE before AT_RISK, then score. */
export function raceOrder(xs: readonly ScoredPlayer[]): (ScoredPlayer & { pace: EligibilityPace })[] {
  return xs.filter((x) => x.qualified).map((x) => ({ ...x, pace: eligibilityPace(x.counted, x.teamGames) }))
    .filter((x) => x.pace !== 'INELIGIBLE')
    .sort((a, b) => Number(a.pace === 'AT_RISK') - Number(b.pace === 'AT_RISK') || b.score - a.score || a.playerId.localeCompare(b.playerId));
}

export function awardRaceView(save: SaveHandle): AwardRaceDto {
  const meta = save.db.select().from(saveMeta).get()!;
  const s = save.db.select().from(seasonTable).orderBy(desc(seasonTable.season)).get()?.season ?? 0;
  const asOf = meta.currentDate, comparedTo = addDays(asOf, -MOVEMENT_DAYS);
  const { logs, games } = awardModelRows(save, s, asOf);
  const names = new Map((save.sqlite.prepare('SELECT id, first_name, last_name FROM person').all() as { id: string; first_name: string; last_name: string }[])
    .map((p) => [p.id, `${p.first_name} ${p.last_name}`.trim()]));
  const ctx = awardModelContext(save, s, priorMipGameScores(save, s, asOf));
  const now = scoreAwardModel(logs, games, asOf, ctx), before = scoreAwardModel(logs, games, comparedTo, ctx);
  const race = (award: RaceAward): RaceEntryDto[] => {
    const prev = new Map(raceOrder(before[award]).map((x, i) => [x.playerId, i + 1]));
    return raceOrder(now[award]).slice(0, AWARD_RACE_SIZE).map((x, i) => ({
      rank: i + 1, previousRank: prev.get(x.playerId) ?? null, playerId: x.playerId, name: names.get(x.playerId) ?? x.playerId, teamId: x.teamId,
      score: x.score, components: x.components, gamesPlayed: x.played, countedGames: x.counted, teamGames: x.teamGames, pace: x.pace,
    }));
  };
  return { season: s, asOf, comparedTo, model: AWARD_RACE_MODEL, races: { MVP: race('MVP'), DPOY: race('DPOY'), ROY: race('ROY'), SMOY: race('SMOY'), MIP: race('MIP'), CLUTCH: race('CLUTCH') } };
}
