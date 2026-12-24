import { eq } from 'drizzle-orm';
import { coach, person, staff, type SaveHandle } from '@nba/schema';
import type { StaffSynergyResult } from './types.js';

interface StaffRow {
  role: string;
  firstName: string;
  lastName: string;
  ratings: {
    tactician?: number;
    motivator?: number;
    developer?: number;
    medical?: number;
    scouting?: number;
    analytics?: number;
  };
  coachRatings?: {
    tacticalOffense: number;
    tacticalDefense: number;
    playerDevelopment: number;
    manManagement: number;
    analyticsAffinity?: number | null;
  } | null;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/**
 * Calculates coaching staff synergy and tactical complementarity across the front-line staff:
 * Head Coach, Lead Assistant, Player Development Coach, and Analytics Director.
 */
export function calculateStaffSynergy(save: SaveHandle, teamId: string): StaffSynergyResult {
  const staffMembers = save.db
    .select({
      id: staff.id,
      role: staff.role,
      firstName: person.firstName,
      lastName: person.lastName,
      ratings: staff.ratings,
    })
    .from(staff)
    .innerJoin(person, eq(person.id, staff.personId))
    .where(eq(staff.teamId, teamId))
    .all();

  const hcRow = staffMembers.find((s) => s.role === 'HEAD_COACH');
  const leadAsst = staffMembers.find((s) => s.role === 'LEAD_ASSISTANT');
  const devCoach = staffMembers.find((s) => s.role === 'PLAYER_DEV_COACH');
  const analyticsDir = staffMembers.find((s) => s.role === 'ANALYTICS_DIRECTOR');

  // Load HC coach record if present
  let hcCoach: {
    tacticalOffense: number;
    tacticalDefense: number;
    playerDevelopment: number;
    manManagement: number;
    analyticsAffinity: number;
  } | null = null;

  if (hcRow) {
    const coachRow = save.db
      .select()
      .from(coach)
      .where(eq(coach.staffId, hcRow.id))
      .get();

    if (coachRow) {
      hcCoach = {
        tacticalOffense: coachRow.tacticalOffense,
        tacticalDefense: coachRow.tacticalDefense,
        playerDevelopment: coachRow.playerDevelopment,
        manManagement: coachRow.manManagement,
        analyticsAffinity: coachRow.analyticsAffinity ?? 60,
      };
    }
  }

  // Fallback defaults if coach table not yet seeded
  const hcOffense = hcCoach?.tacticalOffense ?? (hcRow?.ratings?.tactician ?? 70);
  const hcDefense = hcCoach?.tacticalDefense ?? (hcRow?.ratings?.tactician ?? 70);
  const hcDev = hcCoach?.playerDevelopment ?? (hcRow?.ratings?.developer ?? 72);
  const hcAnalytics = hcCoach?.analyticsAffinity ?? 65;

  const asstTactics = leadAsst?.ratings?.tactician ?? 70;
  const asstMotivator = leadAsst?.ratings?.motivator ?? 75;
  const devRating = devCoach?.ratings?.developer ?? 72;
  const analyticsRating = analyticsDir?.ratings?.analytics ?? 70;

  const notes: string[] = [];

  // 1. Tactical Complementarity (Offense vs Defense balance)
  let offensiveSynergy = 70;
  let defensiveSynergy = 70;

  const hcOffBias = hcOffense - hcDefense;
  if (hcOffBias > 10) {
    // Offensive HC: benefits strongly from a defensively competent lead assistant
    if (asstTactics >= 75) {
      defensiveSynergy += 12;
      offensiveSynergy += 5;
      notes.push('Lead assistant provides stellar defensive balance alongside offensive head coach.');
    } else {
      defensiveSynergy -= 8;
      notes.push('Coaching staff tilted towards offense with thin defensive tactical support.');
    }
  } else if (hcOffBias < -10) {
    // Defensive HC: benefits from tactical offensive assistant
    if (asstTactics >= 75) {
      offensiveSynergy += 12;
      defensiveSynergy += 5;
      notes.push('Tactical assistant bolsters halfcourt offense for defensive head coach.');
    } else {
      offensiveSynergy -= 8;
      notes.push('Coaching staff lacks offensive play-design firepower.');
    }
  } else {
    // Balanced HC
    offensiveSynergy += Math.round((hcOffense + asstTactics) / 10 - 7);
    defensiveSynergy += Math.round((hcDefense + asstTactics) / 10 - 7);
    notes.push('Head coach and lead assistant present balanced two-way tactical alignment.');
  }

  offensiveSynergy = clamp(offensiveSynergy, 40, 95);
  defensiveSynergy = clamp(defensiveSynergy, 40, 95);

  // 2. Development Synergy
  let developmentSynergy = Math.round((hcDev * 0.4 + devRating * 0.6));
  if (hcDev >= 75 && devRating >= 75) {
    developmentSynergy = Math.min(95, developmentSynergy + 5);
    notes.push('Elite player development pipeline accelerates young talent progression.');
  } else if (devRating < 65) {
    notes.push('Substandard player development department limits young player growth.');
  }
  developmentSynergy = clamp(developmentSynergy, 40, 95);

  // 3. Analytics Alignment
  let analyticsSynergy = 70;
  const analyticsDiff = Math.abs(hcAnalytics - analyticsRating);
  if (hcAnalytics >= 70 && analyticsRating >= 70) {
    analyticsSynergy = Math.min(95, 80 + Math.round((hcAnalytics + analyticsRating) / 20));
    notes.push('High analytical alignment between head coach and front office analytics.');
  } else if (hcAnalytics < 45 && analyticsRating >= 75) {
    analyticsSynergy = 55;
    notes.push('Tactical friction: front office analytics models clash with coach intuition.');
  } else {
    analyticsSynergy = clamp(Math.round((hcAnalytics + analyticsRating) / 2), 50, 90);
  }

  // 4. Overall Synergy Composite
  const overallSynergy = Math.round(
    offensiveSynergy * 0.3 +
    defensiveSynergy * 0.3 +
    developmentSynergy * 0.2 +
    analyticsSynergy * 0.2
  );

  return {
    overallSynergy: clamp(overallSynergy, 40, 95),
    offensiveSynergy,
    defensiveSynergy,
    developmentSynergy,
    analyticsSynergy,
    notes,
  };
}
