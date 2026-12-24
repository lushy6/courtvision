import { contract, rosterSlot, type SaveHandle } from '@nba/schema';
import { and, eq, isNull } from 'drizzle-orm';

/**
 * Test fixture: imported saves list no rated in-season free agents (only unrated stubs), so release the last
 * `perTeam` standard players of each team the way a waiver would end them: contract terminated, roster slot freed.
 * Returns the released player ids (rated, with sourced years of service).
 */
export function releaseBenchPlayers(save: SaveHandle, teams: readonly string[], perTeam: number, date: string): string[] {
  const out: string[] = [];
  for (const teamId of teams) {
    const ids = save.db.select().from(rosterSlot).where(and(eq(rosterSlot.teamId, teamId), eq(rosterSlot.slotType, 'STANDARD'))).all().map((r) => r.playerId).slice(-perTeam);
    for (const id of ids) {
      save.db.update(contract).set({ terminatedDate: date }).where(and(eq(contract.playerId, id), isNull(contract.terminatedDate))).run();
      save.db.delete(rosterSlot).where(eq(rosterSlot.playerId, id)).run();
      out.push(id);
    }
  }
  return out;
}
