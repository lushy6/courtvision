import { deriveSeed, Rng } from '@nba/core';
import { categoryRating, type Attributes } from '@nba/engine';
import { ATTRIBUTE_KEYS, type LetterGrade, type ObservationType, type Position, type ProspectPathway, type Region, type ScoutBiasType } from '@nba/schema/enums';

/**
 * Pure, seeded scouting evidence model (plan 06 F2). No I/O.
 *
 * - Truth per rating group comes from the hidden prospect row (server-only) on the 25–99 display scale.
 * - An observation reads each covered group as  truth + bias + noise:
 *     noise ~ N(0, sd) with sd = baseSd(type) / sqrt(evidenceWeight); evidenceWeight grows with the scout's
 *     judging skill and region familiarity (objective combine measurements ignore both);
 *     bias is a deterministic, systematic offset from the scout's tendencies and PUBLIC prospect facts.
 *   Bias is never averaged away: more evidence converges on truth + bias, not on truth.
 * - Estimates combine a public prior (the media board) with every observation by a normal–normal update,
 *   so the range narrows monotonically with evidence.
 * All constants are uncalibrated placeholders until plan 05 E3's calibration harness exists.
 */

export const EVIDENCE_GROUPS = ['SHOOTING', 'FINISHING', 'PLAYMAKING', 'DEFENSE', 'REBOUNDING', 'ATHLETICISM', 'IQ', 'POTENTIAL'] as const;
export type EvidenceGroup = (typeof EVIDENCE_GROUPS)[number];
export const SKILL_GROUPS: readonly EvidenceGroup[] = EVIDENCE_GROUPS.filter((g) => g !== 'POTENTIAL');

export type GroupValues = Record<EvidenceGroup, number>;
export interface Estimate { mean: number; sd: number }
export type GroupEstimates = Record<EvidenceGroup, Estimate>;

/** Public prospect facts the bias model may use (never hidden data). */
export interface ProspectFacts { position: Position; pathway: ProspectPathway; age: number }

export interface ObserverProfile {
  judgingCurrent: number;
  judgingPotential: number;
  /** 0–100 familiarity with the prospect's region. */
  familiarity: number;
  biases: readonly { type: ScoutBiasType; magnitude: number }[];
}

export type EvidenceObservationType = Extract<ObservationType, 'LIVE_GAME' | 'FILM' | 'COMBINE_MEASURE' | 'COMBINE_DRILLS' | 'WORKOUT'>;

interface ObservationModel { groups: readonly EvidenceGroup[]; baseSd: number; objective: boolean }
export const OBSERVATION_MODELS: Readonly<Record<EvidenceObservationType, ObservationModel>> = {
  LIVE_GAME: { groups: EVIDENCE_GROUPS, baseSd: 6, objective: false },
  FILM: { groups: SKILL_GROUPS, baseSd: 9, objective: false },
  COMBINE_MEASURE: { groups: ['ATHLETICISM'], baseSd: 3, objective: true },
  COMBINE_DRILLS: { groups: ['SHOOTING', 'ATHLETICISM'], baseSd: 5, objective: false },
  WORKOUT: { groups: EVIDENCE_GROUPS, baseSd: 5, objective: false },
};

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round1 = (v: number) => Math.round(v * 10) / 10;

/** Server-only: the hidden truth of each group. Never serialize the result. */
export function trueGroupValues(trueRatings: Partial<Record<string, number>>, potentialPeak: number): GroupValues {
  const attrs = Object.fromEntries(ATTRIBUTE_KEYS.map((k) => [k, trueRatings[k] ?? 50])) as unknown as Attributes;
  return {
    SHOOTING: categoryRating(attrs, 'outsideScoring'),
    FINISHING: categoryRating(attrs, 'insideScoring'),
    PLAYMAKING: categoryRating(attrs, 'playmaking'),
    DEFENSE: Math.round((categoryRating(attrs, 'perimeterDefense') + categoryRating(attrs, 'interiorDefense')) / 2),
    REBOUNDING: categoryRating(attrs, 'rebounding'),
    ATHLETICISM: categoryRating(attrs, 'athleticism'),
    IQ: categoryRating(attrs, 'iq'),
    POTENTIAL: Math.round(clamp(potentialPeak, 25, 99)),
  };
}

/** Precision multiplier of one observation. Better judges and familiar regions give tighter readings. */
export function evidenceWeight(type: EvidenceObservationType, observer: ObserverProfile): number {
  if (OBSERVATION_MODELS[type].objective) return 1;
  const judging = (observer.judgingCurrent + observer.judgingPotential) / 2;
  const factor = (1.6 - clamp(judging, 0, 100) / 100) * (1.3 - (0.4 * clamp(observer.familiarity, 0, 100)) / 100);
  return round1(1 / (factor * factor) * 100) / 100;
}

export function readingSd(type: EvidenceObservationType, weight: number): number {
  return OBSERVATION_MODELS[type].baseSd / Math.sqrt(Math.max(weight, 1e-6));
}

/** Systematic offset of a scout's reading. Deterministic and independent of true ability. */
export function scoutBias(observer: ObserverProfile, group: EvidenceGroup, facts: ProspectFacts): number {
  let b = 0;
  const big = facts.position === 'C' || facts.position === 'PF';
  for (const { type, magnitude: m } of observer.biases) {
    switch (type) {
      case 'OVERVALUES_ATHLETICISM': if (group === 'ATHLETICISM') b += m; else if (group === 'POTENTIAL') b += m / 2; break;
      case 'OVERVALUES_SIZE': if (big && (group === 'REBOUNDING' || group === 'DEFENSE' || group === 'POTENTIAL')) b += m / 2; break;
      case 'UNDERVALUES_SHOOTING': if (group === 'SHOOTING') b -= m; break;
      case 'LIKES_SENIORS': if (facts.age >= 22) b += m / 2; break;
      case 'LIKES_UPSIDE': if (group === 'POTENTIAL') b += m; break;
      case 'CONFERENCE_BIAS': if (facts.pathway === 'NCAA') b += m / 3; break;
      case 'INTERNATIONAL_SKEPTIC': if (facts.pathway === 'INTERNATIONAL_PRO') b -= m / 2; break;
      case 'PRODUCTION_FOCUS': if (group === 'IQ') b += m / 2; else if (group === 'POTENTIAL') b -= m / 2; break;
    }
  }
  return b;
}

export interface ObservationDraft { type: EvidenceObservationType; evidenceWeight: number; readings: Partial<Record<EvidenceGroup, number>> }

/** One observation. Same inputs and seed give the same readings. */
export function makeObservation(truth: GroupValues, observer: ObserverProfile, facts: ProspectFacts, type: EvidenceObservationType, seed: number): ObservationDraft {
  const model = OBSERVATION_MODELS[type];
  const weight = evidenceWeight(type, observer);
  const sd = readingSd(type, weight);
  const rng = new Rng(seed);
  const readings: Partial<Record<EvidenceGroup, number>> = {};
  for (const g of model.groups) {
    const bias = model.objective ? 0 : scoutBias(observer, g, facts);
    readings[g] = round1(clamp(truth[g] + bias + rng.nextNormal(0, sd), 25, 99));
  }
  return { type, evidenceWeight: weight, readings };
}

/** Public prior from the media board: current skills centred on the media OVR, potential on age-based growth. */
export function mediaPrior(mediaOverall: number, spread: number, facts: ProspectFacts): GroupEstimates {
  const skill: Estimate = { mean: mediaOverall, sd: Math.max(6, spread * 2) };
  const out = Object.fromEntries(SKILL_GROUPS.map((g) => [g, { ...skill }])) as GroupEstimates;
  out.POTENTIAL = { mean: clamp(mediaOverall + Math.max(0, 23 - facts.age) * 2.5, 25, 99), sd: 10 };
  return out;
}

/** Normal–normal update of the prior with every observation (bias is unknown to the aggregator). */
export function aggregate(prior: GroupEstimates, observations: readonly ObservationDraft[]): GroupEstimates {
  const out = {} as GroupEstimates;
  for (const g of EVIDENCE_GROUPS) {
    let precision = 1 / (prior[g].sd * prior[g].sd);
    let weighted = prior[g].mean * precision;
    for (const o of observations) {
      const r = o.readings[g];
      if (r === undefined) continue;
      const sd = readingSd(o.type, o.evidenceWeight);
      precision += 1 / (sd * sd);
      weighted += r / (sd * sd);
    }
    out[g] = { mean: weighted / precision, sd: Math.sqrt(1 / precision) };
  }
  return out;
}

/** 90% public range on the display scale. */
export function publicRange(e: Estimate): { low: number; high: number } {
  return { low: Math.round(clamp(e.mean - 1.645 * e.sd, 25, 99)), high: Math.round(clamp(e.mean + 1.645 * e.sd, 25, 99)) };
}

const GRADES: readonly LetterGrade[] = ['F', 'D', 'D_PLUS', 'C_MINUS', 'C', 'C_PLUS', 'B_MINUS', 'B', 'B_PLUS', 'A_MINUS', 'A', 'A_PLUS'];
/** 25–99 display value to a letter grade (equal bands; uncalibrated). */
export function letterGrade(v: number): LetterGrade {
  return GRADES[Math.min(GRADES.length - 1, Math.max(0, Math.floor(((clamp(v, 25, 99) - 25) / 75) * GRADES.length)))]!;
}

/** Mean of the current-skill groups: the "skill composite" a team ranks on with potential. */
export function skillComposite(e: GroupEstimates): Estimate {
  const mean = SKILL_GROUPS.reduce((s, g) => s + e[g].mean, 0) / SKILL_GROUPS.length;
  const sd = Math.sqrt(SKILL_GROUPS.reduce((s, g) => s + e[g].sd * e[g].sd, 0)) / SKILL_GROUPS.length;
  return { mean, sd };
}

/** Team ranking score (uncalibrated): current composite with a share of potential. */
export function teamScore(e: GroupEstimates): number {
  return 0.6 * skillComposite(e).mean + 0.4 * e.POTENTIAL.mean;
}

/** Share of the prior uncertainty removed by evidence (0–100). */
export function knowledgePct(prior: GroupEstimates, est: GroupEstimates): number {
  const ratio = EVIDENCE_GROUPS.reduce((s, g) => s + est[g].sd / prior[g].sd, 0) / EVIDENCE_GROUPS.length;
  return Math.round(clamp(1 - ratio, 0, 1) * 100);
}

// ── Regions (public, deterministic from public facts) ──

const NCAA_REGIONS: readonly Region[] = ['NCAA_EAST', 'NCAA_SOUTH', 'NCAA_MIDWEST', 'NCAA_WEST'];
const COUNTRY_REGION: Readonly<Record<string, Region>> = {
  FRA: 'EUROPE_WEST', ESP: 'EUROPE_WEST', DEU: 'EUROPE_WEST', SRB: 'EUROPE_BALKANS', LTU: 'EUROPE_EAST',
  NGA: 'AFRICA', AUS: 'AUSTRALIA_NZ', CAN: 'CANADA',
};

/** Scouting region of a prospect from its pathway, nationality and a stable hash of its id. */
export function prospectRegion(id: string, pathway: ProspectPathway, nationality: readonly string[]): Region {
  if (pathway === 'NCAA' || pathway === 'JUCO') return NCAA_REGIONS[deriveSeed(0, 'region', id) % NCAA_REGIONS.length]!;
  if (pathway === 'PRO_PATHWAY') return 'PRO_PATHWAY';
  const country = nationality[0];
  if (country && COUNTRY_REGION[country]) return COUNTRY_REGION[country]!;
  return pathway === 'HS' || pathway === 'PREP' || country === 'USA' ? 'HS_NATIONAL' : 'LATIN_AMERICA';
}
