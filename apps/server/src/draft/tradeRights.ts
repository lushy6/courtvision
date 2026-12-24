import { contract, draftPick, person, player, rosterSlot, saveMeta, type SaveHandle } from '@nba/schema';
import { draftRights, draftRightRenounced } from './rookies.js';
import { seasonFinancials } from '../save/financials.js';
import { savedMetaColumns } from '../save/settingsMemo.js';

/** Ownership follows the selected pick; the player draftTeamId remains immutable pedigree. */
export function unsignedTradeRights(save: SaveHandle) {
  // Signing consumes draft rights permanently; waiver/contract expiry must not recreate them.
  const signed = new Set(save.db.select().from(contract).all().map(c => c.playerId));
  const rostered = new Set(save.db.select().from(rosterSlot).all().map(s => s.playerId));
  const players = new Map(save.db.select().from(player).all().map(p => [p.personId, p]));
  const names = new Map(save.db.select().from(person).all().map(p => [p.id, `${p.firstName} ${p.lastName}`]));
  return save.db.select().from(draftPick).all().flatMap(p => {
    const id = p.resolvedPlayerId, pl = id ? players.get(id) : undefined;
    if (!id || !pl || p.extinguished || signed.has(id) || rostered.has(id) || pl.retiredSeason !== null || draftRightRenounced(save, id)) return [];
    return [{ playerId: id, pickId: p.id, owner: p.currentOwnerId, draftedBy: pl.draftTeamId, year: p.draftYear, round: p.round,
      number: p.resolvedPickNumber, name: names.get(id) ?? id }];
  });
}

/** Snapshot existing signing authority, including projected scale and saved stash elections. */
export function tradeRightsInventory(save: SaveHandle) {
  const rows = unsignedTradeRights(save);
  const byYear = new Map([...new Set(rows.map(r => r.year))].map(year => [year, draftRights(save, year).rights]));
  const date = savedMetaColumns(save).currentDate;
  const capYear = Number(date.slice(0, 4)) - (date.slice(5) < '07-01' ? 1 : 0);
  return rows.map(r => {
    const right = byYear.get(r.year)?.find(x => x.playerId === r.playerId);
    const holdSeason = right?.terms?.season ?? Math.max(r.year, capYear);
    const financials = seasonFinancials(save, holdSeason);
    const row = financials.ok && Array.isArray(financials.rookieScale) && r.number !== null ? financials.rookieScale[r.number - 1] : undefined;
    const scale: number | undefined = Array.isArray(row) && typeof row[0] === 'number' && Number.isFinite(row[0]) && row[0] > 0 ? row[0] : undefined;
    return { ...r, holdSeason, capHold: r.round === 2 || right?.stash?.active ? 0 : right?.terms?.salaries[0] ?? (scale === undefined ? null : Math.round(scale * 1.2)) };
  });
}
