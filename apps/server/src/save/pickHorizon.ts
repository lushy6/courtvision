/** Keep inventory and trade/Stepien windows on the same existing cap-year convention. */
export function nextTradableDraftYear(season: number, date: string, phase: string): number {
  const capSeason = date >= `${season + 1}-07-01` ? season + 1 : season;
  return capSeason + (capSeason === season && ['DRAFT', 'PRE_FREE_AGENCY'].includes(phase) ? 2 : 1);
}
