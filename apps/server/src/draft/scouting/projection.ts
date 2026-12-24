import { deriveSeed, Rng } from '@nba/core';
import { overallRating, type Attributes } from '@nba/engine';
import { person, player, playerAttributes, rosterSlot, type SaveHandle } from '@nba/schema';
import { ATTRIBUTE_KEYS, type Position } from '@nba/schema/enums';
import { eq } from 'drizzle-orm';
import { ageOn } from '../../save/readModel.js';
import { SKILL_GROUPS, trueGroupValues, type EvidenceGroup, type GroupEstimates } from './evidence.js';

/**
 * P10-5 prospect projections (GAME conventions, uncalibrated).
 *
 * Career tier: the team's POTENTIAL estimate (mean, sd) plus seeded noise of 0.5·sd, so the label
 * firms up as scouting narrows the range. Tier cut lines are not fixed numbers: they are read from
 * the current league's overall ratings by rank (HOF = top 5, All-League = top 15, All-Star = top 24,
 * Starter = top 150, Rotation = top 270, Bench = top 390), on the same raw scale as potentialPeak.
 *
 * Comparisons: "plays like" matches against current League veterans (age 25+) at the same primary
 * position, on the SHAPE of the skill profile (each vector minus its own mean), so a raw 19-year-old
 * can resemble a finished player. Similarity = max(0, 100 − 4·RMS difference). A bundled historical
 * player table does not exist yet; comps are current-league players and labelled as such.
 */
export const CAREER_TIERS = ['HOF', 'ALL_NBA', 'ALL_STAR', 'STARTER', 'ROTATION', 'BENCH', 'FRINGE'] as const;
export type CareerTier = (typeof CAREER_TIERS)[number];
const TIER_RANKS: Record<Exclude<CareerTier, 'FRINGE'>, number> = { HOF: 5, ALL_NBA: 15, ALL_STAR: 24, STARTER: 150, ROTATION: 270, BENCH: 390 };
export const COMP_MIN_AGE = 25;
export const COMPS_PER_PROSPECT = 3;

export type TierCuts = Record<Exclude<CareerTier, 'FRINGE'>, number>;

/** Overall at each tier's rank in a descending list of league overalls. */
export function tierCuts(overalls: readonly number[]): TierCuts {
  const sorted = [...overalls].sort((a, b) => b - a);
  const at = (rank: number) => sorted[Math.min(rank, sorted.length) - 1] ?? 0;
  return Object.fromEntries(Object.entries(TIER_RANKS).map(([t, r]) => [t, at(r)])) as TierCuts;
}

export function tierFor(value: number, cuts: TierCuts): CareerTier {
  for (const t of CAREER_TIERS) if (t !== 'FRINGE' && value >= cuts[t]) return t;
  return 'FRINGE';
}

/** Projected tier: estimate plus noise that shrinks with the team's own uncertainty. */
export function projectedTier(potential: { mean: number; sd: number }, cuts: TierCuts, seed: number): CareerTier {
  return tierFor(potential.mean + new Rng(seed).nextNormal(0, potential.sd * 0.5), cuts);
}

export interface CompCandidate { id: string; name: string; position: Position; groups: Record<EvidenceGroup, number> }
export interface CompDto { playerId: string; name: string; similarity: number }

const shape = (v: readonly number[]) => { const m = v.reduce((a, b) => a + b, 0) / v.length; return v.map((x) => x - m); };

export function profileSimilarity(a: readonly number[], b: readonly number[]): number {
  const sa = shape(a), sb = shape(b);
  const rms = Math.sqrt(sa.reduce((t, x, i) => t + (x - sb[i]!) ** 2, 0) / sa.length);
  return Math.max(0, Math.round(100 - 4 * rms));
}

export function comparisons(position: Position, estimate: GroupEstimates, pool: readonly CompCandidate[], n = COMPS_PER_PROSPECT): CompDto[] {
  const mine = SKILL_GROUPS.map((g) => estimate[g].mean);
  return pool.filter((c) => c.position === position)
    .map((c) => ({ playerId: c.id, name: c.name, similarity: profileSimilarity(mine, SKILL_GROUPS.map((g) => c.groups[g])) }))
    .sort((a, b) => b.similarity - a.similarity || a.playerId.localeCompare(b.playerId))
    .slice(0, n);
}

/** League context for projections: tier cut lines and the veteran comp pool. One pass over the save. */
export function projectionContext(save: SaveHandle, date: string): { cuts: TierCuts; pool: CompCandidate[] } {
  const attrs = new Map<string, Record<string, number>>();
  for (const a of save.db.select().from(playerAttributes).all()) (attrs.get(a.playerId) ?? attrs.set(a.playerId, {}).get(a.playerId)!)[a.attrKey] = a.current;
  const rows = save.db.select({ id: player.personId, positions: player.positions, retired: player.retiredSeason, f: person.firstName, l: person.lastName, b: person.birthDate })
    .from(rosterSlot).innerJoin(player, eq(player.personId, rosterSlot.playerId)).innerJoin(person, eq(person.id, rosterSlot.playerId)).all()
    .filter((r) => r.retired === null && attrs.has(r.id));
  const overalls: number[] = [];
  const pool: CompCandidate[] = [];
  for (const r of rows) {
    const a = attrs.get(r.id)!;
    const full = Object.fromEntries(ATTRIBUTE_KEYS.map((k) => [k, a[k] ?? 50])) as unknown as Attributes;
    overalls.push(overallRating(full));
    if ((ageOn(r.b, date) ?? 0) >= COMP_MIN_AGE && r.positions[0]) {
      pool.push({ id: r.id, name: `${r.f} ${r.l}`.trim(), position: r.positions[0] as Position, groups: trueGroupValues(a, 0) });
    }
  }
  return { cuts: tierCuts(overalls), pool };
}
