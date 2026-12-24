import { contract, draftPick, player, saveMeta, type SaveHandle } from '@nba/schema';
import { and, eq, isNull, lte } from 'drizzle-orm';
import { seasonFinancials } from '../save/financials.js';
import { savedSettingsIfAny } from '../save/settingsMemo.js';

/** Read-only Article VII 4(e) holds. No contract construction or writes in financial readers. */
export function unsignedFirstRoundHolds(save: SaveHandle, teamId: string, season: number, scale?: readonly (readonly number[])[]) {
  const rows = save.db.select({ pick: draftPick }).from(draftPick)
    .innerJoin(player, eq(player.personId, draftPick.resolvedPlayerId))
    .leftJoin(contract, eq(contract.playerId, draftPick.resolvedPlayerId))
    .where(and(eq(draftPick.currentOwnerId, teamId), eq(draftPick.round, 1), eq(draftPick.extinguished, false), lte(draftPick.draftYear, season), isNull(contract.id), isNull(player.retiredSeason))).all();
  if (!rows.length) return [];
  const draft = savedSettingsIfAny(save)?.draft as { renounced?: Record<string, unknown>; stashed?: Record<string, { holdReturns: string }> } | undefined;
  const date = save.db.select({ date: saveMeta.currentDate }).from(saveMeta).get()!.date;
  return rows.filter(({ pick }) => pick.resolvedPlayerId && !draft?.renounced?.[pick.resolvedPlayerId]).map(({ pick }) => {
    const playerId = pick.resolvedPlayerId!;
    const stash = draft?.stashed?.[playerId];
    if (stash && date < stash.holdReturns && season < Number(stash.holdReturns.slice(0, 4))) return { playerId, amount: 0 };
    const financials = scale ? null : seasonFinancials(save, season);
    const table = scale ?? (financials?.ok && Array.isArray(financials.rookieScale) ? financials.rookieScale : null);
    const row = table && pick.resolvedPickNumber !== null ? table[pick.resolvedPickNumber - 1] : null;
    const amount = Array.isArray(row) && typeof row[0] === 'number' && Number.isFinite(row[0]) && row[0] > 0 ? Math.round(row[0] * 1.2) : null;
    return { playerId, amount };
  });
}
