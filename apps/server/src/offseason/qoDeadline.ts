import { buildLeagueCalendar } from '@nba/cba';
import { addDays } from '@nba/core';

/** GAME convention approved 2026-11-17: never hold the calendar past its final offseason day. */
export function qualifyingOfferConventionDate(season: number): string {
  const finalOffseasonDay = addDays(buildLeagueCalendar(season).keyDates.trainingCampOpen, -1);
  const octoberFirst = `${season}-10-01`;
  return finalOffseasonDay < octoberFirst ? finalOffseasonDay : octoberFirst;
}
