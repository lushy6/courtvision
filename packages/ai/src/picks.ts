/**
 * Draft-pick valuation, PICK_VALUE_V1 (trade AI slice 2, B9).
 *
 * Every coefficient is a labelled **GAME convention** (standing policy A1): a deterministic
 * approximation of what a pick is worth to a front office, not a sourced League draft-value chart.
 * It shapes only the CPU's opinion of a legal trade; it never changes who owns a pick, where it
 * lands or whether it may be traded (frozen picks are refused by the CBA validator and never
 * offered by the generator). Pure: the same inputs always give the same value.
 *
 *  1. Expected draft position (1 = first pick) comes from the original owner's projected strength
 *     rank (1 = weakest team), regressed toward the middle for far-future drafts.
 *  2. Uncertainty: a discretized normal over positions 1..30 whose spread grows with years out.
 *  3. Value by slot: steeply top-heavy in round 1, small in round 2 (in shares of the salary cap,
 *     so the curve scales with the league economy).
 *  4. Protections remove the protected probability mass (the pick does not convey there; any
 *     rollover or conversion fallback is conservatively valued at 0).
 *  5. Swaps are valued as the expected difference between the two picks.
 *  6. Discounting by years out and a per-direction weight are applied by the evaluator
 *     (`directedPickValue`), so the same pick is worth more to a rebuilding team.
 */

export const PICK_VALUE_RULES = {
  version: 1,
  teams: 30,
  /**
   * Round 1: share of cap = top * (floor + (1 - floor) * exp(-(slot - 1) / decay)).
   * Work-queue Item 2 (GAME convention): #1 = 40.0%, #30 = 3.10% (floor 0.046 is solved so that #30 lands on
   * the spec's 3.1% with the spec's 8.5-slot decay; the spec's literal floor 0.06 gives 3.64%).
   * Before Item 2: floor 0.12, decay 7 (#30 = 5.36%).
   */
  firstRound: { topShare: 0.4, floorShare: 0.046, decaySlots: 8.5 },
  /**
   * Round 2 (overall slots 31..60): share of cap = top * exp(-(slot - 31) / decay).
   * Item 2: #31 = 2.5% (was 2.0%), so #30 / #31 = 1.24 instead of a 2.68x cliff.
   */
  secondRound: { topShare: 0.025, decaySlots: 15 },
  /** Per year out, the distance of the expected position from the middle (15.5) shrinks by this factor. */
  regressionPerYear: 0.6,
  /** Standard deviation of the position distribution, in slots: base + perYear * yearsOut. */
  spreadSlots: { base: 2.5, perYear: 3 },
  /** Positions covered by a LOTTERY protection. */
  lotterySlots: 14,
  /** Direction weight on pick value (rebuilding teams prize picks, contenders discount them). */
  pickWeight: { REBUILD: 1.15, BALANCED: 1, CONTEND: 0.85 },
  /** Share of a pick's value-equivalent WAR (value / dollars per WAR) that counts toward the quality floors. */
  warShare: 0.5,
} as const;

export type PickDirection = keyof typeof PICK_VALUE_RULES.pickWeight;
export type PickProtectionSpec = { kind: 'TOP_N'; n: number } | { kind: 'RANGE'; min: number; max: number } | { kind: 'LOTTERY' };

/** Value of one overall draft slot (1..60) as a share of the salary cap. */
export function slotValueShare(slot: number): number {
  const R = PICK_VALUE_RULES;
  if (!Number.isInteger(slot) || slot < 1 || slot > 2 * R.teams) throw new RangeError(`draft slot ${slot} is outside 1..${2 * R.teams}`);
  if (slot <= R.teams) {
    const f = R.firstRound;
    return f.topShare * (f.floorShare + (1 - f.floorShare) * Math.exp(-(slot - 1) / f.decaySlots));
  }
  const s = R.secondRound;
  return s.topShare * Math.exp(-(slot - R.teams - 1) / s.decaySlots);
}

/** Dollar value of an overall slot for a given cap. */
export function slotValue(slot: number, cap: number): number {
  return cap * slotValueShare(slot);
}

/** Overall slot of a position within a round. */
const overall = (round: 1 | 2, position: number) => (round === 1 ? position : PICK_VALUE_RULES.teams + position);

/** Center of the position distribution after regression toward the middle for far-future drafts. */
export function regressedPosition(expectedPosition: number, yearsOut: number): number {
  const mid = (PICK_VALUE_RULES.teams + 1) / 2;
  return mid + (expectedPosition - mid) * PICK_VALUE_RULES.regressionPerYear ** Math.max(0, yearsOut);
}

/** P(position = i + 1) for i in 0..29: a discretized normal around the regressed expected position. */
export function positionDistribution(expectedPosition: number, yearsOut: number): number[] {
  const R = PICK_VALUE_RULES;
  const center = regressedPosition(expectedPosition, yearsOut);
  const sigma = R.spreadSlots.base + R.spreadSlots.perYear * Math.max(0, yearsOut);
  const w = Array.from({ length: R.teams }, (_, i) => Math.exp(-0.5 * ((i + 1 - center) / sigma) ** 2));
  const total = w.reduce((a, b) => a + b, 0);
  return w.map(x => x / total);
}

/** A point mass on one position (a resolved pick, or a pick locked to #30). */
const pointMass = (position: number) => Array.from({ length: PICK_VALUE_RULES.teams }, (_, i) => (i + 1 === position ? 1 : 0));

/** Whether the pick fails to convey at this position (1..30) under its protection. */
export function isProtected(position: number, protection?: PickProtectionSpec): boolean {
  if (!protection) return false;
  if (protection.kind === 'TOP_N') return position <= protection.n;
  if (protection.kind === 'RANGE') return position >= protection.min && position <= protection.max;
  return position <= PICK_VALUE_RULES.lotterySlots;
}

export interface PickValuationInput {
  round: 1 | 2;
  /** Drafts after the next one (0 = the next draft). */
  yearsOut: number;
  /** Expected draft position 1..30 of the original owner (1 = weakest team). */
  expectedPosition: number;
  /** Lottery- or record-resolved position, when known. */
  resolvedPosition?: number | null;
  protection?: PickProtectionSpec;
  /** B8 2-of-4 apron penalty: the pick is locked to the last slot of round 1. */
  lockedToLast?: boolean;
}
export interface PickValuation {
  /** Expected dollar value before the evaluator's discount and direction weight. */
  value: number;
  /** Probability that the pick does not convey because of its protection. */
  protectedMass: number;
  center: number;
  distribution: number[];
}

export function valuePick(input: PickValuationInput, cap: number): PickValuation {
  const R = PICK_VALUE_RULES;
  const distribution = input.lockedToLast ? pointMass(R.teams)
    : input.resolvedPosition && input.resolvedPosition >= 1 && input.resolvedPosition <= R.teams ? pointMass(input.resolvedPosition)
      : positionDistribution(input.expectedPosition, input.yearsOut);
  let value = 0, protectedMass = 0;
  for (const [i, p] of distribution.entries()) {
    if (isProtected(i + 1, input.protection)) protectedMass += p;
    else value += p * slotValue(overall(input.round, i + 1), cap);
  }
  const center = distribution.reduce((n, p, i) => n + p * (i + 1), 0);
  return { value, protectedMass, center, distribution };
}

/**
 * Swap right, as the expected difference. FAVORABLE: the holder takes the better (earlier) of its own
 * pick and the counterparty's, so the right is worth E[max(0, v(other) - v(own))]. LEAST_FAVORABLE:
 * the holder must take the worse, a liability of -E[max(0, v(own) - v(other))]. The two positions are
 * treated as independent.
 */
export function swapValue(own: readonly number[], other: readonly number[], round: 1 | 2, cap: number, kind: 'FAVORABLE' | 'LEAST_FAVORABLE'): number {
  let total = 0;
  for (const [i, pi] of own.entries()) {
    if (!pi) continue;
    const vi = slotValue(overall(round, i + 1), cap);
    for (const [j, pj] of other.entries()) {
      if (!pj) continue;
      const diff = slotValue(overall(round, j + 1), cap) - vi;
      total += pi * pj * (kind === 'FAVORABLE' ? Math.max(0, diff) : Math.min(0, diff));
    }
  }
  return total;
}

/** A pick's worth to one team: discounted by years out at the team's discount, times its direction weight. */
export function directedPickValue(value: number, yearsOut: number, direction: PickDirection, discountPerYear: number): number {
  return value * discountPerYear ** Math.max(0, yearsOut) * PICK_VALUE_RULES.pickWeight[direction];
}
