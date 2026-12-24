import { describe, expect, it } from 'vitest';
import { compareMarketPlayers, type MarketSortRow } from './market-sort';

const player = (name: string, extra: Partial<MarketSortRow> = {}): MarketSortRow => ({
  name, playerId: name, age: 25, ovr: 70, potential: 80, ask: 3_000_000,
  minimumSalary: 2_000_000, yos: 3, positions: ['PG'], priorTeamId: null, route: null, reason: null, schemeFit: null, ...extra,
});
describe('free-agent pool ordering', () => {
  it('supports both directions for player metrics without treating missing ratings as zero', () => {
    const rows = [player('Unknown', { potential: null }), player('High', { potential: 90 }), player('Low', { potential: 60 })];
    expect([...rows].sort(compareMarketPlayers('potential', 'desc')).map(p => p.name)).toEqual(['High', 'Low', 'Unknown']);
    expect([...rows].sort(compareMarketPlayers('potential', 'asc')).map(p => p.name)).toEqual(['Low', 'High', 'Unknown']);
  });
  it('orders asking price, experience, position and signability independently', () => {
    const a = player('A', { ask: 8_000_000, yos: 8, positions: ['C'], route: 'MINIMUM' });
    const b = player('B', { ask: 2_000_000, yos: 1, positions: ['SG'] });
    for (const key of ['ask', 'yos', 'availability'] as const) expect(compareMarketPlayers(key, 'desc')(a, b)).toBeLessThan(0);
    expect(compareMarketPlayers('position', 'asc')(a, b)).toBeGreaterThan(0);
  });
  it('breaks tied metrics by name then identity, keeping unknown teams last in either direction', () => {
    expect(compareMarketPlayers('ovr', 'desc')(player('A'), player('B'))).toBeLessThan(0);
    expect(compareMarketPlayers('team', 'desc')(player('A'), player('B', { priorTeamId: 'BOS' }))).toBeGreaterThan(0);
  });
});
