import { deriveSeed, type IsoDate } from '@nba/core';
import { GAME_ENGINE_VERSION } from '@nba/engine';
import { person, player, playerSeasonStats, rosterSlot, type SaveHandle } from '@nba/schema';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { loadSnapshotContext, playerSimViews } from '../save/exhibition.js';
import { SaveReader } from '../save/readModel.js';
import { savedMetaColumns } from '../save/settingsMemo.js';
import { simDunkContest, simThreePointContest } from './contests.js';
import { allStarEvent, weekendSimOpen } from './event.js';
import { simulateRisingStars, type EventRosters } from './game.js';
import { emptySeasonAllStar, putSeasonAllStar, seasonAllStar } from './selection.js';

export const WEEKEND_EVENTS = ['rising-stars', 'three-point-contest', 'dunk-contest'] as const;
type WeekendEvent = (typeof WEEKEND_EVENTS)[number];
export type WeekendResults = {
  'rising-stars'?: NonNullable<ReturnType<typeof risingStars>>;
  'three-point-contest'?: NonNullable<ReturnType<typeof simThreePointContest>>;
  'dunk-contest'?: NonNullable<ReturnType<typeof simDunkContest>>;
};

function healthyRoster(save: SaveHandle) {
  return save.db.select({ playerId: player.personId, teamId: rosterSlot.teamId, yos: player.yos,
    firstName: person.firstName, lastName: person.lastName }).from(rosterSlot)
    .innerJoin(player, eq(player.personId, rosterSlot.playerId))
    .innerJoin(person, eq(person.id, player.personId))
    .where(and(eq(player.injuryStatus, 'HEALTHY'), isNull(player.retiredSeason))).all();
}

function risingStars(save: SaveHandle, field: ReturnType<typeof healthyRoster>, ctx: ReturnType<typeof loadSnapshotContext>, saveSeed: number, season: number, today: IsoDate) {
  const young = field.filter((p) => p.yos === 0 || p.yos === 1);
  if (young.length < 20) return null;
  const ratings = new SaveReader(save).ratings(young.map((p) => p.playerId));
  const overall = (id: string) => ratings.get(id)?.overall ?? 0;
  const draft = young.sort((a, b) => overall(b.playerId) - overall(a.playerId) || a.playerId.localeCompare(b.playerId)).slice(0, 20);
  const views = new Map(playerSimViews(save, draft.map((p) => p.playerId), ctx).map((p) => [p.playerId, p]));
  const rosters: EventRosters['rosters'] = { EAST: [], WEST: [] };
  for (const [i, p] of draft.entries()) {
    const conference = i % 2 === 0 ? 'EAST' : 'WEST';
    const view = views.get(p.playerId)!;
    rosters[conference].push({ playerId: p.playerId, teamId: p.teamId, name: view.name, conference,
      starter: i < 10, view: { ...view, attrs: [...view.attrs] } });
  }
  const result = simulateRisingStars(season, { rosters, engineVersion: GAME_ENGINE_VERSION, home: season % 2 === 0 ? 'WEST' : 'EAST',
    seed: deriveSeed(saveSeed, 'rising-stars', season) }, today);
  const display = (side: keyof typeof rosters) => rosters[side].map(({ playerId, name, teamId }) => ({ playerId, name, teamId }));
  return { ...result, rosters: { EAST: display('EAST'), WEST: display('WEST') } };
}

function threePointVolume(save: SaveHandle, season: number) {
  return new Map(save.db.select({ playerId: playerSeasonStats.playerId, attempts: sql<number>`sum(${playerSeasonStats.fg3a})` })
    .from(playerSeasonStats).where(and(eq(playerSeasonStats.season, season), eq(playerSeasonStats.seasonType, 'REGULAR_SEASON')))
    .groupBy(playerSeasonStats.playerId).all().map((p) => [p.playerId, p.attempts]));
}

export function simAllStarWeekend(save: SaveHandle, season: number, today: IsoDate, requested: WeekendEvent | 'weekend') {
  return save.sqlite.transaction(() => {
    const event = allStarEvent(save, season);
    if (!event || !weekendSimOpen(event, today)) {
      return { ok: false as const, reason: 'These events can be simulated from the start of All-Star Weekend until the day before the final day of the regular season.' };
    }
    const record = seasonAllStar(save, season) ?? emptySeasonAllStar(season);
    const results = { ...record.weekend };
    const events = requested === 'weekend' ? WEEKEND_EVENTS : [requested];
    if (events.every((id) => results[id])) return { ok: true as const, results, skipped: [] as string[] };

    const field = healthyRoster(save);
    const ctx = loadSnapshotContext(save, today);
    const { saveSeed } = savedMetaColumns(save);
    const candidates = field.map(({ playerId, firstName, lastName }) => ({ playerId, name: `${firstName} ${lastName}`.trim() }));
    const attr = (id: string, key: string) => ctx.attributes.get(id)?.get(key) ?? 50;
    // 'Sim Weekend' runs every event that can be played; one short field does not block the others.
    const skipped: string[] = [];
    const unavailable = (reason: string) => { skipped.push(reason); return requested === 'weekend' ? null : { ok: false as const, reason }; };
    for (const id of events) {
      if (results[id]) continue;
      if (id === 'rising-stars') {
        const result = risingStars(save, field, ctx, saveSeed, season, today);
        if (!result) { const fail = unavailable('Rising Stars needs 20 healthy, rostered rookies or sophomores.'); if (fail) return fail; continue; }
        results[id] = result;
      } else if (id === 'three-point-contest') {
        const volume = threePointVolume(save, season);
        const result = simThreePointContest(candidates.map((p) => ({ ...p, attempts: volume.get(p.playerId) ?? 0,
          fg3: 0.8 * attr(p.playerId, 'catchShoot3') + 0.2 * attr(p.playerId, 'pullUp3') })), saveSeed, season);
        if (!result) { const fail = unavailable('The 3-Point Contest needs 8 healthy, rostered players.'); if (fail) return fail; continue; }
        results[id] = result;
      } else {
        const result = simDunkContest(candidates.map((p) => ({ ...p, dunk: attr(p.playerId, 'rimFinishing'),
          vertical: attr(p.playerId, 'vertical') })), saveSeed, season);
        if (!result) { const fail = unavailable('The Dunk Contest needs 4 healthy, rostered players.'); if (fail) return fail; continue; }
        results[id] = result;
      }
    }
    if (skipped.length === events.filter((id) => !record.weekend?.[id]).length) return { ok: false as const, reason: skipped.join(' ') };
    putSeasonAllStar(save, { ...record, weekend: results });
    return { ok: true as const, results, skipped };
  }).immediate();
}
