import type { LeagueFile } from '@nba/league-import';
import type { Trade } from '@nba/cba';
import { playerSeasonAdvanced, playerSeasonStats, rosterSlot, contract, contractYear, saveMeta, trade } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { capturePublicStats } from '../save/publicStats.js';
import { acceptanceFixture } from './acceptanceFixture.js';
import { commitTrade, validateTradeProposal } from './tradeService.js';

const proposal: Trade = { teams: ['A', 'B'], assets: [
  { kind: 'PLAYER', playerId: 'c', from: 'A', to: 'B' }, { kind: 'PLAYER', playerId: 'b', from: 'B', to: 'A' },
] };
function fixture(change?: (league: LeagueFile) => void) {
  const h = acceptanceFixture();
  h.db.update(contract).set({ teamId: 'A' }).where(eq(contract.playerId, 'c')).run();
  h.db.update(contractYear).set({ teamId: 'A' }).where(eq(contractYear.contractId, 'c-c')).run();
  h.db.update(rosterSlot).set({ teamId: 'A' }).where(eq(rosterSlot.playerId, 'c')).run();
  const league: LeagueFile = { meta: { formatVersion: 2, season: 2026, asOf: '2026-11-01', sources: ['https://www.basketball-reference.com/leagues/NBA_2026_advanced.html'] },
    teams: [], contracts: [], deadMoney: [], injuries: [], validation: [],
    players: ['b', 'c'].map(id => ({ id, name: id, teamId: null, positions: ['PG'], yos: 4, quality: {},
      stats: { 2025: { totals: { games: 73, mp: 1745 }, advanced: { bpm: id === 'c' ? 6 : 0 } } } })),
  };
  change?.(league);
  const meta = h.db.select().from(saveMeta).get()!;
  h.db.update(saveMeta).set({ settings: { ...meta.settings, publicStatsSource: capturePublicStats(league) } }).run();
  return h;
}

describe('prior-season creation snapshot acceptance fallback', () => {
  it('uses all-team historical evidence with current authoritative owners and commits through the real gate', () => {
    const h = fixture();
    try {
      const before = h.sqlite.serialize();
      const v = validateTradeProposal(h, proposal);
      expect(v).toMatchObject({ committable: true, acceptance: { accepted: true } });
      expect(h.sqlite.serialize()).toEqual(before);
      expect(commitTrade(h, { proposal, expectedVersion: v.version, idempotencyKey: 'prior-season' })).toMatchObject({ applied: true });
      expect(h.db.select().from(trade).all()).toHaveLength(1);
      expect(h.db.select().from(playerSeasonStats).all()).toEqual([]);
      expect(h.db.select().from(playerSeasonAdvanced).all()).toEqual([]);
      expect(h.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, 'c')).get()!.teamId).toBe('B');
    } finally { h.close(); }
  });

  it.each(['bpm', 'minutes', 'games', 'sample', 'range', 'prior', 'date', 'no-sources'])('fails closed for missing/invalid historical %s', reason => {
    const h = fixture(league => {
      const p = league.players.find(p => p.id === 'c')!;
      if (reason === 'bpm') delete p.stats[2025]!.advanced!.bpm;
      if (reason === 'minutes') delete p.stats[2025]!.totals!.mp;
      if (reason === 'games') delete p.stats[2025]!.totals!.games;
      if (reason === 'sample') p.stats[2025]!.totals!.mp = 499;
      if (reason === 'range') p.stats[2025]!.advanced!.bpm = 99;
      if (reason === 'prior') p.stats = { 2024: p.stats[2025]! };
      if (reason === 'date') league.meta.asOf = '2027-01-01';
      if (reason === 'no-sources') league.meta.sources = [];
    });
    try { expect(validateTradeProposal(h, proposal).acceptance).toBeUndefined(); }
    finally { h.close(); }
  });

  it.each(['partial', 'dirty', 'insufficient', 'wrong-owner', 'complete'])('current-season %s evidence takes precedence, even when unusable', reason => {
    const h = fixture();
    try {
      h.db.insert(playerSeasonAdvanced).values({ playerId: 'c', teamId: reason === 'wrong-owner' ? 'B' : 'A', season: 2026, seasonType: 'REGULAR_SEASON',
        dirty: reason === 'dirty', computedAt: '2026-12-20', bpm: -10 }).run();
      if (reason !== 'partial') h.db.insert(playerSeasonStats).values({ playerId: 'c', teamId: 'A', season: 2026, seasonType: 'REGULAR_SEASON',
        gp: 20, gs: 20, secondsDs: reason === 'insufficient' ? 600 : 600_000, pts: 0, fgm: 0, fga: 0, fg3m: 0, fg3a: 0, ftm: 0, fta: 0,
        orb: 0, drb: 0, ast: 0, stl: 0, blk: 0, tov: 0, pf: 0, plusMinus: 0 }).run();
      const v = validateTradeProposal(h, proposal);
      expect(v.committable).toBe(false);
      if (reason === 'complete') expect(v.acceptance?.accepted).toBe(false);
      else expect(v.acceptance).toBeUndefined();
    } finally { h.close(); }
  });

  it('legacy saves remain unavailable and snapshot changes invalidate a preview', () => {
    const h = fixture();
    try {
      const v = validateTradeProposal(h, proposal);
      expect(v.committable).toBe(true);
      h.db.update(saveMeta).set({ settings: {} }).run();
      expect(validateTradeProposal(h, proposal).acceptance).toBeUndefined();
      expect(() => commitTrade(h, { proposal, expectedVersion: v.version, idempotencyKey: 'stale-source' })).toThrow(expect.objectContaining({ code: 'STALE_TRADE' }));
    } finally { h.close(); }
  });

  it('still rejects stale ownership after players move teams', () => {
    const h = fixture();
    try {
      h.db.update(rosterSlot).set({ teamId: 'B' }).where(eq(rosterSlot.playerId, 'c')).run();
      expect(validateTradeProposal(h, proposal).committable).toBe(false);
    } finally { h.close(); }
  });
});
