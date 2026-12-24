const OFFSEASON = new Set(['POST_FINALS_PRE_DRAFT', 'DRAFT', 'PRE_FREE_AGENCY', 'MORATORIUM', 'FREE_AGENCY_OPEN', 'OFFSEASON_LATE']);
const DRAFT_ROOM = new Set(['POST_FINALS_PRE_DRAFT', 'DRAFT', 'PRE_FREE_AGENCY']);

/** Scouting and lottery projections remain useful throughout the season. */
export function navigationVisible(href: string, phase?: string): boolean {
  const path = href.split(/[?#]/)[0];
  if (path === '/draft/room') return DRAFT_ROOM.has(phase ?? '');
  if (path === '/offseason' || path === '/offseason/cap-plan') return OFFSEASON.has(phase ?? '');
  return true;
}
