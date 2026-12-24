import type { Rng } from '@nba/core';
import type { AttributeKey, InjuryClass } from '@nba/schema/enums';

/**
 * Injury model (MASTER_SPEC C14, research R1 §2.10). Pure functions; the season loop owns persistence.
 *
 * Occurrence: each player-game carries a hazard proportional to minutes played, scaled by durability,
 * age and back-to-back fatigue. BASE_RATE_PER_36 is tuned so a team logs ~16 injuries a season
 * (minor knocks included) and the league sees roughly 6–10 season-ending ACL/Achilles tears.
 * Severity follows the R1 classes; days out are calendar days (≈ two days per game missed).
 */

export const BASE_RATE_PER_36 = 0.03;

export interface HazardContext {
  minutes: number;
  /** 0–100 attribute. */
  durability: number;
  age: number | null;
  backToBack: boolean;
  /** Team practice load multiplier (Phase 6 practice setting; 1 = normal). Clamped to LOAD_BOUNDS. */
  load?: number;
}

/** GAME convention: practice load can move injury risk by at most −15% / +20%. */
export const LOAD_BOUNDS = [0.85, 1.2] as const;

export function injuryHazard(ctx: HazardContext): number {
  if (ctx.minutes <= 0) return 0;
  const durability = Math.exp(-(ctx.durability - 47.5) / 45);
  const age = 1 + Math.max(0, (ctx.age ?? 27) - 29) * 0.04;
  const fatigue = ctx.backToBack ? 1.2 : 1;
  const load = Math.min(LOAD_BOUNDS[1], Math.max(LOAD_BOUNDS[0], ctx.load ?? 1));
  return Math.min(0.5, BASE_RATE_PER_36 * (ctx.minutes / 36) * durability * age * fatigue * load);
}

interface ClassSpec {
  weight: number;
  days: [number, number];
  parts: readonly string[];
}

export const INJURY_SPECS: Readonly<Record<InjuryClass, ClassSpec>> = {
  MINOR: { weight: 58, days: [1, 6], parts: ['Ankle', 'Knee', 'Back', 'Hip', 'Wrist', 'Finger', 'Calf', 'Illness', 'Foot', 'Shoulder'] },
  MODERATE: { weight: 28.8, days: [8, 35], parts: ['Hamstring', 'Ankle', 'Calf', 'Groin', 'Back', 'Knee', 'Foot', 'Shoulder', 'Quad'] },
  SIGNIFICANT: { weight: 11, days: [35, 110], parts: ['Meniscus', 'Hand fracture', 'Foot fracture', 'High ankle sprain', 'Knee', 'Shoulder'] },
  MAJOR: { weight: 1, days: [270, 365], parts: ['ACL'] },
  CATASTROPHIC: { weight: 0.6, days: [300, 400], parts: ['Achilles'] },
  CHRONIC: { weight: 0.6, days: [10, 30], parts: ['Back', 'Plantar fascia', 'Knee tendinitis'] },
};

const CLASSES = Object.keys(INJURY_SPECS) as InjuryClass[];
const ATHLETIC: readonly AttributeKey[] = ['speed', 'acceleration', 'vertical'];

export interface RolledInjury {
  class: InjuryClass;
  bodyPart: string;
  daysOut: number;
  /** Attribute deltas (0–100 scale, negative) applied permanently to current and potential. */
  permanentEffects: Partial<Record<AttributeKey, number>>;
}

export function rollInjury(rng: Rng, age: number | null): RolledInjury {
  const cls = CLASSES[rng.weightedIndex(CLASSES.map((c) => INJURY_SPECS[c].weight))]!;
  const spec = INJURY_SPECS[cls];
  const bodyPart = spec.parts[rng.nextInt(0, spec.parts.length - 1)]!;
  const daysOut = rng.nextInt(spec.days[0], spec.days[1]);
  return { class: cls, bodyPart, daysOut, permanentEffects: permanentEffects(cls, rng, age) };
}

/** R1 §2.10 permanent losses, before sports-science mitigation (facilities arrive later). */
export function permanentEffects(cls: InjuryClass, rng: Rng, age: number | null): Partial<Record<AttributeKey, number>> {
  const out: Partial<Record<AttributeKey, number>> = {};
  const older = (age ?? 0) >= 30 ? 1.5 : 1;
  if (cls === 'SIGNIFICANT') out[ATHLETIC[rng.nextInt(0, ATHLETIC.length - 1)]!] = -rng.nextInt(1, 2);
  if (cls === 'MAJOR') {
    for (const k of ATHLETIC) out[k] = -rng.nextInt(2, 6);
    out.durability = -5;
  }
  if (cls === 'CATASTROPHIC') {
    for (const k of ATHLETIC) out[k] = -Math.round(rng.nextInt(4, 10) * older);
    out.durability = -Math.round(8 * older);
  }
  if (cls === 'CHRONIC') out.durability = -1;
  return out;
}

/** Day-to-day players are available (listed questionable); anyone out longer misses games. */
export const DAY_TO_DAY_MAX_DAYS = 3;

/** Status text in the same shape as imported league data, e.g. "Out (Hamstring)". */
export function statusLabel(bodyPart: string, daysLeft: number, seasonEnding: boolean): string {
  if (seasonEnding) return `Out For Season (${bodyPart})`;
  if (daysLeft <= DAY_TO_DAY_MAX_DAYS) return `Day To Day (${bodyPart})`;
  return `Out (${bodyPart})`;
}

/** Turn an imported status ("Out (Knee)", "Day To Day (Back)", "Out For Season (ACL)") into an injury. */
export function injuryFromStatus(status: string, rng: Rng): Omit<RolledInjury, 'permanentEffects'> | null {
  const m = /^(out for season|out|day to day)\s*(?:\((.*)\))?$/i.exec(status.trim());
  if (!m) return null;
  const kind = m[1]!.toLowerCase();
  const bodyPart = m[2]?.trim() || 'Undisclosed';
  if (kind === 'out for season') {
    const cls: InjuryClass = /achilles/i.test(bodyPart) ? 'CATASTROPHIC' : 'MAJOR';
    return { class: cls, bodyPart, daysOut: rng.nextInt(180, 300) };
  }
  if (kind === 'day to day') return { class: 'MINOR', bodyPart, daysOut: rng.nextInt(1, DAY_TO_DAY_MAX_DAYS) };
  const serious = /achilles|lisfranc|meniscus|acl|fracture/i.test(bodyPart);
  return serious
    ? { class: 'SIGNIFICANT', bodyPart, daysOut: rng.nextInt(30, 90) }
    : { class: 'MODERATE', bodyPart, daysOut: rng.nextInt(5, 30) };
}
