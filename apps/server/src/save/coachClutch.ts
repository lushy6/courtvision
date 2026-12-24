import type { CoachClutchTendencies } from '@nba/engine';
import { coach, coachProfile, staff, type SaveHandle } from '@nba/schema';
import { and, asc, eq } from 'drizzle-orm';

/** Read once per roster compilation, outside the possession loop. Ties use stable staff IDs. */
export function loadCoachClutch(save: SaveHandle, teamId: string): CoachClutchTendencies {
  const head = save.db.select({ analytics: coach.analyticsAffinity, profile: coachProfile })
    .from(staff).leftJoin(coach, eq(coach.staffId, staff.id)).leftJoin(coachProfile, eq(coachProfile.staffId, staff.id))
    .where(and(eq(staff.teamId, teamId), eq(staff.role, 'HEAD_COACH'))).orderBy(asc(staff.id)).get();
  if (!head) return {};
  // Existing profile aggressiveness is on a 0..1 scale. These decision thresholds are initial tuning.
  const hack = head.profile?.hackAggressiveness ?? 0;
  return { twoForOne: (head.analytics ?? 0) >= 50,
    foulUpThree: hack >= 0.75 ? 'ALWAYS' : hack >= 0.4 ? 'UNDER_7_SEC_NO_TIMEOUTS' : 'NEVER',
    atoPrimaryTargetPlayerId: 'BEST_CLUTCH_SCORER' };
}
