import { player, rosterSlot, type SaveHandle } from '@nba/schema';
import { eq, isNull } from 'drizzle-orm';
import { personNames } from './hardshipAlerts.js';
import { offseasonContext } from '../offseason/options.js';
import { SaveReader } from '../save/readModel.js';
import { readRosterCounts } from '../save/rosterCounts.js';
import { readHardshipEligibility } from './hardship.js';
import { hardshipGrants, hardshipPreview, HardshipError, unresolvedTenDays } from './hardshipSigning.js';
import { capYearOf } from './waive.js';

const CANDIDATE_LIMIT = 10;

/** Roster panel (plan 1A): capacity, hardship grants and absences, dated deals, unresolved imported 10-days, quotes. */
export function hardshipView(save: SaveHandle) {
  const ctx = offseasonContext(save);
  if (!ctx.userTeamId) throw new HardshipError(409, 'NO_USER_TEAM', 'This save has no managed team.');
  const teamId = ctx.userTeamId, date = ctx.date, season = capYearOf(date);
  const eligibility = readHardshipEligibility(save, teamId, date);
  const names = nameMap(save, eligibility.players.map((p) => p.playerId));
  const counts = readRosterCounts(save, season).counts.get(teamId) ?? { standard: 0, twoWay: 0 };
  const slots = save.db.select().from(rosterSlot).where(eq(rosterSlot.teamId, teamId)).all();
  const grants = Object.values(hardshipGrants(save)).filter((g) => g.teamId === teamId && g.season === season)
    .sort((a, b) => b.date.localeCompare(a.date));
  const dealNames = nameMap(save, grants.map((g) => g.playerId));
  let candidates: ReturnType<typeof candidateQuotes> = [];
  if (eligibility.grantsAvailable > 0) candidates = candidateQuotes(save, slots.map((s) => s.playerId));
  return {
    teamId, date,
    capacity: { standard: counts.standard, standardMax: 15, twoWay: counts.twoWay, twoWayMax: 3, hardship: slots.filter((s) => s.slotType === 'HARDSHIP').length },
    eligibility: { ...eligibility, players: eligibility.players.map((p) => ({ ...p, name: names.get(p.playerId) ?? p.playerId })) },
    deals: grants.map((g) => ({ ...g, name: dealNames.get(g.playerId) ?? g.playerId, status: g.termEnd >= date ? 'ACTIVE' as const : 'EXPIRED' as const,
      source: 'COURTVISION_DATED' as const })),
    unresolvedTenDays: unresolvedTenDays(save).filter((u) => u.teamId === teamId).map((u) => ({ ...u, name: nameMap(save, [u.playerId]).get(u.playerId) ?? u.playerId, source: 'IMPORTED_UNDATED' as const })),
    candidates,
  };

  function candidateQuotes(s: SaveHandle, rostered: string[]) {
    const pool = s.db.select({ id: player.personId }).from(player).where(isNull(player.retiredSeason)).all().map((p) => p.id)
      .filter((id) => !rostered.includes(id) && !s.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, id)).get());
    const ratings = new SaveReader(s).ratings(pool);
    const top = pool.filter((id) => ratings.has(id)).sort((a, b) => (ratings.get(b)?.overall ?? 0) - (ratings.get(a)?.overall ?? 0)).slice(0, CANDIDATE_LIMIT);
    const n = nameMap(s, top);
    return top.map((id) => {
      const base = { playerId: id, name: n.get(id) ?? id, overall: ratings.get(id)?.overall ?? null };
      try {
        const q = hardshipPreview(s, id);
        return { ...base, ok: true as const, yos: q.yos, term: q.term, pay: q.pay, capCharge: q.capCharge, leagueReimbursement: q.leagueReimbursement, salaryAfter: q.salaryAfter, sources: q.sources };
      } catch (e) {
        if (e instanceof HardshipError) return { ...base, ok: false as const, code: e.code, reason: e.message };
        throw e;
      }
    });
  }
}


export function nameMap(save: SaveHandle, ids: readonly string[]): Map<string, string> {
  return personNames(save, ids);
}
