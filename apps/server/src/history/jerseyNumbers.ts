import { eq } from 'drizzle-orm';
import { player, rosterSlot, type SaveHandle } from '@nba/schema';
import { savedMetaRow, updateSettingsNamespace } from '../save/settingsMemo.js';
import { historicalJerseyAvailability, recordedJerseyNumber } from './leagueHistoryBaseline.js';

export interface JerseyOptionsDto { playerId: string; teamId: string; current: string | null; choices: { number: string; available: boolean; reason: string }[] }
export class JerseyError extends Error { constructor(message: string, readonly status: number) { super(message); } }

export function jerseyOptions(save: SaveHandle, playerId: string): JerseyOptionsDto {
  const slot = save.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, playerId)).get();
  if (!slot || !save.db.select().from(player).where(eq(player.personId, playerId)).get()) throw new JerseyError('Player is not on an active roster.', 404);
  if (slot.teamId !== savedMetaRow(save).userTeamId) throw new JerseyError('You can edit numbers only for players on your team.', 403);
  const current = recordedJerseyNumber(save, slot.teamId, playerId);
  const occupied = new Set(save.db.select().from(rosterSlot).where(eq(rosterSlot.teamId, slot.teamId)).all().filter(s => s.playerId !== playerId).map(s => recordedJerseyNumber(save, slot.teamId, s.playerId)));
  const choices = ['0', '00', ...Array.from({ length: 99 }, (_, i) => String(i + 1))].map(number => {
    // Grandfathering preserves the current number, never permission to switch back.
    const rule = historicalJerseyAvailability(save, slot.teamId, number, number === current ? playerId : undefined);
    const taken = occupied.has(number);
    return { number, available: !taken && rule.available === true, reason: taken ? 'Already worn by a teammate.' : rule.available === true ? number === current ? 'Current number' : 'Available' : rule.available === null ? 'Team number restrictions could not be verified.' : rule.reason };
  });
  return { playerId, teamId: slot.teamId, current, choices };
}

export function changeJersey(save: SaveHandle, playerId: string, number: unknown): JerseyOptionsDto {
  if (typeof number !== 'string' || !/^(?:0|00|[1-9]\d?)$/.test(number)) throw new JerseyError('Choose 0, 00, or a number from 1 to 99.', 400);
  return save.sqlite.transaction(() => {
    const options = jerseyOptions(save, playerId);
    if (number === options.current) return options;
    const choice = options.choices.find(c => c.number === number)!;
    if (!choice.available) throw new JerseyError(choice.reason, 409);
    save.db.update(player).set({ jerseyNumber: Number(number) }).where(eq(player.personId, playerId)).run();
    updateSettingsNamespace(save, 'jerseyAssignments', value => ({ ...(value as Record<string, string | null> | undefined), [`${options.teamId}:${playerId}`]: number }));
    return jerseyOptions(save, playerId);
  }).immediate();
}
