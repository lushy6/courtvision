/**
 * Development League affiliates by parent team. Names are invented for the public copy; static
 * reference data, never written to the save.
 */
export interface GLeagueAffiliate {
  name: string;
  city: string;
}

export const G_LEAGUE_AFFILIATES_SOURCE = 'Invented affiliate names; not in the league file';

export const G_LEAGUE_AFFILIATES: Readonly<Record<string, GLeagueAffiliate>> = {
  ATL: { name: 'College Park Phoenixes', city: 'College Park, GA' },
  BOS: { name: 'Portland Harbors', city: 'Portland, ME' },
  BKN: { name: 'Uniondale Ironworks', city: 'Uniondale, NY' },
  CHA: { name: 'Greensboro Crowns', city: 'Greensboro, NC' },
  CHI: { name: 'Hoffman Estates Gales', city: 'Hoffman Estates, IL' },
  CLE: { name: 'Cleveland Forge', city: 'Cleveland, OH' },
  DAL: { name: 'Frisco Wranglers', city: 'Frisco, TX' },
  DEN: { name: 'Grand Rapids Summits', city: 'Grand Rapids, MI' },
  DET: { name: 'Detroit Motors', city: 'Detroit, MI' },
  GSW: { name: 'Santa Cruz Fog', city: 'Santa Cruz, CA' },
  HOU: { name: 'Edinburg Orbit', city: 'Edinburg, TX' },
  IND: { name: 'Noblesville Racers', city: 'Noblesville, IN' },
  LAC: { name: 'Oceanside Breakers', city: 'Oceanside, CA' },
  LAL: { name: 'El Segundo Stars', city: 'El Segundo, CA' },
  MEM: { name: 'Southaven Blues', city: 'Southaven, MS' },
  MIA: { name: 'Sioux Falls Tides', city: 'Sioux Falls, SD' },
  MIL: { name: 'Oshkosh Brewmasters', city: 'Oshkosh, WI' },
  MIN: { name: 'Des Moines Loons', city: 'Des Moines, IA' },
  NOP: { name: 'Birmingham Brass', city: 'Birmingham, AL' },
  NYK: { name: 'White Plains Sentinels', city: 'White Plains, NY' },
  OKC: { name: 'Oklahoma City Twisters', city: 'Oklahoma City, OK' },
  ORL: { name: 'Kissimmee Comets', city: 'Kissimmee, FL' },
  PHI: { name: 'Wilmington Foundry', city: 'Wilmington, DE' },
  PHX: { name: 'Phoenix Scorch', city: 'Phoenix, AZ' },
  POR: { name: 'Portland Pines', city: 'Portland, OR' },
  SAC: { name: 'Stockton Miners', city: 'Stockton, CA' },
  SAS: { name: 'Austin Missions', city: 'Austin, TX' },
  TOR: { name: 'Mississauga Northstars', city: 'Mississauga, ON' },
  UTA: { name: 'Salt Lake City Peaks', city: 'Salt Lake City, UT' },
  WAS: { name: 'Washington Monuments', city: 'Washington, DC' },
};
