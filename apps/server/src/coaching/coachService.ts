import { coachHeadshot } from './portraits.js';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { coach, coachProfile, person, staff, team, teamTactics, type SaveHandle } from '@nba/schema';
import { savedSettingsIfAny } from '../save/settingsMemo.js';
import { preparedRead } from '../save/preparedRead.js';
import type { CoachingIdentity } from './ecosystemTypes.js';
import { OFFENSIVE_SYSTEMS, type OffensiveSystem } from '@nba/schema/enums';
import { deriveSeed, Rng } from '@nba/core';
import type { PlayerSimView, TeamSnapshot, TeamTactics } from '@nba/engine';
import { ensureFranchiseStaff, headCoachStaffId } from '../franchise/staffService.js';
import { engineTactics, loadTactics, TEMPO_VALUE, SHOT_PROFILE_BIAS, type GamePlanTactics } from '../save/gamePlan.js';
import { calculateSchemeFit } from './schemeFit.js';
import { calculateStaffSynergy } from './staffSynergy.js';
import { REAL_COACH_RATINGS } from './realCoachRatings.js';
import type { CoachProfileDto, SchemeFitResult, StaffSynergyResult } from './types.js';

const DEFAULT_TEAM_SCHEMES: Record<string, OffensiveSystem> = {
  BOS: 'FIVE_OUT_MOTION',
  GSW: 'PACE_AND_SPACE',
  DEN: 'POINT_FORWARD_HUB',
  DAL: 'HELIOCENTRIC_PNR',
  IND: 'PACE_AND_SPACE',
  MIA: 'GRIT_AND_GRIND',
  NYK: 'GRIT_AND_GRIND',
  OKC: 'SPREAD_PNR',
  SAC: 'READ_AND_REACT',
  LAL: 'SPREAD_PNR',
  MIL: 'SPREAD_PNR',
  CLE: 'SPREAD_PNR',
  PHX: 'ISO_BALL',
  MIN: 'GRIT_AND_GRIND',
  PHI: 'TRIANGLE',
};

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/**
 * Ensures coach and coach_profile rows exist for all 30 League teams.
 * Links 1:1 with the Head Coach staff entity.
 */
export function ensureCoachingProfiles(save: SaveHandle): void {
  ensureFranchiseStaff(save);

  const teams = save.db.select().from(team).all();
  const existingCoaches = new Set(
    save.db.select({ staffId: coach.staffId }).from(coach).all().map((c) => c.staffId)
  );
  const existingProfiles = new Set(save.db.select().from(coachProfile).all().map(p => p.staffId));

  for (const t of teams) {
    const staffId = headCoachStaffId(save, t.id);

    const rng = new Rng(deriveSeed(1001, 'coach', t.id));
    const preferredScheme = DEFAULT_TEAM_SCHEMES[t.id] ??
      OFFENSIVE_SYSTEMS[rng.nextInt(0, OFFENSIVE_SYSTEMS.length - 1)]!;

    // Real head coaches use the curated table; anyone else keeps the generated roll (same rng draws either way).
    const name = save.db.select({ f: person.firstName, l: person.lastName }).from(staff).innerJoin(person, eq(person.id, staff.personId)).where(eq(staff.id, staffId)).get();
    const real = name ? REAL_COACH_RATINGS[`${name.f} ${name.l}`] : undefined;
    const rolled = [rng.nextInt(68, 85), rng.nextInt(68, 85), rng.nextInt(65, 82), rng.nextInt(70, 88)] as const;
    const tacticalOffense = real?.offense ?? rolled[0];
    const tacticalDefense = real?.defense ?? rolled[1];
    const playerDevelopment = real?.development ?? rolled[2];
    const manManagement = real?.management ?? rolled[3];
    const analyticsAffinity = rng.nextInt(55, 85);

    if (!existingCoaches.has(staffId)) save.db.insert(coach).values({
      staffId,
      tacticalOffense,
      tacticalDefense,
      playerDevelopment,
      manManagement,
      preferredScheme,
      analyticsAffinity,
    }).run();

    if (!existingProfiles.has(staffId)) save.db.insert(coachProfile).values({
      staffId,
      rotationDepth: rng.nextInt(8, 10),
      staggerStars: true,
      foulTroublePolicy: 'STANDARD',
      timeoutAggressiveness: rng.nextInt(4, 8) / 10,
      hackAggressiveness: rng.nextInt(1, 4) / 10,
      preferredSystems: [preferredScheme, 'READ_AND_REACT'],
      adaptivity: real?.adaptivity ?? rng.nextInt(5, 8) / 10,
    }).run();
  }
}

/** Curated ratings for a real coach (realCoachRatings.ts), written once when the coaching ecosystem is created. */
export function applyRealCoachRating(save: SaveHandle, staffId: string, fullName: string): boolean {
  const real = REAL_COACH_RATINGS[fullName];
  if (!real) return false;
  save.db.update(coach).set({ tacticalOffense: real.offense, tacticalDefense: real.defense, playerDevelopment: real.development, manManagement: real.management }).where(eq(coach.staffId, staffId)).run();
  save.db.update(coachProfile).set({ adaptivity: real.adaptivity }).where(eq(coachProfile.staffId, staffId)).run();
  return true;
}

/**
 * Loads the head coach profile for a franchise.
 */
export function getCoachProfile(save: SaveHandle, teamId: string): CoachProfileDto {
  const staffId = headCoachStaffId(save, teamId);
  const coachRow = preparedRead(save, coach, 'WHERE staff_id=?').get(staffId);
  const profileRow = preparedRead(save, coachProfile, 'WHERE staff_id=?').get(staffId);
  const staffMember = preparedRead(save, person, 'WHERE id=(SELECT person_id FROM staff WHERE id=?)').get(staffId);

  const headCoachName = staffMember
    ? `${staffMember.firstName} ${staffMember.lastName}`
    : `Coach ${teamId}`;

  const preferredScheme = (coachRow?.preferredScheme as OffensiveSystem) ?? 'READ_AND_REACT';

  const identity = (savedSettingsIfAny(save)?.coachingEcosystem as { profiles?: Record<string, CoachingIdentity> } | undefined)?.profiles?.[staffId];
  return {
    staffId,
    teamId,
    headCoachName,
    headshotUrl: identity?.headshotUrl ?? coachHeadshot(headCoachName),
    playerId: identity?.playerId,
    tacticalOffense: coachRow?.tacticalOffense ?? 75,
    tacticalDefense: coachRow?.tacticalDefense ?? 75,
    playerDevelopment: coachRow?.playerDevelopment ?? 72,
    manManagement: coachRow?.manManagement ?? 75,
    preferredScheme,
    analyticsAffinity: coachRow?.analyticsAffinity ?? 65,
    rotationDepth: profileRow?.rotationDepth ?? 9,
    staggerStars: profileRow?.staggerStars ?? true,
    foulTroublePolicy: profileRow?.foulTroublePolicy ?? 'STANDARD',
    timeoutAggressiveness: profileRow?.timeoutAggressiveness ?? 0.5,
    hackAggressiveness: profileRow?.hackAggressiveness ?? 0.2,
    preferredSystems: (profileRow?.preferredSystems as OffensiveSystem[]) ?? [preferredScheme],
    adaptivity: profileRow?.adaptivity ?? 0.6,
  };
}

/**
 * Updates a coach's preferred offensive scheme.
 */
export function updateCoachScheme(save: SaveHandle, teamId: string, scheme: OffensiveSystem): void {
  ensureCoachingProfiles(save);
  const staffId = headCoachStaffId(save, teamId);

  save.db.update(coach).set({ preferredScheme: scheme }).where(eq(coach.staffId, staffId)).run();

  const current = save.db.select().from(coachProfile).where(eq(coachProfile.staffId, staffId)).get();
  if (current) {
    const systems = Array.from(new Set([scheme, ...(current.preferredSystems as OffensiveSystem[])]));
    save.db.update(coachProfile).set({ preferredSystems: systems }).where(eq(coachProfile.staffId, staffId)).run();
  }
}

/**
 * Resolves the effective engine tactics combining standing user settings,
 * coach offensive scheme adaptation, and coaching staff synergy.
 */
export function coachSchemeFriction(preferred: readonly OffensiveSystem[], chosen: OffensiveSystem, identity?: Pick<CoachingIdentity, 'ego' | 'adaptable'>): { factor: number; reason: string } {
  if (!identity) return { factor: 1, reason: 'No saved ego/adaptability profile; no scheme-friction adjustment applied.' };
  if (identity.adaptable || preferred.includes(chosen) || identity.ego < 70) return { factor: 1, reason: identity.adaptable ? 'Adaptable: no scheme friction.' : 'The chosen scheme causes no high-ego philosophy conflict.' };
  const factor = Math.max(0.8, Math.min(1, 1 - 0.2 * (identity.ego - 69) / 31));
  return { factor, reason: `Forced-scheme friction: positive staff tactical synergy is reduced by ${Math.round((1-factor)*100)}%; your coach’s core philosophy is unchanged.` };
}

export function getEffectiveTactics(
  save: SaveHandle,
  teamId: string,
  players: readonly PlayerSimView[],
  rotation?: TeamSnapshot['rotation'],
  standing?: GamePlanTactics,
): {
  tactics: TeamTactics;
  schemeFit: SchemeFitResult;
  synergy: StaffSynergyResult;
} {
  const coachProf = getCoachProfile(save, teamId);
  const baseTactics = standing ?? loadTactics(save, teamId);
  const chosen = baseTactics.offensiveScheme ?? coachProf.preferredScheme;
  const schemeFit = calculateSchemeFit(players, chosen, rotation);
  const synergy = calculateStaffSynergy(save, teamId);
  const identity = (savedSettingsIfAny(save)?.coachingEcosystem as { profiles?: Record<string, CoachingIdentity> } | undefined)?.profiles?.[coachProf.staffId];
  const friction = coachSchemeFriction([coachProf.preferredScheme, ...coachProf.preferredSystems], chosen, identity);
  synergy.notes.push(friction.reason);

  // Base tempo from user/standing settings (0.9 to 1.1)
  const baseTempo = TEMPO_VALUE[baseTactics.tempo];
  // Base 3PT bias from user/standing settings (-0.12 to +0.12)
  const baseThreeBias = baseTactics.shotProfile * SHOT_PROFILE_BIAS;

  // Synergy adjustment: high offensive synergy mitigates scheme deficits
  const rawSynergy = (synergy.overallSynergy - 70) * 0.0005;
  const synergyDampener = rawSynergy > 0 ? rawSynergy * friction.factor : rawSynergy;

  // Bounded engine tactics
  const resolvedTempo = clamp(
    Math.round((baseTempo + schemeFit.tempoModifier) * 1000) / 1000,
    0.85,
    1.15,
  );

  const resolvedThreeBias = clamp(
    Math.round((baseThreeBias + schemeFit.threePointModifier + synergyDampener) * 1000) / 1000,
    -0.20,
    0.20,
  );

  return {
    tactics: {
      // Saved PnR hunt/coverage and clutch policies (Phase 9) pass through unchanged.
      ...engineTactics(baseTactics),
      tempo: resolvedTempo,
      threePointBias: resolvedThreeBias,
    },
    schemeFit,
    synergy,
  };
}
