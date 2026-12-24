import { readFileSync } from 'node:fs';
import { Rng, deriveSeed } from '@nba/core';
import {
  CAMP_FOCUS_KEYS, CAMP_MAX_GAIN, CAMP_SHARE, developmentGrowthMultiplier, displayOverall, effectiveMpg, focusedGrowth, importedRealization, MENTOR_KEYS, MENTOR_MAX_GAIN,
  MENTOR_OFFSEASON_SHARE, MENTOR_WEEKLY_SHARE, mentorScale, offseasonPotential as currentOffseasonPotential, PRACTICE_EFFECTS, PRACTICE_LEVELS, progressTick as currentProgressTick,
  seasonMpgWithGLeague, WEEKS_PER_SEASON, type AttrValues, type PracticeLevel,
} from '@nba/dev';
import { overallRating, type Attributes } from '@nba/engine';
import type { LeagueFile } from '@nba/league-import';
import { player } from '@nba/schema';
import { DEFAULT_LEAGUE } from '../paths.js';
import { ROTATION_MINUTES } from '../save/exhibition.js';
import { autoCpuTrainingPlans, TARGETED_TRAINING_BASELINE_FACTOR, weeklyTrainingGrowth } from './training.js';
import { trainingPerkSpeed } from '../coaching/progression.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { defaultCampPicks, defaultMentorPairs, programPlayers, type ProgramPlayer } from './programs.js';

/**
 * Long-term talent driver (test harness only, not game rules; ROADMAP Phase 6, ruling C5). A light
 * deterministic loop over the real league's rostered players using the same @nba/dev functions as the
 * season loop and the yearly step: 25 weekly ticks with minutes by rotation rank, the offseason potential
 * drift and the 55% tick, then (programs on) the CPU-default camps and mentorships, every two-way on G
 * League assignment and the 30 teams split evenly across LIGHT / NORMAL / HEAVY practice.
 *
 * There is no draft or free agency, so the population is kept stationary with ~12% yearly turnover:
 * everyone 35+ retires, then the lowest-rated players aged 24+ leave until 12% have gone.
 *
 * Replacement rule (`replacement`):
 * - `matched` (default, C5): each departing player is replaced by a copy of one of the five starting
 *   players aged 23 or under whose OVR is nearest his, in that player's starting state. The slot is
 *   refilled at its own level by a young player, so turnover itself neither adds nor removes talent and
 *   any drift is development's. Control: with growth switched off the league only declines.
 * - `phase6` (the Phase 6 driver): a copy of a random starting player aged 21 or under. That rule moves
 *   the tiers on its own, with no development at all: cut 60s are refilled with 74.6-average lottery
 *   youngsters (70+ count +11% in one season), every 35+ star retires (90+ count −55%), and real stars
 *   are cloned over and over (several Cooper Flaggs). It cannot measure flatness and is kept for the record.
 */

export const SEASONS = 12;
export const TIERS = [90, 80, 70] as const;
export const BANDS = [[18, 21], [22, 24], [25, 27], [28, 30], [31, 33], [34, 45]] as const;
const TURNOVER = 0.12;

export interface Sim { id: string; teamId: string; slotType: string; age: number; yos: number; cur: AttrValues; pot: AttrValues; offset: number;
  shotDoctorBaseline?: { catchShoot3: number; freeThrow: number } }

export interface SeasonStats {
  mean: number; sd: number; n: number; top10: number;
  /** Players at or above each of TIERS (90+, 80+, 70+). */
  tiers: number[];
  /** Mean OVR per BANDS age band (null when empty). */
  bands: (number | null)[];
}

export interface DevFns {
  progressTick: typeof currentProgressTick;
  offseasonPotential: typeof currentOffseasonPotential;
}

export interface DriverOptions {
  programs: boolean;
  seed: number;
  /** Stress the combined training multipliers with Gold Rookie Accelerator and Shot Doctor. */
  goldCoachTraining?: boolean;
  /** Calibration isolation: false keeps Gold speed while disabling its ceiling bonus. */
  shotDoctorCeiling?: boolean;
  /** Ruling C5 calibration of imported potentials (default on). Off reproduces uncalibrated growth. */
  calibrated?: boolean;
  replacement?: 'matched' | 'phase6';
  follow?: readonly string[];
  /** Development functions (default: the current @nba/dev). The before/after report swaps in the pre-C5 ones. */
  dev?: DevFns;
}

export const ovr = (p: Sim) => Math.max(25, Math.min(99, Math.round(overallRating(p.cur as Attributes) + p.offset)));
export const potOvr = (p: Sim) => Math.round(overallRating(p.pot as Attributes) + p.offset);
const r1 = (v: number) => Math.round(v * 10) / 10;

export function stats(pop: readonly Sim[]): SeasonStats {
  const o = pop.map(ovr);
  const mean = o.reduce((s, v) => s + v, 0) / o.length;
  const sd = Math.sqrt(o.reduce((s, v) => s + (v - mean) ** 2, 0) / o.length);
  const top10 = [...o].sort((a, b) => b - a).slice(0, 10);
  const bands = BANDS.map(([lo, hi]) => {
    const g = pop.filter((p) => p.age >= lo && p.age <= hi).map(ovr);
    return g.length ? r1(g.reduce((s, v) => s + v, 0) / g.length) : null;
  });
  return {
    mean: Math.round(mean * 100) / 100, sd: Math.round(sd * 100) / 100, n: o.length,
    top10: r1(top10.reduce((s, v) => s + v, 0) / top10.length), tiers: TIERS.map((t) => o.filter((v) => v >= t).length), bands,
  };
}

/** The real league's rostered players on a fresh seed-41 save, in their starting state. */
export function startingLeague(): Sim[] {
  const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
  const save = createSaveFromLeague(':memory:', league, { name: 'inflation', saveSeed: 41, userTeamId: null as unknown as string });
  try {
    const offsets = new Map(save.db.select({ id: player.personId, o: player.overallOffset }).from(player).all().map((r) => [r.id, r.o ?? 0]));
    return programPlayers(save, '2026-11-01').filter((p) => p.current && p.potential && p.age !== null)
      .map((p) => ({ id: p.id, teamId: p.teamId, slotType: p.slotType, age: p.age!, yos: p.yos, cur: p.current!, pot: p.potential!, offset: offsets.get(p.id) ?? 0 }));
  } finally { save.close(); }
}

function asProgram(p: Sim): ProgramPlayer {
  return { id: p.id, name: p.id, teamId: p.teamId, slotType: p.slotType, age: p.age, yos: p.yos, injured: false, current: p.cur, potential: p.pot };
}

export function simulate(start: readonly Sim[], opts: DriverOptions) {
  const { programs, seed } = opts;
  const calibrated = opts.calibrated ?? true;
  const dev = opts.dev ?? { progressTick: currentProgressTick, offseasonPotential: currentOffseasonPotential };
  // Every driver player came from the league import, so all of them are calibrated (as the server does).
  const k = (p: Sim) => (calibrated ? importedRealization(p.age, displayOverall(p.cur, p.offset)) : undefined);
  const withK = <T extends object>(ctx: T, p: Sim): T => { const v = k(p); return v === undefined ? ctx : { ...ctx, realization: v }; };

  let pop: Sim[] = start.map((p) => ({ ...p, cur: { ...p.cur }, pot: { ...p.pot } }));
  const rookies = start.filter((p) => p.age <= 21);
  const fringe = start.filter((p) => p.age <= 23);
  const teams = [...new Set(start.map((p) => p.teamId))].sort();
  const practice = new Map<string, PracticeLevel>(teams.map((t, i) => [t, programs ? PRACTICE_LEVELS[i % 3]! : 'NORMAL']));
  const history = [stats(pop)];
  const arcs = new Map<string, { age: number; ovr: number }[]>();
  for (const id of opts.follow ?? []) { const p = start.find((s) => s.id === id)!; arcs.set(id, [{ age: p.age, ovr: ovr(p) }]); }
  let replaced = 0;
  for (let y = 0; y < SEASONS; y++) {
    // Minutes by rotation rank within each team (two-ways last).
    const mpg = new Map<string, number>();
    for (const t of teams) {
      const roster = pop.filter((p) => p.teamId === t).sort((a, b) => (a.slotType === 'TWO_WAY' ? 1 : 0) - (b.slotType === 'TWO_WAY' ? 1 : 0) || ovr(b) - ovr(a) || a.id.localeCompare(b.id));
      roster.forEach((p, i) => mpg.set(p.id, ROTATION_MINUTES[i] ?? 2));
    }
    const assigned = (p: Sim) => programs && p.slotType === 'TWO_WAY';
    // P10-2: in-season pairs (staff defaults) get the weekly half of the mentorship share.
    const weeklyMentor = new Map<string, number>();
    if (programs) for (const t of teams) {
      const roster = pop.filter((p) => p.teamId === t);
      for (const pair of defaultMentorPairs(roster.map(asProgram))) weeklyMentor.set(pair.menteeId, mentorScale(roster.find((p) => p.id === pair.mentorId)!.cur));
    }
    const targeted = programs ? autoCpuTrainingPlans(pop.map(p => ({ id: p.id, teamId: p.teamId, age: p.age, current: p.cur, potential: p.pot })), null) : new Map();
    for (const p of pop) {
      const rng = new Rng(deriveSeed(seed, 'inflation', y, p.id));
      const level = practice.get(p.teamId)!;
      for (let w = 0; w < WEEKS_PER_SEASON; w++) {
        // P10-1 growth context, as the server's weekly tick applies it (driver players are healthy).
        const growth = developmentGrowthMultiplier({ age: p.age, overall: ovr(p), assigned: assigned(p), healthy: true });
        const program = targeted.get(p.id)?.program;
        const ctx = withK({ age: p.age, share: 0.35 / 25 * (program ? TARGETED_TRAINING_BASELINE_FACTOR : 1), mpg: effectiveMpg(mpg.get(p.id)!, assigned(p)), practice: PRACTICE_EFFECTS[level].development }, p);
        p.cur = dev.progressTick(p.cur, p.pot, growth === 1 ? ctx : { ...ctx, growthMultiplier: growth }, rng).current;
        const scale = weeklyMentor.get(p.id);
        if (scale !== undefined) p.cur = focusedGrowth(p.cur, p.pot, MENTOR_KEYS, withK({ age: p.age, share: MENTOR_WEEKLY_SHARE * scale, maxGain: MENTOR_MAX_GAIN }, p), new Rng(deriveSeed(seed, 'mentor-week', y, w, p.id))).current;
        const doctor = opts.goldCoachTraining && opts.shotDoctorCeiling !== false && program === 'CATCH_SHOOT_3';
        if (doctor) p.shotDoctorBaseline ??= { catchShoot3: p.pot.catchShoot3, freeThrow: p.pot.freeThrow };
        if (program) p.cur = weeklyTrainingGrowth(p.cur, p.pot, withK({ playerId: p.id, teamId: p.teamId, program, age: p.age, yos: p.yos,
          mpg: effectiveMpg(mpg.get(p.id)!, assigned(p)), mentored: scale !== undefined, coachRating: 50,
          ...(doctor ? { shotDoctorTier: 3 as const, shotDoctorBaseline: p.shotDoctorBaseline! } : {}) }, p), seed, `${2026 + y}-week-${w}`,
          opts.goldCoachTraining ? trainingPerkSpeed({ ROOKIE_ACCELERATOR: 3, SHOT_DOCTOR: 3 }, p.age, program) : 1);
      }
      const m = mpg.get(p.id)!;
      p.pot = dev.offseasonPotential(p.cur, p.pot, { age: p.age, mpg: m }, rng).potential;
      p.cur = dev.progressTick(p.cur, p.pot, withK({ age: p.age, mpg: seasonMpgWithGLeague(m, assigned(p) ? WEEKS_PER_SEASON : 0), share: 0.55 }, p), rng).current;
    }
    if (programs) {
      for (const t of teams) {
        const roster = pop.filter((p) => p.teamId === t);
        const byId = new Map(roster.map((p) => [p.id, p]));
        const view = roster.map(asProgram);
        for (const c of defaultCampPicks(view)) {
          const p = byId.get(c.playerId)!;
          p.cur = focusedGrowth(p.cur, p.pot, CAMP_FOCUS_KEYS[c.focus], withK({ age: p.age, share: CAMP_SHARE, maxGain: CAMP_MAX_GAIN }, p), new Rng(deriveSeed(seed, 'camp', y, p.id))).current;
        }
        for (const pair of defaultMentorPairs(view)) {
          const mentee = byId.get(pair.menteeId)!;
          const scale = mentorScale(byId.get(pair.mentorId)!.cur);
          mentee.cur = focusedGrowth(mentee.cur, mentee.pot, MENTOR_KEYS, withK({ age: mentee.age, share: MENTOR_OFFSEASON_SHARE * scale, maxGain: MENTOR_MAX_GAIN }, mentee), new Rng(deriveSeed(seed, 'mentor', y, mentee.id))).current;
        }
      }
    }
    // Age a year; retire and replace (stationary population, ~12% yearly turnover).
    const rng = new Rng(deriveSeed(seed, 'replace', y));
    const aged = pop.map((p) => ({ ...p, age: p.age + 1, yos: p.yos + 1 }));
    for (const p of aged) arcs.get(p.id)?.push({ age: p.age, ovr: ovr(p) });
    const leaving = new Set(aged.filter((p) => p.age >= 35).map((p) => p.id));
    for (const p of aged.filter((x) => x.age >= 24 && !leaving.has(x.id)).sort((a, b) => ovr(a) - ovr(b) || a.id.localeCompare(b.id))) {
      if (leaving.size >= Math.round(TURNOVER * aged.length)) break;
      leaving.add(p.id);
    }
    pop = aged.map((p) => {
      if (!leaving.has(p.id)) return p;
      replaced++;
      let r: Sim;
      if ((opts.replacement ?? 'matched') === 'matched') {
        const level = ovr(p);
        const near = [...fringe].sort((a, b) => Math.abs(ovr(a) - level) - Math.abs(ovr(b) - level) || a.id.localeCompare(b.id)).slice(0, 5);
        r = near[rng.nextInt(0, near.length - 1)]!;
      } else {
        r = rookies[rng.nextInt(0, rookies.length - 1)]!;
      }
      return { ...r, id: `${r.id}~${y}~${p.id}`, teamId: p.teamId, slotType: p.slotType, cur: { ...r.cur }, pot: { ...r.pot } };
    });
    history.push(stats(pop));
  }
  return { history, replaced, arcs };
}
