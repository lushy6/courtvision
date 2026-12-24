import { buildLeagueCalendar } from '@nba/cba';
import { contract, contractYear, player, playerGameLog, saveMeta, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';

/**
 * GAME_SIMULATED_YOS_AUTHORITY_V1 (SECONDARY_USER_APPROVED / GAME_CONVENTION, user ruling 2026-11-12).
 * The no-invented-service rule covers only missing HISTORICAL data in the initial import. Once a player has a
 * base yos and completes a season SIMULATED in this save, the yos the rollover writes is the authoritative YOS
 * for extension settlement and CBA tier checks. This module is the single source of that rollover increment:
 * annualDevelopment writes exactly `rolloverYosFor(...)`, and settlement reads the same value before it.
 */
export const GAME_SIMULATED_YOS_AUTHORITY_V1 = 'GAME_SIMULATED_YOS_AUTHORITY_V1';
export const GAME_SIMULATED_YOS_AUTHORITY_LABEL = 'GAME_SIMULATED_YOS_AUTHORITY_V1 (SECONDARY_USER_APPROVED / GAME_CONVENTION, user ruling 2026-11-12)';

/** Players who were in the ending season (a contract year or a game log in it): the rollover's service population. */
export function rolloverServicePopulation(save: SaveHandle, endingSeason: number): Set<string> {
  const prior = new Set(save.db.select({ playerId: contract.playerId }).from(contractYear).innerJoin(contract, eq(contract.id, contractYear.contractId))
    .where(eq(contractYear.season, endingSeason)).all().map(r => r.playerId));
  for (const r of save.db.selectDistinct({ id: playerGameLog.playerId }).from(playerGameLog).where(eq(playerGameLog.season, endingSeason)).all()) prior.add(r.id);
  return prior;
}

/** The exact rollover increment rule (shared with annualDevelopment). */
export function rolloverYosIncrementApplies(p: Pick<typeof player.$inferSelect, 'personId' | 'retiredSeason' | 'draftYear'>, population: ReadonlySet<string>, endingSeason: number): boolean {
  return p.retiredSeason === null && population.has(p.personId) && !(p.draftYear !== null && p.draftYear > endingSeason);
}

/**
 * True when the ending season was not yet complete when this save was created. Under U2, playing forward from
 * a partial initial season qualifies its actual rollover increment; a full season of in-save games is not required.
 * This authorizes the rollover counter only, never reconstruction of service during the imported part of the season.
 * rolloverYosFor still requires a valid base yos. Creating a save after the season ended grants no such authority.
 */
export function seasonSimulatedInSave(save: SaveHandle, endingSeason: number): boolean {
  const created = save.db.select({ createdAt: saveMeta.createdAt }).from(saveMeta).get()?.createdAt;
  return typeof created === 'string' && created.slice(0, 10) < buildLeagueCalendar(endingSeason).keyDates.regularSeasonEnd;
}

export type SimulatedYos = { ok: true; yos: number; ref: string } | { ok: false; reason: string };
/** The yos value the rollover out of `endingSeason` writes for this player, or why it is not settlement authority. */
export function rolloverYosFor(save: SaveHandle, endingSeason: number, playerId: string, population = rolloverServicePopulation(save, endingSeason)): SimulatedYos {
  if (!seasonSimulatedInSave(save, endingSeason)) return { ok: false, reason: `${endingSeason} was not simulated in this save; ${GAME_SIMULATED_YOS_AUTHORITY_V1} never covers imported history` };
  const p = save.db.select().from(player).where(eq(player.personId, playerId)).get();
  if (!p || !Number.isSafeInteger(p.yos) || p.yos < 0) return { ok: false, reason: 'Player has no base yos in this save' };
  const yos = rolloverYosIncrementApplies(p, population, endingSeason) ? p.yos + 1 : p.yos;
  return { ok: true, yos, ref: `${GAME_SIMULATED_YOS_AUTHORITY_V1}:${endingSeason}:${playerId}:${yos}` };
}
