/** Court floor art for the replay. `box` is the 94x50 ft playing surface (sidelines/baselines) in image pixels. */
export type CourtFloor = { src: string; width: number; height: number; box: readonly [x0: number, y0: number, x1: number, y1: number] };

const FLOOR: CourtFloor = { src: '/courts/floor.svg', width: 2080, height: 1200, box: [100, 100, 1980, 1100] };
const TEAM_IDS = 'ATL BKN BOS CHA CHI CLE DAL DEN DET GSW HOU IND LAC LAL MEM MIA MIL MIN NOP NYK OKC ORL PHI PHX POR SAC SAS TOR UTA WAS'.split(' ');
const HOME: Record<string, CourtFloor> = Object.fromEntries(TEAM_IDS.map((id) => [id, FLOOR]));
const CITY: Record<string, { floor: CourtFloor; dates: readonly string[] }> = {};
const ONE_NIGHT: typeof CITY = {};
const CLASSIC: typeof CITY = {};

export function courtFloor(homeTeamId: string, cupHomeCourt: boolean, date?: string): CourtFloor | undefined {
  if (cupHomeCourt) return HOME[homeTeamId];
  for (const special of [ONE_NIGHT[homeTeamId], CITY[homeTeamId], CLASSIC[homeTeamId]]) {
    if (special && date && special.dates.includes(date)) return special.floor;
  }
  return HOME[homeTeamId];
}

/** SVG <image> placement in court feet for a floor. */
export function floorPlacement(f: CourtFloor) {
  const [x0, y0, x1, y1] = f.box, sx = (x1 - x0) / 94, sy = (y1 - y0) / 50;
  return { x: -x0 / sx, y: -y0 / sy, width: f.width / sx, height: f.height / sy };
}
