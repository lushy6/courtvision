import type { PlayerSimView } from '@nba/engine';
import type { Position } from '@nba/schema/enums';
import { describe, expect, it } from 'vitest';
import { defaultRotation } from './exhibition.js';

const p = (id: string, pos: Position): PlayerSimView => ({
  playerId: id, name: id, positions: [pos], heightIn: 78, attrs: new Int16Array(32).fill(50),
  freshness: 100, available: true, usage: 20, threePointTendency: 0.35,
});

describe('defaultRotation', () => {
  const players = [p('w1', 'SF'), p('w2', 'SF'), p('w3', 'SG'), p('w4', 'SF'), p('w5', 'SF'), p('c1', 'C'), p('g1', 'PG'), p('tw', 'PF'), ...['b1', 'b2', 'b3', 'b4'].map((id) => p(id, 'SF'))];
  const ovr = new Map([['w1', 90], ['w2', 85], ['w4', 82], ['w5', 81], ['w3', 80], ['c1', 75], ['g1', 74], ['tw', 95], ['b1', 70], ['b2', 69], ['b3', 68], ['b4', 67]]);
  const r = defaultRotation(players, ovr, new Set(['tw']));

  it('uses ten players and exactly 240 minutes; best player gets the most', () => {
    expect(r.players).toHaveLength(10);
    expect(r.players.reduce((s, x) => s + x.targetMinutes, 0)).toBeCloseTo(240, 9);
    expect(r.players[0]!.playerId).toBe('w1');
    expect(r.players[0]!.targetMinutes).toBe(35);
  });

  it('keeps two-way players out while standard players are available', () => {
    expect(r.players.some((x) => x.playerId === 'tw')).toBe(false);
  });

  it('starts at least one guard and one big', () => {
    const starters = r.players.filter((x) => x.starter).map((x) => x.playerId);
    expect(starters).toHaveLength(5);
    expect(starters).toContain('c1');
    expect(starters.some((id) => id === 'w3' || id === 'g1')).toBe(true);
  });

  it('rescales a short bench to 240 minutes', () => {
    const seven = defaultRotation(players.slice(0, 7), ovr);
    expect(seven.players.reduce((s, x) => s + x.targetMinutes, 0)).toBeCloseTo(240, 9);
  });
});
