import { buildLeagueCalendar } from '@nba/cba';
import { game, gameRosterCommit, injury, player, rosterSlot, type SaveHandle } from '@nba/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { unavailableStatus } from '../save/exhibition.js';
import { capYearOf } from './waive.js';

/**
 * Injury hardship eligibility (plan 1A; docs/research/2026-11-18-hardship-source-audit.md).
 *  - By-Laws §6.08: three non-two-way players on the Active/Inactive List unable to play because of injury or
 *    illness, plus an additional one; each has missed ≥ 3 consecutive games, and each will still be out at signing.
 *  - The Commissioner's discretion over further replacements is modeled (ruling msg_b6bbec954e3f) as one grant per
 *    qualifying player beyond the first three, net of grants already reserved or occupied.
 *  - CBA II §9(e): hardship 10-days run from regular-season start (no Jan 5 gate) while a term can still run.
 * Evidence: an open injury row + an unavailable status; FINAL-game roster receipts with canPlay = false since the
 * injury (imported pre-save absences count only from receipted games); expected return after the signing date as the
 * documented proxy for the league physician.
 */
export const HARDSHIP_BASE_INJURED = 3;
export const HARDSHIP_MIN_MISSED = 3;
export const HARDSHIP_MODEL_NOTE = 'CourtVision model of the Commissioner’s discretionary approval (By-Laws §6.08): one grant per qualifying player beyond three.';

export type HardshipPlayer = {
  playerId: string; injuryId: string; status: string; slotType: string;
  dateOccurred: string; expectedReturn: string | null;
  /** Consecutive receipted team games missed, newest first, since the injury. */
  missedGames: number;
  qualifies: boolean; reasons: string[];
};
export type HardshipEligibility = {
  teamId: string; date: string; windowOpen: boolean; windowReason: string | null;
  players: HardshipPlayer[]; qualifying: number; occupied: number; reserved: number;
  grantsAvailable: number; note: string;
};

type Receipt = { date: string; designations: { playerId: string; canPlay: boolean }[] };
type Injured = { playerId: string; injuryId: string; status: string; slotType: string; dateOccurred: string; expectedReturn: string | null };

/** Pure core: qualification of each injured player and the net number of grants. */
export function evaluateHardship(input: {
  teamId: string; date: string; window: { open: boolean; reason: string | null };
  injured: readonly Injured[]; receipts: readonly Receipt[]; occupied: number; reserved: number;
}): HardshipEligibility {
  const receipts = [...input.receipts].sort((a, b) => b.date.localeCompare(a.date));
  const players = input.injured.map((p): HardshipPlayer => {
    let missedGames = 0;
    for (const r of receipts) {
      if (r.date < p.dateOccurred) break;
      const d = r.designations.find((x) => x.playerId === p.playerId);
      if (!d || d.canPlay) break;
      missedGames++;
    }
    const reasons: string[] = [];
    if (p.slotType === 'TWO_WAY') reasons.push('Two-way players do not count (By-Laws §6.08).');
    if (!unavailableStatus(p.status)) reasons.push('Listed as able to play.');
    if (missedGames < HARDSHIP_MIN_MISSED) reasons.push(`Missed ${missedGames} of ${HARDSHIP_MIN_MISSED} consecutive games so far.`);
    if (p.expectedReturn === null || p.expectedReturn <= input.date) reasons.push('Expected back by the signing date.');
    return { ...p, missedGames, qualifies: reasons.length === 0, reasons };
  }).sort((a, b) => Number(b.qualifies) - Number(a.qualifies) || b.missedGames - a.missedGames || a.playerId.localeCompare(b.playerId));
  const qualifying = players.filter((p) => p.qualifies).length;
  const gross = Math.max(0, qualifying - HARDSHIP_BASE_INJURED);
  const grantsAvailable = input.window.open ? Math.max(0, gross - input.occupied - input.reserved) : 0;
  return { teamId: input.teamId, date: input.date, windowOpen: input.window.open, windowReason: input.window.reason,
    players, qualifying, occupied: input.occupied, reserved: input.reserved, grantsAvailable, note: HARDSHIP_MODEL_NOTE };
}

/** Hardship 10-day window: regular-season start through the last regular-season day (a term of ≥ 1 day can run). */
export function hardshipWindow(date: string): { open: boolean; reason: string | null } {
  const k = buildLeagueCalendar(capYearOf(date)).keyDates;
  if (date < k.regularSeasonStart) return { open: false, reason: 'Hardship 10-day contracts open at the start of the regular season.' };
  if (date > k.regularSeasonEnd) return { open: false, reason: 'The regular season has ended; a hardship 10-day term cannot run (CBA II §9(e)).' };
  return { open: true, reason: null };
}

/** Save reader: open injuries on the team's Active/Inactive List and its FINAL-game roster receipts. */
export function readHardshipEligibility(save: SaveHandle, teamId: string, date: string, reserved = 0): HardshipEligibility {
  const injured = save.db.select({ playerId: injury.playerId, injuryId: injury.id, status: player.injuryStatus, slotType: rosterSlot.slotType,
    dateOccurred: injury.dateOccurred, expectedReturn: injury.expectedReturn })
    .from(injury).innerJoin(rosterSlot, eq(rosterSlot.playerId, injury.playerId)).innerJoin(player, eq(player.personId, injury.playerId))
    .where(and(eq(rosterSlot.teamId, teamId), isNull(injury.actualReturn))).all()
    .filter((r) => r.dateOccurred <= date);
  // One open injury per player: keep the earliest, so the absence run is measured from when he first went out.
  const byPlayer = new Map<string, Injured>();
  for (const r of injured.sort((a, b) => a.dateOccurred.localeCompare(b.dateOccurred))) if (!byPlayer.has(r.playerId)) byPlayer.set(r.playerId, r);
  const receipts = save.db.select({ date: gameRosterCommit.date, designations: gameRosterCommit.designations })
    .from(gameRosterCommit).innerJoin(game, eq(game.id, gameRosterCommit.gameId))
    .where(and(eq(gameRosterCommit.teamId, teamId), eq(game.status, 'FINAL'))).all().filter((r) => r.date <= date);
  const occupied = save.db.select({ id: rosterSlot.playerId }).from(rosterSlot)
    .where(and(eq(rosterSlot.teamId, teamId), eq(rosterSlot.slotType, 'HARDSHIP'))).all().length;
  return evaluateHardship({ teamId, date, window: hardshipWindow(date), injured: [...byPlayer.values()], receipts, occupied, reserved });
}
