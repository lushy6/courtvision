import { describe, expect, it } from 'vitest';
import type { BoxPlayerDto } from '@nba/server/api';
import { sortBoxPlayers } from './team-box';
const players = [
  { name: 'First', minutes: 30, pts: 10, orb: 2, drb: 3, ast: 8 },
  { name: 'Second', minutes: 20, pts: 25, orb: 4, drb: 5, ast: 2 },
] as BoxPlayerDto[];
describe('box-score stat sorting', () => {
  it('sorts points, combined rebounds and assists in either direction without mutating data', () => {
    expect(sortBoxPlayers(players, 1, true)[0]?.name).toBe('Second');
    expect(sortBoxPlayers(players, 5, true)[0]?.name).toBe('Second');
    expect(sortBoxPlayers(players, 6, true)[0]?.name).toBe('First');
    expect(sortBoxPlayers(players, 1, false)[0]?.name).toBe('First');
    expect(players[0]?.name).toBe('First');
  });
});
