import { deriveSeed, Rng } from '@nba/core';
import { ARCHETYPE_DEFS, overallRating, type Attributes } from '@nba/engine';
import {
  ATTRIBUTE_GROUP_OF,
  ATTRIBUTE_KEYS,
  type Archetype,
  type AttributeKey,
  type ClassYear,
  type DevelopmentShape,
  type Position,
  type ProspectPathway,
} from '@nba/schema/enums';
import { bigBoard, draftClass, person, prospect, prospectHidden } from '@nba/schema';
import { GENERATOR_VERSION } from './types.js';

/**
 * Pure, seeded draft-class generation. No database access: the service persists what this returns.
 *
 * Every prospect draws from its own stream, deriveSeed(saveSeed, 'draft-class', year, 'prospect', i),
 * so prospect i is identical whatever the class size, and a reload never rerolls anyone.
 * Attributes use the internal 0–100 scale stored in player_attributes (50 = league-average default);
 * overall values come from the engine's OVR map and are never confused with raw attribute values.
 */

export interface GeneratedClassMeta {
  classStrength: number;
  topHeaviness: number;
  starSlots: number;
  mediaHype: number;
}

export interface GeneratedProspect {
  index: number;
  id: string;
  firstName: string;
  lastName: string;
  birthDate: string;
  nationality: string[];
  position: Position;
  archetype: Archetype;
  pathway: ProspectPathway;
  classYear: ClassYear;
  seed: number;
  hidden: {
    trueRatings: Record<AttributeKey, number>;
    potentialPeak: number;
    potentialPercentile: number;
    developmentVariance: number;
    developmentShape: DevelopmentShape;
    injuryProneness: number;
  };
  /** Media estimate, the only rating-derived value that leaves the server. */
  media: { estimatedOverall: number; value: number };
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round1 = (v: number) => Math.round(v * 10) / 10;
const round3 = (v: number) => Math.round(v * 1000) / 1000;
const pick = <T>(rng: Rng, items: readonly T[]): T => items[rng.nextInt(0, items.length - 1)]!;

export function classSeed(saveSeed: number, year: number): number {
  return deriveSeed(saveSeed, 'draft-class', year);
}

/** Stable namespaced id: year + seed-specific hash + index. Different seeds/years never share ids. */
export function prospectId(saveSeed: number, year: number, index: number): string {
  const tag = classSeed(saveSeed, year).toString(16).padStart(8, '0');
  return `gen-prospect-${year}-${tag}-${String(index).padStart(3, '0')}`;
}

export function generateClassMeta(saveSeed: number, year: number): GeneratedClassMeta {
  const rng = new Rng(classSeed(saveSeed, year));
  return {
    classStrength: round3(clamp(rng.nextNormal(0, 0.6), -1.5, 1.5)),
    topHeaviness: round3(rng.nextFloat()),
    starSlots: rng.nextInt(1, 4),
    mediaHype: round3(rng.nextFloat()),
  };
}

// ── Position / archetype / pathway tables ──

const POSITION_WEIGHTS: readonly [Position, number][] = [['PG', 0.2], ['SG', 0.22], ['SF', 0.22], ['PF', 0.18], ['C', 0.18]];

const ARCHETYPES_BY_POSITION: Readonly<Record<Position, readonly Exclude<Archetype, 'TWEENER'>[]>> = {
  PG: ['PRIMARY_INITIATOR', 'SHOT_CREATOR', 'POA_DEFENDER', 'CONNECTOR'],
  SG: ['SHOT_CREATOR', 'MOVEMENT_SHOOTER', 'SLASHER', 'POA_DEFENDER', 'THREE_AND_D_WING'],
  SF: ['THREE_AND_D_WING', 'SLASHER', 'POINT_FORWARD', 'CONNECTOR', 'MOVEMENT_SHOOTER'],
  PF: ['STRETCH_BIG', 'SWITCHABLE_BIG', 'POINT_FORWARD', 'REBOUNDING_BIG', 'POST_SCORER'],
  C: ['RIM_PROTECTOR', 'RIM_RUNNER', 'STRETCH_BIG', 'POINT_CENTER', 'POST_SCORER', 'REBOUNDING_BIG'],
};

/** Size-driven offsets applied before archetype shaping (internal points). */
const POSITION_PROFILE: Readonly<Record<Position, Partial<Record<AttributeKey, number>>>> = {
  PG: { speed: 8, acceleration: 8, ballHandling: 10, playmaking: 8, postScoring: -12, rimProtection: -14, interiorDefense: -10, offRebounding: -10, defRebounding: -8, strength: -6, screenSetting: -8 },
  SG: { speed: 5, acceleration: 5, ballHandling: 4, catchShoot3: 4, pullUp3: 3, postScoring: -8, rimProtection: -10, interiorDefense: -7, offRebounding: -7, screenSetting: -5 },
  SF: { lateralQuickness: 2, perimeterContest: 3, postScoring: -3, rimProtection: -4 },
  PF: { strength: 6, offRebounding: 6, defRebounding: 7, interiorDefense: 5, rimProtection: 3, postScoring: 4, speed: -4, ballHandling: -6, playmaking: -4, pullUp3: -6 },
  C: { strength: 10, offRebounding: 12, defRebounding: 12, interiorDefense: 10, rimProtection: 10, postScoring: 6, screenSetting: 10, speed: -8, acceleration: -6, ballHandling: -12, playmaking: -6, pullUp3: -12, catchShoot3: -8, perimeterContest: -6 },
};

interface PathwayDef {
  pathway: ProspectPathway;
  weight: number;
  /** Age at the draft, inclusive range. */
  ages: readonly [number, number];
  /** Media estimate noise (OVR points): wider for thinner public evidence. */
  mediaSd: number;
}

const PATHWAYS: readonly PathwayDef[] = [
  { pathway: 'NCAA', weight: 0.68, ages: [19, 23], mediaSd: 2.5 },
  { pathway: 'INTERNATIONAL_PRO', weight: 0.16, ages: [19, 22], mediaSd: 4 },
  { pathway: 'PRO_PATHWAY', weight: 0.08, ages: [19, 20], mediaSd: 3.5 },
  { pathway: 'JUCO', weight: 0.04, ages: [20, 23], mediaSd: 4.5 },
  { pathway: 'OTHER', weight: 0.04, ages: [19, 23], mediaSd: 5 },
];

/** Public estimate width (± OVR points) by pathway and age; younger and less-seen prospects are fuzzier. */
export function estimateSpread(pathway: ProspectPathway, age: number): number {
  const def = PATHWAYS.find((p) => p.pathway === pathway);
  const base = def ? Math.round(def.mediaSd) : 4;
  return base + (age <= 19 ? 2 : age === 20 ? 1 : 0);
}

const NCAA_CLASS_BY_AGE: Readonly<Record<number, ClassYear>> = { 19: 'FR', 20: 'SO', 21: 'JR', 22: 'SR', 23: 'GRAD' };

// ── Names (generated, never real biography) ──

const US_FIRST = ['Jalen', 'Marcus', 'Darius', 'Tyrese', 'Cameron', 'Isaiah', 'Elijah', 'Jordan', 'Malik', 'Andre', 'Devin', 'Trey', 'Xavier', 'Caleb', 'Damon', 'Terrance', 'Quentin', 'Rashad', 'Corey', 'Brandon', 'Miles', 'Julian', 'Kendall', 'Nolan', 'Owen', 'Grant', 'Tristan', 'Desmond', 'Jaylen', 'Amari'];
const US_LAST = ['Whitfield', 'Holloway', 'Brantley', 'Mercer', 'Calloway', 'Prescott', 'Lindsey', 'Garrison', 'Ashford', 'Pruitt', 'Langston', 'Harlow', 'Kincaid', 'Rutledge', 'Sutton', 'Fairley', 'Dorsey', 'McCrary', 'Ellison', 'Vance', 'Thornton', 'Bledsoe', 'Haywood', 'Winslow', 'Stroud', 'Gaines', 'Merriweather', 'Coleman', 'Tate', 'Rhodes'];

const INTL: readonly { code: string; first: readonly string[]; last: readonly string[] }[] = [
  { code: 'FRA', first: ['Mathis', 'Noah', 'Théo', 'Ilian', 'Rayan', 'Bastien'], last: ['Lefèvre', 'Moreau', 'Garnier', 'Bonnet', 'Rousseau', 'Faure'] },
  { code: 'SRB', first: ['Nikola', 'Stefan', 'Luka', 'Filip', 'Marko', 'Vuk'], last: ['Petrović', 'Ilić', 'Stanković', 'Kovačević', 'Marić', 'Đorđević'] },
  { code: 'ESP', first: ['Pablo', 'Hugo', 'Álvaro', 'Mario', 'Izan', 'Daniel'], last: ['Navarro', 'Ortega', 'Serrano', 'Molina', 'Castillo', 'Romero'] },
  { code: 'AUS', first: ['Lachlan', 'Cooper', 'Jett', 'Riley', 'Hamish', 'Bailey'], last: ['Fletcher', 'Kerr', 'Whitlock', 'Brennan', 'Doyle', 'Hartley'] },
  { code: 'DEU', first: ['Jonas', 'Lukas', 'Moritz', 'Elias', 'Felix', 'Niklas'], last: ['Becker', 'Hoffmann', 'Krüger', 'Lehmann', 'Brandt', 'Vogel'] },
  { code: 'NGA', first: ['Chidi', 'Emeka', 'Tobi', 'Kelechi', 'Ifeanyi', 'Segun'], last: ['Okafor', 'Adeyemi', 'Nwosu', 'Balogun', 'Eze', 'Okonkwo'] },
  { code: 'CAN', first: ['Liam', 'Ethan', 'Bennett', 'Shai', 'Mason', 'Tyler'], last: ['Gagnon', 'Tremblay', 'Bouchard', 'Wright', 'MacLeod', 'Fraser'] },
  { code: 'LTU', first: ['Domantas', 'Matas', 'Rokas', 'Mantas', 'Lukas', 'Tadas'], last: ['Kazlauskas', 'Petrauskas', 'Jankūnas', 'Vaitkus', 'Butkus', 'Žukauskas'] },
];

// ── Ratings ──

/** Standard-normal CDF (Abramowitz–Stegun 26.2.17); deterministic, no randomness. */
function normalCdf(z: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989422804014327 * Math.exp((-z * z) / 2);
  const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return z >= 0 ? 1 - p : p;
}

/** Fixed reference for potential percentiles so a prospect's percentile never depends on class size. */
const POTENTIAL_REFERENCE = { mean: 68, sd: 8 };

function buildRatings(rng: Rng, position: Position, archetype: Exclude<Archetype, 'TWEENER'>, level: number): Record<AttributeKey, number> {
  const weights = ARCHETYPE_DEFS[archetype].weights;
  const profile = POSITION_PROFILE[position];
  const out = {} as Record<AttributeKey, number>;
  for (const key of ATTRIBUTE_KEYS) {
    const group = ATTRIBUTE_GROUP_OF[key];
    // Young players: athletic tools run ahead of skill; IQ/mental traits lag most.
    const groupOffset = group === 'ATHLETIC' ? 4 : group === 'IQ_MENTAL' ? -6 : -2;
    const archetypeBoost = (weights[key] ?? 0) * 55;
    const raw = level + groupOffset + (profile[key] ?? 0) + archetypeBoost + rng.nextNormal(0, 7);
    out[key] = Math.round(clamp(raw, 5, 95));
  }
  return out;
}

/** Grow each attribute by an age-scaled amount (internal scale). IQ and skill grow fastest, athleticism least. */
function peakAttributes(ratings: Readonly<Record<AttributeKey, number>>, age: number, growth: number): Record<AttributeKey, number> {
  const years = clamp(27 - age, 2, 8);
  const peak = {} as Record<AttributeKey, number>;
  for (const key of ATTRIBUTE_KEYS) {
    const group = ATTRIBUTE_GROUP_OF[key];
    const rate = group === 'IQ_MENTAL' ? 1.8 : group === 'SKILL' ? 1.5 : 0.7;
    peak[key] = clamp(ratings[key] + years * rate * growth, 0, 100);
  }
  return peak;
}

/** Hidden ceiling: the engine OVR of the grown attributes. */
function peakOverall(ratings: Record<AttributeKey, number>, age: number, growth: number): number {
  return overallRating(peakAttributes(ratings, age, growth) as Attributes);
}

/**
 * Per-attribute ceilings for a drafted prospect, derived only from the persisted hidden row: the growth
 * factor is solved (bisection, deterministic) so the ceiling's engine OVR lands on `potentialPeak`.
 * Every ceiling is at least the current value.
 */
export function potentialAttributes(ratings: Readonly<Record<AttributeKey, number>>, age: number, potentialPeak: number): Record<AttributeKey, number> {
  let lo = 0;
  let hi = 3;
  for (let i = 0; i < 30; i++) {
    const mid = (lo + hi) / 2;
    if (overallRating(peakAttributes(ratings, age, mid) as Attributes) < potentialPeak) lo = mid;
    else hi = mid;
  }
  const peak = peakAttributes(ratings, age, hi);
  const out = {} as Record<AttributeKey, number>;
  for (const key of ATTRIBUTE_KEYS) out[key] = Math.max(ratings[key], Math.round(peak[key]));
  return out;
}

/** Share of generated classes that contain a generational (96-99 peak) prospect. */
const GENERATIONAL_CLASS_RATE = 0.4;

export function generateProspect(saveSeed: number, year: number, index: number, meta: GeneratedClassMeta): GeneratedProspect {
  const seed = deriveSeed(saveSeed, 'draft-class', year, 'prospect', index);
  const rng = new Rng(seed);

  const pathwayDef = PATHWAYS[rng.weightedIndex(PATHWAYS.map((p) => p.weight))]!;
  const age = rng.nextInt(pathwayDef.ages[0], pathwayDef.ages[1]);
  const position = POSITION_WEIGHTS[rng.weightedIndex(POSITION_WEIGHTS.map(([, w]) => w))]![0];
  const archetype = pick(rng, ARCHETYPES_BY_POSITION[position]);

  // Talent: star slots draw from the upper tail; class strength shifts everybody.
  const star = index < meta.starSlots;
  // Generational talent: ~4 in 10 classes carry one true superstar (separate stream, so no other draw moves).
  const gen = new Rng(deriveSeed(saveSeed, 'draft-class', year, 'generational'));
  const generational = index === 0 && gen.nextFloat() < GENERATIONAL_CLASS_RATE;
  const generationalPeak = 96 + gen.nextFloat() * 3.5;
  const talentZ = generational ? 3 + Math.abs(rng.nextNormal(0, 0.3)) : star ? 1.6 + Math.abs(rng.nextNormal(0, 0.6)) * (0.6 + meta.topHeaviness) : rng.nextNormal(0, 1);
  // Older prospects are more finished now; younger ones carry more growth.
  // Calibrated on the engine's OVR map: a first-round intake must replace League
  // rotation talent, rather than entering around 60 OVR with a sub-80 ceiling.
  const level = 43.5 + talentZ * 4.5 + meta.classStrength * 2 + (age - 19) * 1.5;
  const trueRatings = buildRatings(rng, position, archetype, level);

  const developmentShape = (['EARLY', 'NORMAL', 'LATE'] as const)[rng.weightedIndex([0.25, 0.55, 0.2])]!;
  const developmentVariance = round3(clamp(rng.nextFloat() * 0.6 + 0.2, 0, 1));
  const injuryProneness = round3(clamp(rng.nextNormal(0.35, 0.15), 0, 1));
  const growth = clamp(1 + talentZ * 0.15 + rng.nextNormal(0, 0.25) + (developmentShape === 'LATE' ? 0.1 : 0), 0.3, 2);
  const currentOverall = overallRating(trueRatings as Attributes);
  // Ordinary ceilings compress above 86 so 90+ peaks stay rare; only generational prospects reach 96-99.
  const rawPeak = peakOverall(trueRatings, age, growth);
  const potentialPeak = clamp(Math.max(currentOverall, generational ? generationalPeak : rawPeak > 86 ? 86 + (rawPeak - 86) * 0.45 : rawPeak), 35, 99);
  const potentialPercentile = round3(clamp(normalCdf((potentialPeak - POTENTIAL_REFERENCE.mean) / POTENTIAL_REFERENCE.sd), 0, 1));

  // Media view: a noisy estimate of current OVR plus a noisier read of upside.
  const estimatedOverall = Math.round(clamp(currentOverall + rng.nextNormal(0, pathwayDef.mediaSd), 0, 99));
  const upsideRead = (potentialPeak - currentOverall) * (0.6 + meta.mediaHype * 0.2) + rng.nextNormal(0, 3);
  const value = round1(estimatedOverall + upsideRead);

  let firstName: string;
  let lastName: string;
  let nationality: string[];
  if (pathwayDef.pathway === 'INTERNATIONAL_PRO' || (pathwayDef.pathway === 'PRO_PATHWAY' && rng.chance(0.3))) {
    const country = pick(rng, INTL);
    firstName = pick(rng, country.first);
    lastName = pick(rng, country.last);
    nationality = [country.code];
  } else {
    firstName = pick(rng, US_FIRST);
    lastName = pick(rng, US_LAST);
    nationality = ['USA'];
  }

  // Birth date: exactly `age` years old on June 30 of the draft year (the board's age reference).
  const month = rng.nextInt(1, 12);
  const day = rng.nextInt(1, 28);
  const bornAfterDraft = month > 6;
  const birthYear = year - age - (bornAfterDraft ? 1 : 0);
  const birthDate = `${birthYear}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

  const classYear: ClassYear =
    pathwayDef.pathway === 'NCAA' ? NCAA_CLASS_BY_AGE[age] ?? 'GRAD' : pathwayDef.pathway === 'JUCO' ? 'SO' : 'NA';

  return {
    index,
    id: prospectId(saveSeed, year, index),
    firstName,
    lastName,
    birthDate,
    nationality,
    position,
    archetype,
    pathway: pathwayDef.pathway,
    classYear,
    seed,
    hidden: { trueRatings, potentialPeak, potentialPercentile, developmentVariance, developmentShape, injuryProneness },
    media: { estimatedOverall, value },
  };
}

export function generateClass(saveSeed: number, year: number, size: number): { meta: GeneratedClassMeta; prospects: GeneratedProspect[] } {
  const meta = generateClassMeta(saveSeed, year);
  const prospects = Array.from({ length: size }, (_, i) => generateProspect(saveSeed, year, i, meta));
  return { meta, prospects };
}

/** Whole years between an ISO birth date and a reference ISO date. */
export function ageOn(birthDate: string, on: string): number {
  const [by, bm, bd] = birthDate.split('-').map(Number) as [number, number, number];
  const [y, m, d] = on.split('-').map(Number) as [number, number, number];
  return y - by - (m < bm || (m === bm && d < bd) ? 1 : 0);
}

// ── Persistence rows ──

type PersonInsert = typeof person.$inferInsert;
type ProspectInsert = typeof prospect.$inferInsert;
type HiddenInsert = typeof prospectHidden.$inferInsert;
type ClassInsert = typeof draftClass.$inferInsert;
type BoardEntry = (typeof bigBoard.$inferInsert)['entries'][number];

export interface GeneratedDraftClassRows {
  header: ClassInsert;
  people: PersonInsert[];
  prospects: ProspectInsert[];
  hidden: HiddenInsert[];
  /** Media board (team_id null); the caller stamps its date. */
  board: { id: string; teamId: null; draftYear: number; entries: BoardEntry[] };
}

/** Media tier by board rank: 1 = lottery talk … 5 = undrafted range. */
function mediaTier(rank: number): number {
  return rank <= 5 ? 1 : rank <= 14 ? 2 : rank <= 30 ? 3 : rank <= 60 ? 4 : 5;
}

/**
 * Row-shaped class for the service to insert atomically. The size is recorded in the header version so
 * an integrity read can tell a complete class from a partially written one.
 */
export function generateDraftClass(saveSeed: number, year: number, size: number): GeneratedDraftClassRows {
  const { meta, prospects } = generateClass(saveSeed, year, size);
  const ranked = [...prospects].sort((a, b) => b.media.value - a.media.value || a.index - b.index);
  return {
    header: { year, ...meta, percentileToRatingMapVersion: `${GENERATOR_VERSION}/${size}` },
    people: prospects.map((p) => ({
      id: p.id,
      firstName: p.firstName,
      lastName: p.lastName,
      birthDate: p.birthDate,
      birthplace: null,
      hometown: null,
      nationality: p.nationality,
      kind: 'PROSPECT',
      externalId: null,
      dataQuality: { firstName: 'GENERATED', lastName: 'GENERATED', birthDate: 'GENERATED', nationality: 'GENERATED' },
    })),
    prospects: prospects.map((p) => ({
      personId: p.id,
      position: p.position,
      archetype: p.archetype,
      pathway: p.pathway,
      classYear: p.classYear,
      schoolOrClubId: null,
      schoolOrClubName: null,
      tier: 'FULL',
      seed: p.seed,
      discoveredBy: [],
      declared: false,
      declarationDate: null,
      withdrawn: false,
      draftYearEligible: year,
      agentId: null,
    })),
    hidden: prospects.map((p) => ({ prospectId: p.id, ...p.hidden, personalityId: null })),
    board: {
      id: `media-board-${year}`,
      teamId: null,
      draftYear: year,
      entries: ranked.map((p, i) => ({ prospectId: p.id, rank: i + 1, score: p.media.estimatedOverall, tier: mediaTier(i + 1) })),
    },
  };
}
