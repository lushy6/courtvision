import { injury, player, rosterSlot, type SaveHandle } from '@nba/schema';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { SaveReader } from '../save/readModel.js';
import { savedMetaColumns } from '../save/settingsMemo.js';
import { HARDSHIP_BASE_INJURED, hardshipWindow, readHardshipEligibility } from './hardship.js';
import { hardshipGrants, hardshipPreview, HardshipError, signHardshipPlayer } from './hardshipSigning.js';

/** Fewer healthy standard players than this is a shortage worth filling (a full 13-man game roster). */
export const CPU_HEALTHY_TARGET = 13;

/**
 * Bounded CPU hardship policy (plan 1A): once per team per day, a CPU team that holds an available grant and is
 * actually short of healthy standard players signs the best-rated candidate that passes the same quote and signing
 * gates as the user (eligibility, contract, cap and owner checks, accounting). The requestId is the team and date,
 * so a replayed day never signs twice. Returns the contract ids signed.
 */
export function cpuHardshipSignings(save: SaveHandle, date: string): string[] {
  if (!hardshipWindow(date).open) return [];
  const { userTeamId } = savedMetaColumns(save);
  // Cheap gate: teams with more than three open injuries on the roster.
  const openByTeam = new Map<string, number>();
  for (const r of save.db.select({ teamId: rosterSlot.teamId }).from(injury).innerJoin(rosterSlot, eq(rosterSlot.playerId, injury.playerId))
    .where(isNull(injury.actualReturn)).all()) openByTeam.set(r.teamId, (openByTeam.get(r.teamId) ?? 0) + 1);
  const teams = [...openByTeam].filter(([t, n]) => t !== userTeamId && n > HARDSHIP_BASE_INJURED).map(([t]) => t).sort();
  const signed: string[] = [];
  const grants = hardshipGrants(save);
  for (const teamId of teams) {
    if (grants[`${teamId}:cpu-${teamId}-${date}`]) continue; // already acted today (replayed day)
    const healthy = save.db.select({ status: player.injuryStatus }).from(rosterSlot).innerJoin(player, eq(player.personId, rosterSlot.playerId))
      .where(and(eq(rosterSlot.teamId, teamId), inArray(rosterSlot.slotType, ['STANDARD', 'HARDSHIP']))).all().filter((p) => !/^(out|inactive|suspended|injured|doubtful)\b/i.test(p.status)).length;
    if (healthy >= CPU_HEALTHY_TARGET) continue;
    // O2: the quote's team-level refusal is the same for every candidate; check it before rating the whole pool.
    const eligibility = readHardshipEligibility(save, teamId, date);
    if (!eligibility.windowOpen || eligibility.grantsAvailable < 1) continue;
    const rostered = new Set(save.db.select({ id: rosterSlot.playerId }).from(rosterSlot).all().map((r) => r.id));
    const pool = save.db.select({ id: player.personId }).from(player).where(isNull(player.retiredSeason)).all().map((p) => p.id).filter((id) => !rostered.has(id));
    const ratings = new SaveReader(save).ratings(pool);
    for (const playerId of pool.filter((id) => ratings.has(id)).sort((a, b) => (ratings.get(b)?.overall ?? 0) - (ratings.get(a)?.overall ?? 0) || a.localeCompare(b))) {
      try {
        hardshipPreview(save, playerId, teamId, date);
      } catch (e) {
        if (!(e instanceof HardshipError)) throw e;
        if (e.code === 'HARDSHIP_NOT_ELIGIBLE' || e.code === 'HARDSHIP_WINDOW_CLOSED') break; // team-level refusal
        continue; // this player cannot sign; try the next
      }
      const r = signHardshipPlayer(save, { playerId, requestId: `cpu-${teamId}-${date}` }, { teamId, date, system: true });
      signed.push(r.grant.contractId);
      break;
    }
  }
  return signed;
}
