/** The 30 League franchises in this fictional league. Nicknames are invented; `id` is a city code. */

export type Conference = 'EAST' | 'WEST';
export type Division = 'ATLANTIC' | 'CENTRAL' | 'SOUTHEAST' | 'NORTHWEST' | 'PACIFIC' | 'SOUTHWEST';

export interface TeamMeta {
  id: string;
  /** Basketball-Reference franchise code (differs for BKN, CHA, PHX). */
  bbref: string;
  /** BoxScore Lab team code; defaults to `id`. Extend only where a code actually differs. */
  bsl: string;
  city: string;
  name: string;
  conference: Conference;
  division: Division;
}

const t = (id: string, city: string, name: string, conference: Conference, division: Division, bbref = id, bsl = id): TeamMeta => ({
  id,
  bbref,
  bsl,
  city,
  name,
  conference,
  division,
});

export const TEAMS: readonly TeamMeta[] = [
  t('BOS', 'Boston', 'Harbors', 'EAST', 'ATLANTIC'),
  t('BKN', 'Brooklyn', 'Ironworks', 'EAST', 'ATLANTIC', 'BRK'),
  t('NYK', 'New York', 'Sentinels', 'EAST', 'ATLANTIC'),
  t('PHI', 'Philadelphia', 'Foundry', 'EAST', 'ATLANTIC'),
  t('TOR', 'Toronto', 'Northstars', 'EAST', 'ATLANTIC'),
  t('CHI', 'Chicago', 'Gales', 'EAST', 'CENTRAL'),
  t('CLE', 'Cleveland', 'Forge', 'EAST', 'CENTRAL'),
  t('DET', 'Detroit', 'Motors', 'EAST', 'CENTRAL'),
  t('IND', 'Indiana', 'Racers', 'EAST', 'CENTRAL'),
  t('MIL', 'Milwaukee', 'Brewmasters', 'EAST', 'CENTRAL'),
  t('ATL', 'Atlanta', 'Phoenixes', 'EAST', 'SOUTHEAST'),
  t('CHA', 'Charlotte', 'Crowns', 'EAST', 'SOUTHEAST', 'CHO'),
  t('MIA', 'Miami', 'Tides', 'EAST', 'SOUTHEAST'),
  t('ORL', 'Orlando', 'Comets', 'EAST', 'SOUTHEAST'),
  t('WAS', 'Washington', 'Monuments', 'EAST', 'SOUTHEAST'),
  t('DEN', 'Denver', 'Summits', 'WEST', 'NORTHWEST'),
  t('MIN', 'Minnesota', 'Loons', 'WEST', 'NORTHWEST'),
  t('OKC', 'Oklahoma City', 'Twisters', 'WEST', 'NORTHWEST'),
  t('POR', 'Portland', 'Pines', 'WEST', 'NORTHWEST'),
  t('UTA', 'Utah', 'Peaks', 'WEST', 'NORTHWEST'),
  t('GSW', 'Golden State', 'Fog', 'WEST', 'PACIFIC'),
  t('LAC', 'LA', 'Breakers', 'WEST', 'PACIFIC'),
  t('LAL', 'Los Angeles', 'Stars', 'WEST', 'PACIFIC'),
  t('PHX', 'Phoenix', 'Scorch', 'WEST', 'PACIFIC', 'PHO'),
  t('SAC', 'Sacramento', 'Miners', 'WEST', 'PACIFIC'),
  t('DAL', 'Dallas', 'Wranglers', 'WEST', 'SOUTHWEST'),
  t('HOU', 'Houston', 'Orbit', 'WEST', 'SOUTHWEST'),
  t('MEM', 'Memphis', 'Blues', 'WEST', 'SOUTHWEST'),
  t('NOP', 'New Orleans', 'Brass', 'WEST', 'SOUTHWEST'),
  t('SAS', 'San Antonio', 'Missions', 'WEST', 'SOUTHWEST'),
];

const BY_BBREF = new Map(TEAMS.map((x) => [x.bbref, x]));

export function teamByBbref(code: string): TeamMeta | undefined {
  return BY_BBREF.get(code);
}
