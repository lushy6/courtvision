import { deriveSeed, Rng } from '@nba/core';

type Entrant = { playerId: string; name: string };
type Scored<T> = Entrant & { score: number; detail: T };

const byId = (a: Entrant, b: Entrant) => a.playerId.localeCompare(b.playerId);

function runContest<T extends Entrant, D>(entrants: T[], finalists: number, seed: number, round: (p: T, rng: Rng) => { score: number; detail: D }) {
  const rng = new Rng(seed);
  const play = (field: T[]): Scored<D>[] => field.map((p) => ({ playerId: p.playerId, name: p.name, ...round(p, rng) }))
    .sort((a, b) => b.score - a.score || byId(a, b));
  const qualifying = play(entrants);
  const byPlayer = new Map(entrants.map((p) => [p.playerId, p]));
  const final = play(qualifying.slice(0, finalists).map((p) => byPlayer.get(p.playerId)!));
  const { playerId, name } = final[0]!;
  return { seed, qualifying, final, winner: { playerId, name } };
}

export function simThreePointContest(players: readonly (Entrant & { fg3: number; attempts: number })[], saveSeed: number, season: number) {
  if (players.length < 8) return null;
  // Reward demonstrated volume with diminishing returns so shooting skill remains the main qualifier.
  const rank = (p: (typeof players)[number]) => p.fg3 + 2 * Math.log2(1 + p.attempts / 10);
  const entrants = [...players].sort((a, b) => rank(b) - rank(a) || byId(a, b)).slice(0, 8);
  return runContest(entrants, 3, deriveSeed(saveSeed, 'three-point-contest', season), (p, rng) => {
    const probability = 0.25 + 0.55 * (p.fg3 / 100);
    const moneyRack = 4;
    const racks = Array.from({ length: 5 }, (_, rack) => {
      let points = 0;
      for (let ball = 0; ball < 5; ball++) {
        if (rng.chance(probability)) points += rack === moneyRack || ball === 4 ? 2 : 1;
      }
      return points;
    });
    return { score: racks.reduce((sum, points) => sum + points, 0), detail: { racks, moneyRack } };
  });
}

export function simDunkContest(players: readonly (Entrant & { dunk: number; vertical: number })[], saveSeed: number, season: number) {
  if (players.length < 4) return null;
  const skill = (p: (typeof players)[number]) => 0.6 * p.dunk + 0.4 * p.vertical;
  const entrants = [...players].sort((a, b) => skill(b) - skill(a) || byId(a, b)).slice(0, 4);
  return runContest(entrants, 2, deriveSeed(saveSeed, 'dunk-contest', season), (p, rng) => {
    const execution = 8 + 0.02 * skill(p) + rng.nextNormal(0, 0.6);
    const judges = Array.from({ length: 5 }, () => Math.max(8, Math.min(10, Math.round(execution + rng.nextNormal(0, 0.45)))));
    return { score: judges.reduce((sum, points) => sum + points, 0), detail: { judges } };
  });
}
