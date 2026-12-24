import { contract, inboxMessage, injury, person, rosterSlot, type SaveHandle } from '@nba/schema';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { savedMetaColumns } from '../save/settingsMemo.js';
import { HARDSHIP_BASE_INJURED, hardshipWindow, readHardshipEligibility } from './hardship.js';

export function personNames(save: SaveHandle, ids: readonly string[]): Map<string, string> {
  if (!ids.length) return new Map();
  return new Map(save.db.select({ id: person.id, f: person.firstName, l: person.lastName }).from(person).where(inArray(person.id, [...ids])).all().map((r) => [r.id, `${r.f} ${r.l}`.trim()]));
}
const nameMap = personNames;

/**
 * Daily alerts for the managed team, once each: a new qualification episode (keyed by the gross grant level and the
 * earliest qualifying injury, so the same shortage never re-alerts) and each dated deal that expired today.
 */
export function hardshipAlerts(save: SaveHandle, date: string, expiredContractIds: readonly string[]): void {
  const { userTeamId } = savedMetaColumns(save);
  if (!userTeamId) return;
  const href = `/teams/${userTeamId}#hardship`;
  const action = [{ id: 'roster', label: 'Open roster', kind: 'OPEN_ROSTER', payload: { href } }];
  for (const id of expiredContractIds) {
    const k = save.db.select({ teamId: contract.teamId, playerId: contract.playerId, termEnd: contract.termEnd }).from(contract).where(eq(contract.id, id)).get();
    if (!k || k.teamId !== userTeamId) continue;
    const name = nameMap(save, [k.playerId]).get(k.playerId) ?? k.playerId;
    save.db.insert(inboxMessage).values({ id: `hardship-expired-${id}`, date, category: 'LEAGUE', from: 'League office', fromPersonId: null,
      subject: `${name}'s hardship 10-day has ended`, body: `The term ended on ${k.termEnd}. ${name} is a free agent again, and the roster spot is free. His earned salary stays on this season's books.`,
      actions: action, read: false, resolved: true }).onConflictDoNothing().run();
  }
  if (!hardshipWindow(date).open) return;
  // Cheap gate before the receipt scan: four open injuries are required at all.
  const open = save.db.select({ id: injury.id }).from(injury).innerJoin(rosterSlot, eq(rosterSlot.playerId, injury.playerId))
    .where(and(eq(rosterSlot.teamId, userTeamId), isNull(injury.actualReturn))).all().length;
  if (open <= HARDSHIP_BASE_INJURED) return;
  const e = readHardshipEligibility(save, userTeamId, date);
  if (e.grantsAvailable < 1) return;
  const qualifying = e.players.filter((p) => p.qualifies);
  const since = qualifying.map((p) => p.dateOccurred).sort()[0]!;
  save.db.insert(inboxMessage).values({ id: `hardship-eligible-${userTeamId}-${since}-${e.occupied + e.grantsAvailable}`, date, category: 'LEAGUE', from: 'League office', fromPersonId: null,
    subject: `Injury hardship: ${e.grantsAvailable} extra roster spot${e.grantsAvailable === 1 ? '' : 's'} available`,
    body: `${qualifying.length} players have each missed at least three straight games and are expected to stay out. You may sign a hardship 10-day contract above the 15-player limit. ${e.note}`,
    actions: action, read: false, resolved: false }).onConflictDoNothing().run();
}
