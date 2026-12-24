import { person, player, saveMeta, team, type SaveHandle } from '@nba/schema';
import { eq, inArray } from 'drizzle-orm';
import { availableProspectIds, draftGateReason, draftOrder, onClockSlot, type OrderSlot } from './order.js';
import { activeDraftYear } from './service.js';
import type { DraftRoomDto, DraftRoomPick } from './types.js';
import { draftBoardView } from './views.js';
import { pendingDraftOffers } from './tradeOffers.js';
import { unsignedTradeRights } from './tradeRights.js';
import { savedMetaColumnsIfAny } from '../save/settingsMemo.js';

/** Read-only draft room. Never writes, never selects, never generates. */
export function draftRoomView(save: SaveHandle): DraftRoomDto {
  const year = activeDraftYear(save);
  const userTeamId = savedMetaColumnsIfAny(save)?.userTeamId ?? null;
  const gate = draftGateReason(save);
  const slots = draftOrder(save, year);
  const clock = gate ? null : onClockSlot(slots);

  const teams = new Map(save.db.select().from(team).all().map((t) => [t.id, `${t.city} ${t.name}`]));
  const madeIds = slots.map((s) => s.selectedPlayerId).filter((id): id is string => id !== null);
  const people = new Map(madeIds.length
    ? save.db.select({ id: person.id, first: person.firstName, last: person.lastName, positions: player.positions })
      .from(player).innerJoin(person, eq(person.id, player.personId)).where(inArray(player.personId, madeIds)).all()
      .map((r) => [r.id, r])
    : []);

  const toPick = (slot: OrderSlot): DraftRoomPick => {
    const who = slot.selectedPlayerId ? people.get(slot.selectedPlayerId) : undefined;
    return {
      pickId: slot.pickId, round: slot.round, number: slot.number, overall: slot.overall,
      teamId: slot.teamId, teamName: teams.get(slot.teamId) ?? slot.teamId, originalTeamId: slot.originalTeamId,
      status: slot.status === 'MADE' ? 'MADE' : slot.status === 'BLOCKED' ? 'BLOCKED' : slot === clock ? 'ON_CLOCK' : 'UPCOMING',
      blockedReason: slot.blockedReason, isUser: userTeamId !== null && slot.teamId === userTeamId,
      player: slot.selectedPlayerId ? { id: slot.selectedPlayerId, name: who ? `${who.first} ${who.last}` : slot.selectedPlayerId, position: who?.positions[0] ?? '' } : null,
    };
  };
  const picks = slots.map(toPick);
  const onClock = clock ? picks[slots.indexOf(clock)]! : null;

  const board = draftBoardView(save, year);
  const open = board.status === 'READY' ? availableProspectIds(save, year, slots) : new Set<string>();
  const available = board.prospects.filter((p) => open.has(p.id));

  const finished = board.status === 'READY' && slots.length > 0
    && slots.every(slot => slot.selectedPlayerId !== null && people.has(slot.selectedPlayerId));
  const status = finished ? 'COMPLETE' : gate ? 'NOT_OPEN' : !clock ? 'COMPLETE' : clock.status === 'BLOCKED' ? 'BLOCKED' : 'OPEN';
  const reason = finished ? null : gate ?? (clock?.status === 'BLOCKED' ? clock.blockedReason : null);
  return { year, status, reason, userTeamId, onClock, picks, available, tradesEnabled: !gate, offers: pendingDraftOffers(save), unsignedRights: unsignedTradeRights(save).filter(r => r.owner === userTeamId) };
}
