import { buildLeagueCalendar } from '@nba/cba';
import { addDays, type IsoDate } from '@nba/core';
import type { SaveHandle } from '@nba/schema';
import { readNamespace, writeNamespace } from '../save/namespaceStore.js';

/**
 * All-Star 3A, slice 1: one saved, versioned event definition per season.
 * Dates come from the official schedule when the season is in OFFICIAL_SCHEDULES (opening season), otherwise
 * from a labelled CourtVision calendar convention. No official 2027 selection/game format was found, so every
 * season uses the versioned conference-based CourtVision format until an official one is verified.
 * Written at save creation and idempotently before an advance (never inside rollover); never rewritten once saved.
 */
export const ALL_STAR_NAMESPACE = 'allStar';
export const RISING_STARS_TEAMS = { EAST: 'Team 1', WEST: 'Team 2' } as const;
export const ALL_STAR_EVENT_VERSION = 'ALL_STAR_EVENT_V1';
export const COURTVISION_FORMAT = {
  version: 'COURTVISION_CONFERENCE_V1', label: 'CourtVision format',
  summary: 'East vs West, 12 players per conference: 5 starters and 7 reserves (CourtVision convention, not the official League format).',
  perConference: 12, starters: 5, reserves: 7,
} as const;
export const CALENDAR_CONVENTION = { kind: 'COURTVISION_CONVENTION' as const, rule: 'Game on the first Sunday on or after February 15; weekend Friday to Sunday.' };

/** Officially sourced schedules, keyed by season (the season year in which the regular season starts). */
export const OFFICIAL_SCHEDULES: Readonly<Record<number, { game: IsoDate; weekendStart: IsoDate; host: string; url: string; verifiedOn: IsoDate }>> = {
  2026: { game: '2027-02-21' as IsoDate, weekendStart: '2027-02-19' as IsoDate, host: 'Phoenix', url: 'https://www.nba.com/allstar/2027/schedule', verifiedOn: '2026-11-19' as IsoDate },
};

export interface AllStarEvent {
  version: typeof ALL_STAR_EVENT_VERSION; season: number; game: IsoDate; weekendStart: IsoDate; weekendEnd: IsoDate; host: string | null;
  dateSource: { kind: 'OFFICIAL'; url: string; verifiedOn: IsoDate } | typeof CALENDAR_CONVENTION;
  format: typeof COURTVISION_FORMAT; createdOn: IsoDate;
}
type Namespace = { events?: Record<string, AllStarEvent> };

export function allStarEvent(save: SaveHandle, season: number): AllStarEvent | null {
  return ((readNamespace(save, 'allStar') as Namespace | undefined)?.events?.[String(season)]) ?? null;
}

/** Pure: the definition a season would get today. */
export function defineAllStarEvent(season: number, createdOn: IsoDate): AllStarEvent {
  const o = OFFICIAL_SCHEDULES[season];
  const game = o?.game ?? buildLeagueCalendar(season).keyDates.allStarGame;
  return { version: ALL_STAR_EVENT_VERSION, season, game, weekendStart: o?.weekendStart ?? addDays(game, -2), weekendEnd: game, host: o?.host ?? null,
    dateSource: o ? { kind: 'OFFICIAL', url: o.url, verifiedOn: o.verifiedOn } : CALENDAR_CONVENTION, format: COURTVISION_FORMAT, createdOn };
}

/** Idempotent; inside the caller's write transaction. Returns the saved event (existing one untouched). */
export function ensureAllStarEvent(save: SaveHandle, season: number, date: IsoDate): AllStarEvent {
  const existing = allStarEvent(save, season);
  if (existing) return existing;
  if (!save.sqlite.inTransaction) throw new Error('The All-Star event is saved only inside a write transaction');
  const ev = defineAllStarEvent(season, date);
  { const cur = (readNamespace(save, 'allStar') ?? {}) as Namespace; writeNamespace(save, 'allStar', { ...cur, events: { ...(cur.events ?? {}), [String(season)]: ev } }); }
  return ev;
}

export function weekendSimOpen(event: AllStarEvent, today: IsoDate): boolean {
  return today >= event.weekendStart && today < buildLeagueCalendar(event.season).keyDates.regularSeasonEnd;
}

/** Read model for the event page / Calendar / League Today. "Sim to All-Star" stops the day before the weekend. */
export function allStarView(save: SaveHandle, season: number, today: IsoDate) {
  const ev = allStarEvent(save, season);
  if (!ev) return { available: false as const, reason: 'The All-Star event for this season is created on the next advance.' };
  const simTo = addDays(ev.weekendStart, -1);
  return { available: true as const, event: ev, status: today < ev.weekendStart ? 'UPCOMING' as const : today <= ev.weekendEnd ? 'WEEKEND' as const : 'COMPLETE' as const,
    simTo: today < simTo ? { date: simTo, label: 'Sim to All-Star' } : null,
    dateLabel: ev.dateSource.kind === 'OFFICIAL' ? `Official League schedule${ev.host ? ` · ${ev.host}` : ''}` : 'CourtVision calendar convention' };
}
