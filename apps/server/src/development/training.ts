import { deriveSeed, Rng } from '@nba/core';
import { COACH_PERK_EFFECTS, perkValue, type CoachPerkTier } from '@nba/engine';
import {
  athleticFactor, badgeOf, badgeProgress, focusedGrowth, isTrainingProgram, MENTOR_KEYS, programKeys, programSpecialist,
  SKILL_PROGRAMS, TARGETED_TRAINING_BASELINE_FACTOR, TRAINING_SLOTS_PER_TEAM, TRAINING_WEEKLY_MAX_GAIN, TRAINING_WEEKLY_SHARE, trainingAgeFactor, trainingMinutesFactor,
  type AttrValues, type TrainingProgram,
} from '@nba/dev';
import { saveMeta, season, staff, type SaveHandle } from '@nba/schema';
import { ATTRIBUTE_GROUP_OF } from '@nba/schema/enums';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { DevelopmentError, programPlayers } from './programs.js';
import { developmentSettings, writeDevelopmentSettings, type ShotDoctorBaseline, type TrainingAssignment, type TrainingRecord } from './store.js';
import { savedMetaColumns } from '../save/settingsMemo.js';

/**
 * P10-9 targeted training on a save. The user assigns programs (capacity TRAINING_SLOTS_PER_TEAM);
 * the weekly in-season development tick applies one week of each, after progressTick and mentorship.
 *
 * No double counting: minutes enter once through `effectiveMpg` (Development League included); a mentee's
 * IQ/mental keys are left to his mentor; coach quality enters only through `focusedGrowth`'s coach
 * term. Work ethic is not modeled in the schema yet, so the neutral 50 applies to everyone.
 */
const GENERAL_DEV_ROLES = ['PLAYER_DEV_COACH', 'LEAD_ASSISTANT'] as const;
const BASELINE_COACH = 50;
export { TARGETED_TRAINING_BASELINE_FACTOR };
export interface CpuTrainingCandidate { id: string; teamId: string; age: number | null; current: AttrValues; potential: AttrValues }
type EffectiveAssignment = { teamId: string } & TrainingAssignment;

/** Deterministic skill-archetype matching; preserve an eligible cohort rather than changing it weekly. */
export function autoCpuTrainingPlans(players: readonly CpuTrainingCandidate[], userTeamId: string | null, previous: ReadonlyMap<string, EffectiveAssignment> = new Map()): Map<string, { teamId: string; program: TrainingProgram }> {
  const out = new Map<string, { teamId: string; program: TrainingProgram }>(), counts = new Map<string, number>();
  const eligible = players.filter(p => p.teamId !== userTeamId && p.age !== null && p.age >= 0 && p.age <= 23)
    .sort((a,b) => a.teamId.localeCompare(b.teamId) || Number(previous.get(b.id)?.teamId === b.teamId) - Number(previous.get(a.id)?.teamId === a.teamId) || a.age! - b.age! || a.id.localeCompare(b.id));
  for (const p of eligible) {
    if ((counts.get(p.teamId) ?? 0) >= TRAINING_SLOTS_PER_TEAM) continue;
    const trainable = (program: TrainingProgram) => programKeys(program).some(k => (p.potential[k] ?? p.current[k] ?? 50) > (p.current[k] ?? 50));
    const prior = previous.get(p.id);
    const program = prior?.teamId === p.teamId && trainable(prior.program) ? prior.program : [...SKILL_PROGRAMS].filter(trainable).sort((a,b) => {
      const strength = (v: TrainingProgram) => programKeys(v).reduce((n,k) => n + (p.current[k] ?? 50), 0) / programKeys(v).length;
      return strength(b) - strength(a) || a.localeCompare(b);
    })[0];
    if (!program) continue;
    out.set(p.id, { teamId: p.teamId, program }); counts.set(p.teamId, (counts.get(p.teamId) ?? 0) + 1);
  }
  return out;
}

/** Weekly writer: user assignments survive intact; CPU assignments follow the actual roster and age. */
export function ensureCpuTrainingPlans(save: SaveHandle, s: number, date: string, players: readonly CpuTrainingCandidate[]): Map<string, EffectiveAssignment> {
  const userTeamId = savedMetaColumns(save).userTeamId, previous = trainingAssignments(save, s);
  const cpu = autoCpuTrainingPlans(players, userTeamId, previous);
  const next: Record<string, Record<string, TrainingAssignment>> = {};
  for (const [id, a] of previous) if (a.teamId === userTeamId) (next[a.teamId] ??= {})[id] = { program: a.program, since: a.since };
  for (const [id, a] of cpu) {
    const prev = previous.get(id);
    (next[a.teamId] ??= {})[id] = { program: a.program, since: prev?.teamId === a.teamId && prev.program === a.program ? prev.since : date };
  }
  const before = developmentSettings(save).training?.[s] ?? {};
  if (JSON.stringify(before) !== JSON.stringify(next)) writeDevelopmentSettings(save, dev => ({ ...dev, training: { ...dev.training, [s]: next } }));
  return new Map(Object.entries(next).flatMap(([teamId, rows]) => Object.entries(rows).map(([id,a]) => [id, { teamId, ...a }] as const)));
}

/** Best `developer` rating among the player-development staff and the program's specialist coach. */
export function trainingCoachRating(save: SaveHandle, teamId: string, program: TrainingProgram): number {
  const specialist = programSpecialist(program);
  const roles = specialist ? [...GENERAL_DEV_ROLES, specialist] : [...GENERAL_DEV_ROLES];
  const ratings = save.db.select().from(staff).where(and(eq(staff.teamId, teamId), inArray(staff.role, roles))).all()
    .map((r) => r.ratings.developer).filter((v): v is number => typeof v === 'number');
  return ratings.length ? Math.max(...ratings) : BASELINE_COACH;
}

function currentSeason(save: SaveHandle): number {
  return save.db.select().from(season).orderBy(asc(season.season)).all().at(-1)!.season;
}

/** Assignments in effect for season `s`, flattened to player → { teamId, program }. */
export function trainingAssignments(save: SaveHandle, s: number): Map<string, { teamId: string } & TrainingAssignment> {
  const out = new Map<string, { teamId: string } & TrainingAssignment>();
  for (const [teamId, rows] of Object.entries(developmentSettings(save).training?.[s] ?? {})) {
    for (const [pid, a] of Object.entries(rows)) out.set(pid, { teamId, ...a });
  }
  return out;
}

/** POST body { playerId, program | null }: assign, change or clear one user player's program. */
export function setTrainingProgram(save: SaveHandle, teamId: string, body: unknown): void {
  const b = (body ?? {}) as { playerId?: unknown; program?: unknown };
  save.sqlite.transaction(() => {
    const m = save.db.select().from(saveMeta).get()!;
    if (teamId !== m.userTeamId) throw new DevelopmentError(403, 'You can only set training programs for your own team');
    if (b.program !== null && !isTrainingProgram(b.program)) throw new DevelopmentError(400, `Unknown training program ${String(b.program)}`);
    const p = programPlayers(save, m.currentDate, teamId).find((x) => x.id === b.playerId);
    if (!p?.current) throw new DevelopmentError(400, `${String(b.playerId)} is not a rated player on this roster`);
    const s = currentSeason(save);
    writeDevelopmentSettings(save, (dev) => {
      const rows = { ...(dev.training?.[s]?.[teamId] ?? {}) };
      if (b.program === null) delete rows[p.id];
      else {
        if (!rows[p.id] && Object.keys(rows).length >= TRAINING_SLOTS_PER_TEAM) throw new DevelopmentError(409, `Only ${TRAINING_SLOTS_PER_TEAM} training programs at once`);
        rows[p.id] = { program: b.program as TrainingProgram, since: m.currentDate };
      }
      return { ...dev, training: { ...dev.training, [s]: { ...(dev.training?.[s] ?? {}), [teamId]: rows } } };
    });
  })();
}

export interface WeeklyTrainingInput {
  playerId: string; teamId: string; program: TrainingProgram; age: number; yos: number; mpg: number;
  mentored: boolean; coachRating: number; realization?: number; shotDoctorTier?: CoachPerkTier; shotDoctorBaseline?: ShotDoctorBaseline;
}

/**
 * One week of a program: pure on ratings (the caller writes them). Athletic keys at 27+ train at a
 * further ×0.25; a mentee skips the mentor's IQ/mental keys. Returns the grown ratings.
 */
export function weeklyTrainingGrowth(cur: AttrValues, pot: AttrValues, input: WeeklyTrainingInput, saveSeed: number, date: string, progressionRate = 1): AttrValues {
  // GAME Shot Doctor: +1/2/3 to two first-exposure potential targets, capped at 100. Natural potential
  // growth retains precedence; the lifelong baseline prevents offseason floors/coaching changes stacking it.
  const bonus = input.program === 'CATCH_SHOOT_3' && input.shotDoctorTier
    ? perkValue({ SHOT_DOCTOR: input.shotDoctorTier }, 'SHOT_DOCTOR', COACH_PERK_EFFECTS.shotDoctorCeiling, 0) : 0;
  const baseline = input.shotDoctorBaseline ?? pot;
  const target = bonus ? { ...pot, catchShoot3: Math.min(100, Math.max(pot.catchShoot3, baseline.catchShoot3 + bonus)),
    freeThrow: Math.min(100, Math.max(pot.freeThrow, baseline.freeThrow + bonus)) } : pot;
  const keys = programKeys(input.program).filter((k) => !(input.mentored && MENTOR_KEYS.includes(k)));
  const share = TRAINING_WEEKLY_SHARE * trainingAgeFactor(input.age, input.yos) * trainingMinutesFactor(input.mpg) * progressionRate;
  const rng = new Rng(deriveSeed(saveSeed, 'training-week', date, input.playerId));
  let next = cur;
  for (const athletic of [false, true]) {
    const group = keys.filter((k) => (ATTRIBUTE_GROUP_OF[k] === 'ATHLETIC') === athletic);
    if (!group.length) continue;
    const f = athletic ? athleticFactor(group[0]!, input.age) : 1;
    next = focusedGrowth(next, target, group, { age: input.age, share: share * f, maxGain: TRAINING_WEEKLY_MAX_GAIN, devStaffRating: input.coachRating,
      ...(input.realization === undefined ? {} : { realization: input.realization }) }, rng).current;
  }
  return next;
}

/** Ledger update after a week's ratings are written (same transaction as the tick). */
export function recordTrainingWeek(save: SaveHandle, s: number, date: string, rows: { playerId: string; program: TrainingProgram; points: number; after: AttrValues }[]): void {
  if (!rows.length) return;
  writeDevelopmentSettings(save, (dev) => {
    const log = { ...(dev.trainingLog?.[s] ?? {}) };
    for (const r of rows) {
      const prev = log[r.playerId];
      if (prev?.lastTick === date) continue;
      const same = prev?.program === r.program;
      const badge = badgeOf(r.program);
      const unlocked = same && prev?.unlockedOn ? prev.unlockedOn : badge && badgeProgress(badge, r.after).met ? date : undefined;
      const rec: TrainingRecord = { program: r.program, weeks: (same ? prev!.weeks : 0) + 1, points: (same ? prev!.points : 0) + r.points, lastTick: date,
        ...(unlocked ? { unlockedOn: unlocked } : {}) };
      log[r.playerId] = rec;
    }
    return { ...dev, trainingLog: { ...dev.trainingLog, [s]: log } };
  });
}
