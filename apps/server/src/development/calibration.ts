import { displayOverall, importedRealization, type AttrValues } from '@nba/dev';
import { player, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';

/**
 * Potential calibration lookup (ruling C5, GAME convention; docs/handoffs/player-development.md "Calibration").
 *
 * Returns the growth calibration k for a player whose potential came from the league import, and
 * `undefined` for players drafted in this save (their draft-model ceilings are not calibrated). Players are
 * created only by the league import (`newSave`) and the draft (`draft/select`, which tags
 * `dataQuality.draft`), so "not drafted here" means "imported".
 *
 * k depends only on age and the displayed OVR at the moment of the tick: nothing is stored, so weekly
 * ticks, the yearly step and replays all derive the same value from the same state.
 */
export type RealizationLookup = (playerId: string, current: AttrValues, age: number) => number | undefined;

export function importedRealizationLookup(save: SaveHandle): RealizationLookup {
  const imported = new Map<string, number>();
  for (const r of save.db.select({ id: player.personId, offset: player.overallOffset, dq: player.dataQuality }).from(player).all()) {
    if (isDrafted(r.dq)) continue;
    imported.set(r.id, r.offset ?? 0);
  }
  return (playerId, current, age) => {
    const offset = imported.get(playerId);
    return offset === undefined ? undefined : importedRealization(age, displayOverall(current, offset));
  };
}

/** The player's OVR offset if his potential came from the league import, otherwise `undefined`. */
export function importedOffset(save: SaveHandle, playerId: string): number | undefined {
  const r = save.db.select({ offset: player.overallOffset, dq: player.dataQuality }).from(player).where(eq(player.personId, playerId)).get();
  return r && !isDrafted(r.dq) ? r.offset ?? 0 : undefined;
}

function isDrafted(dq: unknown): boolean {
  return typeof dq === 'object' && dq !== null && 'draft' in dq;
}
