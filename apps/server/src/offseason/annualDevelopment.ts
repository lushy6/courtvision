import { deriveSeed, Rng, type IsoDate } from '@nba/core';
import { noteExtensionMutationInTransaction, trackedExtensionPlayerIds } from '../contracts/extensionLifecycle.js';
import { offseasonPotential, progressTick, seasonMpgWithGLeague, stochasticRound, type AttrValues } from '@nba/dev';
import { ATTRIBUTE_KEYS, person, player, playerAttributes, playerGameLog, type SaveHandle } from '@nba/schema';
import { and, eq, sql } from 'drizzle-orm';
import { importedRealizationLookup } from '../development/calibration.js';
import { applyOffseasonPrograms, gLeagueWeeks } from '../development/programs.js';
import { gameSettings } from '../save/gameSettings.js';
import { ageOn, progressionAgeFallback } from '../save/readModel.js';
import { rolloverServicePopulation, rolloverYosIncrementApplies } from './simulatedYos.js';

/** R1 model's 55% offseason share. The rollover transaction/ledger makes it exactly once.
 * New draft arrivals have not played the ending season and get no duplicate development/service.
 */
export function annualDevelopment(save: SaveHandle, endingSeason: number, date: IsoDate, seed: number, settings: Record<string, unknown>): void {
  // Shared with extension settlement (GAME_SIMULATED_YOS_AUTHORITY_V1): one population + increment rule.
  const prior = rolloverServicePopulation(save, endingSeason);
  const minutes = new Map(save.db.select({ id: playerGameLog.playerId, sec: sql<number>`sum(${playerGameLog.secondsPlayedDs})`, n: sql<number>`count(*)` })
    .from(playerGameLog).where(eq(playerGameLog.season, endingSeason)).groupBy(playerGameLog.playerId).all().map(r => [r.id, r.n ? r.sec / 600 / r.n : 0]));
  const births = new Map(save.db.select().from(person).all().map(p => [p.id, p.birthDate]));
  const players = save.db.select().from(player).all();
  // A1 GAME fallback for an unknown birth date (see progressionAgeFallback), from ages before this rollover's YOS increments.
  const fallbackAge = progressionAgeFallback(players.map(p => ({ yos: p.yos, birthDate: births.get(p.personId) ?? null })), date);
  const weeksAssigned = gLeagueWeeks(save, endingSeason);
  const realization = importedRealizationLookup(save);
  const byPlayer = new Map<string, (typeof playerAttributes.$inferSelect)[]>();
  for (const a of save.db.select().from(playerAttributes).all()) {
    const attrs = byPlayer.get(a.playerId) ?? []; attrs.push(a); byPlayer.set(a.playerId, attrs);
  }
  const extensionTracked = trackedExtensionPlayerIds(save);
  // O4: one prepared statement per write shape instead of building ~20k ORM updates.
  const setYos = save.sqlite.prepare('UPDATE player SET yos = ? WHERE person_id = ?');
  const setAttr = save.sqlite.prepare('UPDATE player_attributes SET current = ?, potential = ?, last_delta = ?, updated_at = ? WHERE player_id = ? AND attr_key = ?');
  for (const p of players.sort((a, b) => a.personId.localeCompare(b.personId))) {
    if (!rolloverYosIncrementApplies(p, prior, endingSeason)) continue;
    // Gameplay YOS is not legal CBA service credit: tracked extension evidence must stop here.
    if (extensionTracked.has(p.personId)) noteExtensionMutationInTransaction(save, { date, kind: 'ANNUAL_DEVELOPMENT', sourceId: `${endingSeason}:${p.personId}`, playerIds: [p.personId], serviceCredit: true });
    setYos.run(p.yos + 1, p.personId);
    const age = ageOn(births.get(p.personId) ?? null, date) ?? fallbackAge(p.yos);
    const attrs = byPlayer.get(p.personId) ?? [];
    if (!attrs.length) continue;
    const rng = new Rng(deriveSeed(seed, 'offseason-development', endingSeason, p.personId));
    const current = Object.fromEntries(ATTRIBUTE_KEYS.map(k => [k, attrs.find(a => a.attrKey === k)?.current ?? 50])) as AttrValues;
    const potential = Object.fromEntries(ATTRIBUTE_KEYS.map(k => [k, attrs.find(a => a.attrKey === k)?.potential ?? current[k]])) as AttrValues;
    const mpg = minutes.get(p.personId) ?? 0;
    const nextPotential = offseasonPotential(current, potential, { age, mpg }, rng).potential;
    // Phase 6: weeks on Development League assignment count toward development minutes (not toward potential drift).
    const devMpg = seasonMpgWithGLeague(mpg, weeksAssigned(p.personId));
    // Ruling C5: imported potentials drive growth through the calibrated effective ceiling (no RNG draw).
    const k = realization(p.personId, current, age);
    const next = progressTick(current, nextPotential, { age, mpg: devMpg, share: 0.55 * gameSettings(settings).progressionRate, ...(k === undefined ? {} : { realization: k }) }, rng).current;
    for (const a of attrs) {
      const value = Math.max(0, Math.min(100, stochasticRound(next[a.attrKey], rng)));
      setAttr.run(value, nextPotential[a.attrKey], value - a.current, date, p.personId, a.attrKey);
    }
  }
  // Phase 6: offseason camps and mentorship, once per ending season (own ledger, own RNG streams).
  applyOffseasonPrograms(save, endingSeason, date, seed);
}
