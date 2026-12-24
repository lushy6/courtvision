import { buildLeagueCalendar } from '@nba/cba';
import { addDays, deriveSeed, diffDays, Rng, type IsoDate } from '@nba/core';
import type { GameResult } from '@nba/engine';
import { DAY_TO_DAY_MAX_DAYS, injuryFromStatus, injuryHazard, rollInjury, statusLabel } from '@nba/health';
import { inboxMessage, injury, person, player, playerAttributes, playerGameLog, rosterSlot, season, type SaveHandle } from '@nba/schema';
import { preparedRead } from '../save/preparedRead.js';
import { savedMetaColumns, savedSettingsIfAny } from '../save/settingsMemo.js';
import type { AttributeKey } from '@nba/schema/enums';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { PRACTICE_EFFECTS } from '@nba/dev';
import { practiceLevels } from '../development/programs.js';
import { ageOn } from '../save/readModel.js';
import { clearSavedActiveLists } from './activeLists.js';
import { gameSettings } from '../save/gameSettings.js';

/**
 * Health in the season loop: imported statuses become injury records, injuries heal on their
 * expected return date, and every game rolls new injuries from @nba/health. The user's team gets
 * medical-staff messages for new injuries and returns.
 */

function ctx(save: SaveHandle) {
  const m = savedMetaColumns(save);
  const s = save.db.select().from(season).orderBy(asc(season.season)).all().at(-1)!.season;
  return { ...m, season: s, seasonEnd: buildLeagueCalendar(s).keyDates.regularSeasonEnd };
}

const fullName = (save: SaveHandle, id: string) => {
  const p = save.db.select().from(person).where(eq(person.id, id)).get();
  return p ? `${p.firstName} ${p.lastName}`.trim() : id;
};

const teamOf = (save: SaveHandle, id: string) => save.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, id)).get()?.teamId ?? null;

function openInjury(save: SaveHandle, playerId: string) {
  return save.db.select().from(injury).where(and(eq(injury.playerId, playerId), isNull(injury.actualReturn))).orderBy(asc(injury.expectedReturn)).all().at(-1);
}

/** Create injury records for imported "Out" / "Day To Day" statuses that have none. Idempotent. */
export function ensureInjuryRecords(save: SaveHandle): number {
  const { saveSeed, currentDate } = ctx(save);
  let created = 0;
  const hurt = save.db.select().from(player).all().filter((p) => p.injuryStatus !== 'HEALTHY' && p.retiredSeason === null);
  save.sqlite.transaction(() => {
    for (const p of hurt.sort((a, b) => a.personId.localeCompare(b.personId))) {
      if (openInjury(save, p.personId)) continue;
      const parsed = injuryFromStatus(p.injuryStatus, new Rng(deriveSeed(saveSeed, 'imported-injury', p.personId)));
      if (!parsed) continue;
      save.db.insert(injury).values({
        id: `inj-import-${p.personId}`, playerId: p.personId, class: parsed.class, bodyPart: parsed.bodyPart, gameId: null,
        dateOccurred: currentDate, expectedReturn: addDays(currentDate as IsoDate, parsed.daysOut), actualReturn: null,
        permanentEffects: null, earlyReturnOverride: false,
      }).run();
      created++;
    }
  })();
  return created;
}

/**
 * Start-of-day health update: heal injuries due today, and relabel players as day-to-day once
 * they're within a few days of returning. Returns user-team players who came back.
 */
export function processRecoveries(save: SaveHandle, date: IsoDate, quiet: boolean): void {
  const { userTeamId, seasonEnd } = ctx(save);
  const open = save.db.select().from(injury).where(isNull(injury.actualReturn)).all();
  const back: string[] = [];
  for (const inj of open) {
    if (!inj.expectedReturn) continue;
    const left = diffDays(date, inj.expectedReturn as IsoDate);
    if (left <= 0) {
      save.db.update(injury).set({ actualReturn: date }).where(eq(injury.id, inj.id)).run();
      const other = openInjury(save, inj.playerId);
      save.db.update(player).set({ injuryStatus: other ? statusLabel(other.bodyPart, diffDays(date, other.expectedReturn as IsoDate), false) : 'HEALTHY' })
        .where(eq(player.personId, inj.playerId)).run();
      if (!other && teamOf(save, inj.playerId) === userTeamId) back.push(inj.playerId);
    } else {
      const label = statusLabel(inj.bodyPart, left, (inj.expectedReturn as IsoDate) > seasonEnd);
      save.db.update(player).set({ injuryStatus: label }).where(and(eq(player.personId, inj.playerId))).run();
    }
  }
  if (!quiet && back.length) {
    save.db.insert(inboxMessage).values({
      id: `return-${date}`, date, category: 'INJURY', from: 'Medical staff',
      subject: back.length === 1 ? `${fullName(save, back[0]!)} cleared to play` : `${back.length} players cleared to play`,
      body: back.map((id) => `${fullName(save, id)} has been cleared and is available for selection.`).join('\n'),
      actions: [], read: false, resolved: false,
    }).run();
  }
}

export type GameInjuryReport = { id: string; gameId: string; headline: string };

/** Roll injuries for everyone who played in a finished game. */
export function rollGameInjuries(save: SaveHandle, date: IsoDate, gameId: string, r: GameResult, backToBack: ReadonlySet<string>, quiet: boolean,
  onReport?: (report: GameInjuryReport) => void): void {
  const { saveSeed, userTeamId, seasonEnd } = ctx(save);
  const frequency = gameSettings(savedSettingsIfAny(save)).injuryFrequency;
  const rng = new Rng(deriveSeed(saveSeed, 'injury', gameId));
  const births = new Map<string, string | null>();
  // Phase 6 practice load (NORMAL = 1, so CPU teams and default saves are unchanged).
  const practice = practiceLevels(save);
  for (const p of r.playerLogs) {
    const minutes = p.courtTimeDs / 600;
    if (minutes <= 0) continue;
    const durability = preparedRead(save, playerAttributes, 'WHERE player_id = ? AND attr_key = ?').get(p.playerId, 'durability')?.current ?? 47.5;
    if (!births.has(p.playerId)) births.set(p.playerId, preparedRead(save, person, 'WHERE id = ?').get(p.playerId)?.birthDate ?? null);
    const age = ageOn(births.get(p.playerId) ?? null, date);
    const hazard = Math.min(1, injuryHazard({ minutes, durability, age, backToBack: backToBack.has(p.teamId), load: PRACTICE_EFFECTS[practice(p.teamId)].injury }) * frequency);
    if (rng.nextFloat() >= hazard) continue;

    const rolled = rollInjury(rng, age);
    const expectedReturn = addDays(date, rolled.daysOut);
    save.db.insert(injury).values({
      id: `inj-${gameId}-${p.playerId}`, playerId: p.playerId, class: rolled.class, bodyPart: rolled.bodyPart, gameId,
      dateOccurred: date, expectedReturn, actualReturn: null,
      permanentEffects: Object.keys(rolled.permanentEffects).length ? rolled.permanentEffects : null, earlyReturnOverride: false,
    }).run();
    const seasonEnding = expectedReturn > seasonEnd;
    save.db.update(player).set({ injuryStatus: statusLabel(rolled.bodyPart, rolled.daysOut, seasonEnding) }).where(eq(player.personId, p.playerId)).run();
    save.db.update(playerGameLog).set({ injuredInGame: true }).where(and(eq(playerGameLog.gameId, gameId), eq(playerGameLog.playerId, p.playerId))).run();
    // Task 4A5: a new injury clears the team's saved Active Lists for games not yet tipped off.
    clearSavedActiveLists(save, [p.teamId]);
    for (const [k, delta] of Object.entries(rolled.permanentEffects) as [AttributeKey, number][]) {
      const a = save.db.select().from(playerAttributes).where(and(eq(playerAttributes.playerId, p.playerId), eq(playerAttributes.attrKey, k))).get();
      if (!a) continue;
      save.db.update(playerAttributes).set({ current: Math.max(1, a.current + delta), potential: Math.max(1, a.potential + delta), lastDelta: delta, updatedAt: date })
        .where(and(eq(playerAttributes.playerId, p.playerId), eq(playerAttributes.attrKey, k))).run();
    }

    if (!quiet && p.teamId === userTeamId) {
      const games = Math.max(0, Math.round(rolled.daysOut / 2));
      const timeline = seasonEnding ? 'He is expected to miss the rest of the season.'
        : rolled.daysOut <= DAY_TO_DAY_MAX_DAYS ? 'He is day-to-day and can play through it if needed.'
        : `Expected return: ${expectedReturn} (about ${games} game${games === 1 ? '' : 's'}).`;
      const lasting = Object.keys(rolled.permanentEffects).length
        ? `\nThe staff expect lasting effects: ${Object.entries(rolled.permanentEffects).map(([k, v]) => `${k} ${v}`).join(', ')}.` : '';
      const id = `injury-${gameId}-${p.playerId}`;
      const headline = `${p.name} injured: ${rolled.bodyPart.toLowerCase()}${seasonEnding ? ' (season-ending)' : ''}`;
      save.db.insert(inboxMessage).values({
        id, date, category: 'INJURY', from: 'Medical staff', subject: headline,
        body: `${p.name} suffered a ${rolled.class.toLowerCase()} ${rolled.bodyPart.toLowerCase()} injury (${minutes.toFixed(0)} minutes played).\n${timeline}${lasting}`,
        actions: [{ id: 'box', label: 'Box score', kind: 'OPEN_GAME', payload: { gameId } }], read: false, resolved: false,
      }).run();
      onReport?.({ id, gameId, headline });
    }
  }
}
