import { describe, expect, it } from 'vitest';
import type { Trade } from '@nba/cba';
import { playerSeasonAdvanced, playerSeasonStats } from '@nba/schema';
import { acceptanceFixture } from './acceptanceFixture.js';
import { counterpartyAcceptance } from './acceptance.js';
import { inspect, commitTrade } from './tradeService.js';

function fixture() {
  const s = acceptanceFixture();
  for (const [id, teamId] of [['b', 'B'], ['c', 'C']]) {
    s.db.insert(playerSeasonAdvanced).values({ playerId: id!, teamId: teamId!, season: 2026, seasonType: 'REGULAR_SEASON', dirty: false, bpm: 0 }).run();
    s.db.insert(playerSeasonStats).values({ playerId: id!, teamId: teamId!, season: 2026, seasonType: 'REGULAR_SEASON', gp: 20, gs: 20, secondsDs: 360000, pts: 100, fgm: 40, fga: 80, fg3m: 10, fg3a: 30, ftm: 10, fta: 12, orb: 5, drb: 20, ast: 30, stl: 5, blk: 2, tov: 10, pf: 20, plusMinus: 0 }).run();
  }
  return s;
}
const pair: Trade = { teams: ['A', 'B'], assets: [{ kind: 'PLAYER', playerId: 'b', from: 'B', to: 'A' }] };
describe('multi-team acceptance isolation', () => {
  it('preserves the two-team adapter result and rejection receipt on replay', () => {
    const s = fixture();
    try {
      const i = inspect(s, pair);
      const financials = { cap: i.lf.cap, minimumSalary: i.lf.minSalaryByYOS[0]! };
      const old = counterpartyAcceptance(s, pair, i.meta, i.preview.season, i.models, financials, { nextDraftYear: i.ctx.nextDraftYear });
      expect(i.preview.acceptance).toEqual(old.evaluation);
      expect(counterpartyAcceptance(s, pair, i.meta, i.preview.season, i.models, financials, { targetTeamId: 'B', nextDraftYear: i.ctx.nextDraftYear })).toEqual(old);
      expect(i.preview).not.toHaveProperty('acceptances');
      const before = s.sqlite.serialize();
      const cmd = { proposal: pair, expectedVersion: i.preview.version, idempotencyKey: 'pair' };
      expect(() => commitTrade(s, cmd)).toThrow(); expect(() => commitTrade(s, cmd)).toThrow();
      expect(s.sqlite.serialize()).toEqual(before);
    } finally { s.close(); }
  });
  it('ignores nonincident cash and blocks the whole proposal with the rejecting team identity', () => {
    const s = fixture();
    try {
      const p: Trade = { teams: ['A', 'B', 'C'], assets: [{ kind: 'PLAYER', playerId: 'b', from: 'B', to: 'A' }, { kind: 'PLAYER', playerId: 'c', from: 'C', to: 'B' }, { kind: 'CASH', amount: 500, from: 'A', to: 'C' }] };
      const i = inspect(s, p);
      const financials = { cap: i.lf.cap, minimumSalary: i.lf.minSalaryByYOS[0]! };
      const result = counterpartyAcceptance(s, p, i.meta, i.preview.season, i.models, financials, { targetTeamId: 'B', nextDraftYear: i.ctx.nextDraftYear });
      const trimmed = { ...p, assets: p.assets.filter(a => a.from === 'B' || a.to === 'B') };
      expect(counterpartyAcceptance(s, trimmed, i.meta, i.preview.season, i.models, financials, { targetTeamId: 'B', nextDraftYear: i.ctx.nextDraftYear })).toEqual(result);
      expect(inspect(s, p).preview).toEqual(i.preview);
      expect(i.preview.committable).toBe(false);
      expect(i.preview.blockers).toContainEqual(expect.objectContaining({ teamId: 'C', code: expect.stringMatching(/^COUNTERPARTY_/) }));
      const before = s.sqlite.serialize();
      expect(() => commitTrade(s, { proposal: p, expectedVersion: i.preview.version, idempotencyKey: 'multi-blocked' })).toThrow();
      expect(s.sqlite.serialize()).toEqual(before);
    } finally { s.close(); }
  });
});
