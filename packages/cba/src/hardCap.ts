import type { LeagueFinancials } from './financials.js';
import type { HardCapLevel } from './types.js';

/** APRON1 is the stricter (lower) line, so it outranks APRON2. */
const HARD_CAP_RANK: Record<HardCapLevel, number> = { NONE: 0, APRON2: 1, APRON1: 2 };

/** A team keeps the stricter of its hard caps for the rest of the Salary Cap Year. */
export function stricterHardCap(a: HardCapLevel, b: HardCapLevel): HardCapLevel {
  return HARD_CAP_RANK[a] >= HARD_CAP_RANK[b] ? a : b;
}

/** The salary a hard-capped team may never exceed (`Infinity` when not hard-capped). */
export function hardCapLine(h: HardCapLevel, lf: LeagueFinancials): number {
  return h === 'APRON1' ? lf.apron1 : h === 'APRON2' ? lf.apron2 : Infinity;
}
