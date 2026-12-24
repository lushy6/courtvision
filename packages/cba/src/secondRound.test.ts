import { describe, expect, it } from 'vitest';
import { secondRoundOrder, type SecondRoundRecord } from './secondRound.js';

const rec = (teamId: string, wins: number, losses: number): SecondRoundRecord => ({ teamId, wins, losses });

describe('second-round order', () => {
  it('orders by inverse winning percentage, ignoring lottery luck', () => {
    // C won the lottery (first-round slot 1) but has the best record of the lottery teams.
    const r1 = ['C', 'A', 'B', 'D'];
    const records = [rec('A', 10, 72), rec('B', 20, 62), rec('C', 25, 57), rec('D', 60, 22)];
    expect(secondRoundOrder(records, r1)).toEqual({ order: ['A', 'B', 'C', 'D'] });
  });

  it('reverses the first-round order of tied teams (two- and three-way ties), never team ids', () => {
    const r1 = ['B', 'A', 'Z', 'C', 'Y', 'X'];
    const records = [rec('A', 20, 62), rec('B', 20, 62), rec('Z', 40, 42), rec('C', 40, 42), rec('Y', 40, 42), rec('X', 70, 12)];
    expect(secondRoundOrder(records, r1)).toEqual({ order: ['A', 'B', 'Y', 'C', 'Z', 'X'] });
  });

  it('compares percentages exactly with unequal games played', () => {
    // 1-1 and 2-2 tie; 2-1 is better than both.
    const r1 = ['P', 'Q', 'R'];
    expect(secondRoundOrder([rec('P', 1, 1), rec('Q', 2, 2), rec('R', 2, 1)], r1)).toEqual({ order: ['Q', 'P', 'R'] });
  });

  it('is unavailable without complete, unique records', () => {
    const r1 = ['A', 'B'];
    expect(secondRoundOrder([rec('A', 1, 1)], r1)).toEqual({ unavailable: expect.stringMatching(/B/) });
    expect(secondRoundOrder([rec('A', 1, 1), rec('B', 0, 0)], r1)).toEqual({ unavailable: expect.stringMatching(/B.*incomplete/) });
    expect(secondRoundOrder([rec('A', 1, 1), rec('A', 1, 1), rec('B', 1, 0)], r1)).toEqual({ unavailable: expect.stringMatching(/A/) });
    expect(secondRoundOrder([rec('A', 1, 1), rec('B', 1, 0), rec('C', 1, 0)], r1)).toEqual({ unavailable: expect.stringMatching(/C/) });
  });

  it('refuses a tie involving a penalty-moved first-round slot, but orders untied penalized teams', () => {
    const r1 = ['A', 'C', 'B'];
    expect(secondRoundOrder([rec('A', 1, 3), rec('B', 1, 3), rec('C', 3, 1)], r1, { penalizedTeamIds: ['B'] }))
      .toEqual({ unavailable: expect.stringMatching(/B.*penalty.*A/) });
    expect(secondRoundOrder([rec('A', 1, 3), rec('B', 0, 4), rec('C', 3, 1)], r1, { penalizedTeamIds: ['B'] })).toEqual({ order: ['B', 'A', 'C'] });
  });

  it('does not mutate its inputs', () => {
    const r1 = ['B', 'A']; const records = [rec('A', 1, 1), rec('B', 1, 1)];
    const before = JSON.stringify({ r1, records });
    secondRoundOrder(records, r1);
    expect(JSON.stringify({ r1, records })).toBe(before);
  });
});
