import { describe, expect, it } from 'vitest';
import { divisionStandings } from './standings-board';

const row = (teamId: string, division: string, seed: number, wins: number, losses: number): Parameters<typeof divisionStandings>[0][number] => ({
  teamId, division, seed, wins, losses, conference: 'WEST', city: teamId, name: teamId, pct: wins / (wins + losses), gb: seed, rank: seed, gbView: seed,
  home: '0-0', away: '0-0', conf: '0-0', div: '0-0', last10: '0-0', streak: '', ppg: 0, oppg: 0, diff: 0, ortg: null, drtg: null, netRtg: null, pace: null,
});
describe('division standings', () => {
  it('ranks division teams and computes games back from that division leader, retaining conference seeds', () => {
    const rows = [row('LAL', 'PACIFIC', 4, 10, 5), row('DEN', 'NORTHWEST', 1, 12, 3), row('PHX', 'PACIFIC', 2, 11, 4), row('GSW', 'PACIFIC', 8, 8, 7)];
    expect(divisionStandings(rows, 'PACIFIC').map(r => [r.teamId, r.rank, r.gbView, r.seed])).toEqual([['PHX', 1, 0, 2], ['LAL', 2, 1, 4], ['GSW', 3, 3, 8]]);
    expect(rows.map(r => r.teamId)).toEqual(['LAL', 'DEN', 'PHX', 'GSW']);
    expect(divisionStandings(rows, null)).toEqual(rows);
  });
});
