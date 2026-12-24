import type { AttributeKey } from '@nba/schema/enums';
import type { SignalKey } from './signals.js';

/** A recipe term: a shrunk signal (sign −1 = lower is better) or a physical measurement. */
export type Term = { s: SignalKey; w: number } | { phys: 'height' | 'weight' | 'age'; w: number };

/** Moved verbatim from derive.ts so coverage.ts and derive.ts can both import it without a cycle. */
export const RECIPES: Partial<Record<AttributeKey, Term[]>> = {
  // ATHLETIC (largely inferred from size and style)
  speed: [{ phys: 'weight', w: -0.6 }, { s: 'stlPct', w: 0.2 }, { s: 'rimFga36', w: 0.2 }],
  acceleration: [{ phys: 'weight', w: -0.5 }, { s: 'selfCreated2', w: 0.25 }, { s: 'ftRate', w: 0.25 }],
  lateralQuickness: [{ phys: 'weight', w: -0.5 }, { s: 'stlPct', w: 0.3 }, { s: 'dbpm', w: 0.2 }],
  vertical: [{ s: 'dunks36', w: 0.45 }, { s: 'blkPct', w: 0.3 }, { s: 'orbPct', w: 0.25 }],
  strength: [{ phys: 'weight', w: 0.6 }, { s: 'and1s36', w: 0.2 }, { s: 'drawnShooting36', w: 0.2 }],
  stamina: [{ s: 'mpg', w: 0.8 }, { s: 'gamesShare', w: 0.2 }],
  durability: [{ s: 'gamesShare', w: 0.8 }, { phys: 'age', w: -0.2 }],
  // SKILL (offense)
  rimFinishing: [{ s: 'rimPct', w: 0.6 }, { s: 'dunks36', w: 0.2 }, { s: 'rimFga36', w: 0.2 }],
  postScoring: [{ s: 'shortPct', w: 0.5 }, { phys: 'weight', w: 0.2 }, { s: 'shortFga36', w: 0.15 }, { s: 'and1s36', w: 0.15 }],
  midRange: [{ s: 'midPct', w: 0.75 }, { s: 'midFga36', w: 0.25 }],
  catchShoot3: [{ s: 'fg3Pct', w: 0.7 }, { s: 'ast3m36', w: 0.3 }],
  pullUp3: [{ s: 'fg3Pct', w: 0.55 }, { s: 'unast3m36', w: 0.45 }],
  freeThrow: [{ s: 'ftPct', w: 1 }],
  ballHandling: [{ s: 'usgPct', w: 0.35 }, { s: 'selfCreated2', w: 0.35 }, { s: 'astPct', w: 0.15 }, { s: 'tovPct', w: -0.15 }],
  playmaking: [{ s: 'astPct', w: 0.75 }, { s: 'astTov', w: 0.25 }],
  ballSecurity: [{ s: 'tovPct', w: -0.7 }, { s: 'usgPct', w: 0.3 }],
  screenSetting: [{ phys: 'weight', w: 0.5 }, { s: 'orbPct', w: 0.3 }, { phys: 'height', w: 0.2 }],
  offRebounding: [{ s: 'orbPct', w: 1 }],
  foulDrawing: [{ s: 'ftRate', w: 0.5 }, { s: 'drawnShooting36', w: 0.5 }],
  // SKILL (defense)
  perimeterContest: [{ s: 'dbpm', w: 0.4 }, { s: 'stlPct', w: 0.3 }, { phys: 'weight', w: -0.3 }],
  interiorDefense: [{ s: 'dbpm', w: 0.35 }, { s: 'blkPct', w: 0.25 }, { s: 'drbPct', w: 0.2 }, { phys: 'weight', w: 0.2 }],
  rimProtection: [{ s: 'blkPct', w: 0.6 }, { s: 'dbpm', w: 0.2 }, { phys: 'height', w: 0.2 }],
  stealDeflection: [{ s: 'stlPct', w: 1 }],
  defRebounding: [{ s: 'drbPct', w: 1 }],
  foulDiscipline: [{ s: 'pf36', w: -0.7 }, { s: 'shootingFouls36', w: -0.3 }],
  // IQ / MENTAL
  offBallMovement: [{ s: 'assisted2', w: 0.4 }, { s: 'obpm', w: 0.3 }, { s: 'tsPct', w: 0.3 }],
  shotIQ: [{ s: 'tsPct', w: 0.7 }, { s: 'midShare', w: -0.3 }],
  helpIQ: [{ s: 'dbpm', w: 0.5 }, { s: 'blkPct', w: 0.25 }, { s: 'stlPct', w: 0.25 }],
  basketballIQ: [{ s: 'bpm', w: 0.4 }, { s: 'astTov', w: 0.3 }, { s: 'tsPct', w: 0.3 }],
};
