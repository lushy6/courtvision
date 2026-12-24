import { eq } from 'drizzle-orm';
import { person, staff, team, type SaveHandle } from '@nba/schema';
import type { StaffRole } from '@nba/schema/enums';
import type { StaffSummary } from './types.js';
import { preparedRead } from '../save/preparedRead.js';

const DEFAULT_STAFF_ROLES: { role: StaffRole; salary: number; title: string }[] = [
  { role: 'HEAD_COACH', salary: 6_000_000, title: 'Head Coach' },
  { role: 'LEAD_ASSISTANT', salary: 1_500_000, title: 'Lead Assistant Coach' },
  { role: 'PLAYER_DEV_COACH', salary: 800_000, title: 'Director of Player Development' },
  { role: 'DIRECTOR_SCOUTING', salary: 600_000, title: 'Director of Scouting' },
  { role: 'HEAD_ATHLETIC_TRAINER', salary: 1_000_000, title: 'Head Athletic Trainer' },
  { role: 'ANALYTICS_DIRECTOR', salary: 700_000, title: 'Analytics Director' },
];

/**
 * Ensures essential front office and coaching staff exist for all teams (MASTER_SPEC M5, R1 §3.9).
 */
export function ensureFranchiseStaff(save: SaveHandle): void {
  const existing = new Set(
    save.db.select().from(staff).all().map((s) => `${s.teamId}:${s.role}`),
  );

  const teams = save.db.select().from(team).all();

  for (const t of teams) {
    for (const item of DEFAULT_STAFF_ROLES) {
      if (existing.has(`${t.id}:${item.role}`)) continue;
      const personId = `person-staff-${t.id}-${item.role}`;
      const staffId = `staff-${t.id}-${item.role}`;

      save.db
        .insert(person)
        .values({
          id: personId,
          firstName: t.city,
          lastName: item.title,
          nationality: ['USA'],
          kind: 'STAFF',
        })
        .run();

      save.db
        .insert(staff)
        .values({
          id: staffId,
          personId,
          role: item.role,
          teamId: t.id,
          ratings: {
            tactician: 70,
            motivator: 75,
            developer: 72,
            medical: 70,
            scouting: 74,
            analytics: 70,
          },
          salary: item.salary,
          reputation: 68,
          securityScore: 70,
        })
        .run();
    }
  }
}

/** Existing head-coach identity wins over a generated ID, including legacy/custom staff. Pure. */
export function headCoachStaffId(save: SaveHandle, teamId: string): string {
  return preparedRead(save, staff, "WHERE team_id=? AND role='HEAD_COACH' ORDER BY id LIMIT 1").get(teamId)?.id ?? `staff-${teamId}-HEAD_COACH`;
}

/**
 * Returns the staff roster and total operating staff payroll for a team.
 * (Staff salaries are paid from owner operating budget, not player cap; R1 §3.9).
 */
export function getStaff(
  save: SaveHandle,
  teamId: string,
): { staffList: StaffSummary[]; totalStaffPayroll: number } {
  let list = save.db.select().from(staff).where(eq(staff.teamId, teamId)).all();
  if (list.length === 0) {
    ensureFranchiseStaff(save);
    list = save.db.select().from(staff).where(eq(staff.teamId, teamId)).all();
  }

  const staffList: StaffSummary[] = list.map((s) => ({
    id: s.id,
    teamId: s.teamId ?? teamId,
    role: s.role,
    salary: s.salary,
    reputation: s.reputation ?? 50,
  }));

  const totalStaffPayroll = staffList.reduce((sum, s) => sum + s.salary, 0);

  return { staffList, totalStaffPayroll };
}
