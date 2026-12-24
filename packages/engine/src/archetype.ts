import type { Archetype, AttributeKey } from '@nba/schema/enums';

/**
 * Archetype classification (docs/research/01 §1.7). R1's attribute names are mapped onto the
 * canonical keys (§5.2): Passing/Court Vision → playmaking, Off IQ → basketballIQ, Def IQ → helpIQ,
 * Three → catchShoot3/pullUp3, Finishing/Close Shot → rimFinishing, Post Moves → postScoring,
 * Perimeter D → perimeterContest, Steal → stealDeflection, Block → rimProtection,
 * Shot Selection → shotIQ. Coachability (a personality trait) is replaced by basketballIQ.
 */

export type Attributes = Readonly<Record<AttributeKey, number>>;

interface ArchetypeDef {
  weights: Partial<Record<AttributeKey, number>>;
  /** Soft gate: penalty of `perInch` points per inch outside [minHeightIn, maxHeightIn]. */
  minHeightIn?: number;
  maxHeightIn?: number;
}

const PER_INCH = 3;

export const ARCHETYPE_DEFS: Readonly<Record<Exclude<Archetype, 'TWEENER'>, ArchetypeDef>> = {
  PRIMARY_INITIATOR: { weights: { ballHandling: 0.2, playmaking: 0.4, basketballIQ: 0.15, midRange: 0.1, pullUp3: 0.1, composure: 0.05 } },
  SHOT_CREATOR: { weights: { ballHandling: 0.2, midRange: 0.2, pullUp3: 0.2, rimFinishing: 0.1, acceleration: 0.1, composure: 0.1, shotIQ: 0.1 } },
  POINT_FORWARD: {
    weights: { playmaking: 0.35, ballHandling: 0.15, basketballIQ: 0.15, rimFinishing: 0.1, strength: 0.1, defRebounding: 0.05, perimeterContest: 0.1 },
    minHeightIn: 79,
  },
  THREE_AND_D_WING: {
    weights: { catchShoot3: 0.3, perimeterContest: 0.25, lateralQuickness: 0.15, helpIQ: 0.15, stealDeflection: 0.1, shotIQ: 0.05 },
    minHeightIn: 76,
    maxHeightIn: 81,
  },
  POA_DEFENDER: { weights: { perimeterContest: 0.3, lateralQuickness: 0.25, stealDeflection: 0.15, helpIQ: 0.15, strength: 0.1, stamina: 0.05 } },
  MOVEMENT_SHOOTER: { weights: { catchShoot3: 0.35, stamina: 0.15, offBallMovement: 0.15, speed: 0.1, shotIQ: 0.1, freeThrow: 0.05, consistency: 0.1 } },
  SLASHER: { weights: { rimFinishing: 0.3, acceleration: 0.2, vertical: 0.15, ballHandling: 0.15, strength: 0.1, freeThrow: 0.1 } },
  CONNECTOR: { weights: { basketballIQ: 0.3, playmaking: 0.2, helpIQ: 0.15, shotIQ: 0.15, catchShoot3: 0.15, screenSetting: 0.05 } },
  STRETCH_BIG: {
    weights: { catchShoot3: 0.35, defRebounding: 0.15, interiorDefense: 0.15, shotIQ: 0.1, basketballIQ: 0.1, strength: 0.15 },
    minHeightIn: 81,
  },
  RIM_RUNNER: {
    weights: { rimFinishing: 0.25, vertical: 0.2, screenSetting: 0.15, offRebounding: 0.15, speed: 0.1, strength: 0.15 },
    minHeightIn: 80,
  },
  RIM_PROTECTOR: {
    weights: { rimProtection: 0.3, interiorDefense: 0.25, helpIQ: 0.2, vertical: 0.1, defRebounding: 0.1, strength: 0.05 },
    minHeightIn: 81,
  },
  SWITCHABLE_BIG: {
    weights: { lateralQuickness: 0.25, perimeterContest: 0.2, interiorDefense: 0.2, helpIQ: 0.2, strength: 0.15 },
    minHeightIn: 79,
    maxHeightIn: 83,
  },
  POINT_CENTER: {
    weights: { playmaking: 0.45, basketballIQ: 0.2, postScoring: 0.1, rimFinishing: 0.1, defRebounding: 0.15 },
    minHeightIn: 82,
  },
  POST_SCORER: { weights: { postScoring: 0.5, strength: 0.2, freeThrow: 0.1, basketballIQ: 0.1, composure: 0.1 } },
  REBOUNDING_BIG: { weights: { offRebounding: 0.3, defRebounding: 0.3, strength: 0.2, vertical: 0.1, stamina: 0.1 } },
};

export interface ArchetypeResult {
  primary: Archetype;
  /** Second-best archetype when within 6 points of the primary. */
  secondary?: Archetype;
  scores: Record<Exclude<Archetype, 'TWEENER'>, number>;
}

/**
 * Below this best score a player is a TWEENER. R1 proposed 65 assuming absolute ratings; with
 * league-relative ratings (average qualified player ≈ 50) that labelled 63% of rotation players
 * tweeners. 52 is the 15th percentile of rotation players' best archetype score (2026-27 import).
 *
 * Re-measured on the ratings-v2 import (2026-11-06) and UNCHANGED: the 15th percentile came out at
 * 52.250, which still rounds to 52. Worth recording that the same measurement over the import built
 * without the CSV gives 50.900, so the CSV's effect here is to hold the threshold where it was pinned
 * rather than to move it. "Rotation players" is not defined in code; the measurement assumes the
 * cohort the ratings are standardised over, 800+ minutes in the baseline season. Re-check with
 * `npx tsx scripts/fit-ratings-constants.ts`.
 */
export const TWEENER_THRESHOLD = 52;

export function archetypeScores(attrs: Attributes, heightIn: number | undefined): ArchetypeResult['scores'] {
  const out = {} as ArchetypeResult['scores'];
  for (const [name, def] of Object.entries(ARCHETYPE_DEFS) as [Exclude<Archetype, 'TWEENER'>, ArchetypeDef][]) {
    let s = 0;
    for (const [k, w] of Object.entries(def.weights) as [AttributeKey, number][]) s += w * attrs[k];
    if (heightIn !== undefined) {
      if (def.minHeightIn !== undefined && heightIn < def.minHeightIn) s -= PER_INCH * (def.minHeightIn - heightIn);
      if (def.maxHeightIn !== undefined && heightIn > def.maxHeightIn) s -= PER_INCH * (heightIn - def.maxHeightIn);
    }
    out[name] = s;
  }
  return out;
}

export function classifyArchetype(attrs: Attributes, heightIn?: number, threshold = TWEENER_THRESHOLD): ArchetypeResult {
  const scores = archetypeScores(attrs, heightIn);
  const ranked = (Object.entries(scores) as [Exclude<Archetype, 'TWEENER'>, number][]).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const [best, second] = ranked;
  if (!best || best[1] < threshold) return { primary: 'TWEENER', scores };
  const result: ArchetypeResult = { primary: best[0], scores };
  if (second && best[1] - second[1] <= 6) result.secondary = second[0];
  return result;
}
