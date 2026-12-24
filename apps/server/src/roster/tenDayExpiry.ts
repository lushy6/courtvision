import { contract, freeAgent, rosterSlot, type SaveHandle } from '@nba/schema';
import { and, eq, gte, inArray, isNotNull, isNull } from 'drizzle-orm';
import { clearSavedActiveLists } from '../season/activeLists.js';

export function tenDayEndedBefore(c: Pick<typeof contract.$inferSelect, 'type' | 'termEnd' | 'terminatedDate'>, date: string): boolean {
  return (c.type === 'TEN_DAY' || c.type === 'HARDSHIP_TEN_DAY')
    && ((c.termEnd !== null && c.termEnd < date) || (c.terminatedDate !== null && c.terminatedDate < date));
}

/**
 * Daily calendar hook (every processed date, so week/month jumps expire on the right day): a dated 10-day whose
 * term ended before `date` leaves the roster and its player becomes a free agent again. Imported 10-days without a
 * sourced term (termEnd null) are left alone and reported as unresolved by `unresolvedTenDays`.
 */
export function expireDatedTenDays(save: SaveHandle, date: string): string[] {
  const due = save.db.select({ c: contract, slot: rosterSlot }).from(rosterSlot).innerJoin(contract, eq(contract.playerId, rosterSlot.playerId))
    .where(and(inArray(rosterSlot.slotType, ['HARDSHIP', 'TEN_DAY']), isNotNull(contract.termEnd), isNull(contract.terminatedDate),
      inArray(contract.type, ['TEN_DAY', 'HARDSHIP_TEN_DAY']))).all()
    .filter(({ c, slot }) => c.termEnd! < date && c.teamId === slot.teamId);
  // A re-signed player keeps the old, already-expired row unterminated; it must not free the slot of his new, still-running deal.
  const running = new Set(save.db.select({ p: contract.playerId, t: contract.teamId }).from(contract)
    .where(and(isNull(contract.terminatedDate), isNotNull(contract.termEnd), gte(contract.termEnd, date), inArray(contract.type, ['TEN_DAY', 'HARDSHIP_TEN_DAY']))).all().map((r) => `${r.p}|${r.t}`));
  const dueNow = due.filter(({ c }) => !running.has(`${c.playerId}|${c.teamId}`));
  if (!dueNow.length) return [];
  for (const { c } of dueNow) {
    save.db.delete(rosterSlot).where(and(eq(rosterSlot.playerId, c.playerId), eq(rosterSlot.teamId, c.teamId))).run();
    save.db.update(freeAgent).set({ signedContractId: null }).where(eq(freeAgent.signedContractId, c.id)).run();
  }
  clearSavedActiveLists(save, [...new Set(dueNow.map(({ c }) => c.teamId))]);
  return dueNow.map(({ c }) => c.id);
}

/** Imported 10-day deals with no sourced start/end evidence: listed, never given invented dates. */
export function unresolvedTenDays(save: SaveHandle) {
  return save.db.select({ contractId: contract.id, playerId: contract.playerId, teamId: contract.teamId, type: contract.type }).from(contract)
    .innerJoin(rosterSlot, eq(rosterSlot.playerId, contract.playerId))
    .where(and(inArray(contract.type, ['TEN_DAY', 'HARDSHIP_TEN_DAY']), isNull(contract.termEnd), isNull(contract.terminatedDate))).all()
    .map((r) => ({ ...r, reason: 'Imported 10-day without a sourced start or end date: expiry unresolved (no date is invented).' }));
}
