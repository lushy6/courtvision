import { addDays, type IsoDate } from '@nba/core';
import { buildLeagueCalendar } from '@nba/cba';

/** The next league calendar event after `from` (the "To next event" advance target and its label). */
export function nextSeasonEvent(season: number, from: string): { date: IsoDate; label: string } | null {
  const k = buildLeagueCalendar(season).keyDates;
  const events: [string, string][] = [
    [k.rookieExtensionDeadline, 'Extension deadline'], [k.cupFinal, 'League Cup Final'], [k.tradeDeadline, 'Trade deadline'], [addDays(k.regularSeasonEnd, 1), 'Play-In Tournament'], [k.playoffsStart, 'Playoffs']];
  const next = events.filter(([d]) => d > from).sort(([a], [b]) => a.localeCompare(b))[0];
  return next ? { date: next[0] as IsoDate, label: next[1] } : null;
}
