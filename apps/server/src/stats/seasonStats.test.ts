import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  contract,
  contractYear,
  game,
  openSaveDb,
  playerGameLog,
  playerSeasonAdvanced,
  playerSeasonStats,
  rosterSlot,
  saveMeta,
  teamGameLog,
} from '@nba/schema';
import type { Trade } from '@nba/cba';
import { acceptanceFixture } from '../transactions/acceptanceFixture.js';
import { validateTradeProposal } from '../transactions/tradeService.js';
import {
  aggregateGameStats,
  recomputeSeasonAdvanced,
  recomputeSeasonStats,
} from './seasonStats.js';

describe('Season Stats and BPM Writer (Lane E, slice 1)', () => {
  function makeGame(
    save: any,
    gameId: string,
    opts: {
      date?: string;
      status?: 'FINAL' | 'SCHEDULED';
      homeScore?: number;
      awayScore?: number;
      homeTeamId?: string;
      awayTeamId?: string;
    } = {},
  ) {
    const homeTeamId = opts.homeTeamId ?? 'A';
    const awayTeamId = opts.awayTeamId ?? 'B';
    const status = opts.status ?? 'FINAL';
    const homeScore = opts.homeScore ?? 105;
    const awayScore = opts.awayScore ?? 98;

    save.db
      .insert(game)
      .values({
        id: gameId,
        season: 2026,
        seasonType: 'REGULAR_SEASON',
        date: opts.date ?? '2026-11-01',
        homeTeamId,
        awayTeamId,
        neutralSite: false,
        status,
        isPlayoffs: false,
        isCupGame: false,
        userInvolved: false,
        homeScore: status === 'FINAL' ? homeScore : null,
        awayScore: status === 'FINAL' ? awayScore : null,
        periods: 4,
      })
      .run();

    if (status === 'FINAL') {
      save.db
        .insert(teamGameLog)
        .values({
          gameId,
          teamId: homeTeamId,
          season: 2026,
          isHome: true,
          pts: homeScore,
          fgm: 38,
          fga: 82,
          fg3m: 11,
          fg3a: 28,
          ftm: 18,
          fta: 22,
          orb: 9,
          drb: 33,
          ast: 24,
          stl: 7,
          blk: 5,
          tov: 11,
          pf: 16,
          possessionsExact: 98,
          possessionsEstimate: 98,
          chances: 98,
          teamRebounds: 4,
          timeoutsUsed: 5,
          teamFoulsByPeriod: [4, 4, 4, 4],
          lineScore: [25, 27, 26, 27],
        })
        .run();

      save.db
        .insert(teamGameLog)
        .values({
          gameId,
          teamId: awayTeamId,
          season: 2026,
          isHome: false,
          pts: awayScore,
          fgm: 36,
          fga: 84,
          fg3m: 10,
          fg3a: 30,
          ftm: 16,
          fta: 20,
          orb: 8,
          drb: 31,
          ast: 21,
          stl: 6,
          blk: 4,
          tov: 13,
          pf: 19,
          possessionsExact: 98,
          possessionsEstimate: 98,
          chances: 98,
          teamRebounds: 3,
          timeoutsUsed: 6,
          teamFoulsByPeriod: [5, 4, 5, 5],
          lineScore: [24, 25, 24, 25],
        })
        .run();
    }
  }

  function addPlayerLog(
    save: any,
    gameId: string,
    playerId: string,
    teamId: string,
    oppId: string,
    overrides: Partial<typeof playerGameLog.$inferInsert> = {},
  ) {
    save.db
      .insert(playerGameLog)
      .values({
        gameId,
        playerId,
        season: 2026,
        teamId,
        opponentId: oppId,
        isHome: true,
        started: true,
        role: 'STARTER',
        secondsPlayedDs: 21_600, // 36 minutes
        pts: 20,
        fgm: 8,
        fga: 15,
        fg3m: 2,
        fg3a: 5,
        ftm: 2,
        fta: 3,
        orb: 1,
        drb: 4,
        ast: 6,
        stl: 2,
        blk: 1,
        tov: 2,
        pf: 2,
        plusMinus: 7,
        onCourtTeamPoss: 75,
        onCourtOppPoss: 75,
        onCourtPtsFor: 80,
        onCourtPtsAgainst: 73,
        fouledOut: false,
        injuredInGame: false,
        ...overrides,
      })
      .run();
  }

  describe('Requirement 1: Aggregation & Idempotency', () => {
    it('exact counting totals match summed game logs', () => {
      const s = acceptanceFixture();
      try {
        makeGame(s, 'g1', { homeScore: 105, awayScore: 98 });
        addPlayerLog(s, 'g1', 'c', 'A', 'B', {
          pts: 20,
          fga: 15,
          ast: 6,
          secondsPlayedDs: 21_600,
        });

        makeGame(s, 'g2', { homeScore: 110, awayScore: 100 });
        addPlayerLog(s, 'g2', 'c', 'A', 'B', {
          pts: 25,
          fga: 18,
          ast: 9,
          secondsPlayedDs: 22_800,
        });

        aggregateGameStats(s, 'g1');
        aggregateGameStats(s, 'g2');

        const row = s.db
          .select()
          .from(playerSeasonStats)
          .where(eq(playerSeasonStats.playerId, 'c'))
          .get()!;

        expect(row).toBeDefined();
        expect(row.gp).toBe(2);
        expect(row.gs).toBe(2);
        expect(row.pts).toBe(45);
        expect(row.fga).toBe(33);
        expect(row.ast).toBe(15);
        expect(row.secondsDs).toBe(44_400);
      } finally {
        s.close();
      }
    });

    it('multi-team splits: traded players retain separate team rows with correct splits', () => {
      const s = acceptanceFixture();
      try {
        // Player 'c' plays 2 games for team A
        makeGame(s, 'g1', { homeTeamId: 'A', awayTeamId: 'B' });
        addPlayerLog(s, 'g1', 'c', 'A', 'B', { pts: 18, secondsPlayedDs: 18_000 });

        makeGame(s, 'g2', { homeTeamId: 'A', awayTeamId: 'B' });
        addPlayerLog(s, 'g2', 'c', 'A', 'B', { pts: 22, secondsPlayedDs: 20_000 });

        aggregateGameStats(s, 'g1');
        aggregateGameStats(s, 'g2');

        // Player 'c' gets traded to team B and plays 1 game for team B
        makeGame(s, 'g3', { homeTeamId: 'B', awayTeamId: 'A' });
        addPlayerLog(s, 'g3', 'c', 'B', 'A', { pts: 30, secondsPlayedDs: 24_000 });

        aggregateGameStats(s, 'g3');

        const rows = s.db
          .select()
          .from(playerSeasonStats)
          .where(eq(playerSeasonStats.playerId, 'c'))
          .all();

        expect(rows).toHaveLength(2);

        const teamARow = rows.find((r) => r.teamId === 'A')!;
        expect(teamARow).toBeDefined();
        expect(teamARow.gp).toBe(2);
        expect(teamARow.pts).toBe(40);
        expect(teamARow.secondsDs).toBe(38_000);

        const teamBRow = rows.find((r) => r.teamId === 'B')!;
        expect(teamBRow).toBeDefined();
        expect(teamBRow.gp).toBe(1);
        expect(teamBRow.pts).toBe(30);
        expect(teamBRow.secondsDs).toBe(24_000);
      } finally {
        s.close();
      }
    });

    it('replay & idempotency: re-running aggregation never double-counts', () => {
      const s = acceptanceFixture();
      try {
        makeGame(s, 'g1');
        addPlayerLog(s, 'g1', 'c', 'A', 'B', { pts: 22, fga: 16 });

        aggregateGameStats(s, 'g1');
        const firstPass = s.db
          .select()
          .from(playerSeasonStats)
          .where(eq(playerSeasonStats.playerId, 'c'))
          .get()!;

        // Aggregate again for the exact same game
        aggregateGameStats(s, 'g1');
        const secondPass = s.db
          .select()
          .from(playerSeasonStats)
          .where(eq(playerSeasonStats.playerId, 'c'))
          .get()!;

        expect(secondPass).toEqual(firstPass);
        expect(secondPass.pts).toBe(22);
        expect(secondPass.gp).toBe(1);
      } finally {
        s.close();
      }
    });

    it('injected-failure rollback leaves no partial rows', () => {
      const s = acceptanceFixture();
      try {
        makeGame(s, 'g1');
        addPlayerLog(s, 'g1', 'c', 'A', 'B', { pts: 20 });

        expect(() => {
          s.sqlite.transaction(() => {
            aggregateGameStats(s, 'g1');
            throw new Error('Simulated failure during game commit');
          })();
        }).toThrow('Simulated failure');

        const rows = s.db.select().from(playerSeasonStats).all();
        expect(rows).toHaveLength(0);
      } finally {
        s.close();
      }
    });

    it('rejects games that are not FINAL', () => {
      const s = acceptanceFixture();
      try {
        makeGame(s, 'g1', { status: 'SCHEDULED' });
        expect(() => aggregateGameStats(s, 'g1')).toThrow('status is SCHEDULED, expected FINAL');
      } finally {
        s.close();
      }
    });
  });

  describe('Requirement 2 & 3: Advanced metrics & Dirty flag lifecycle', () => {
    it('marks advanced rows dirty when new games are aggregated, and clears dirty on recompute', () => {
      const s = acceptanceFixture();
      try {
        makeGame(s, 'g1');
        addPlayerLog(s, 'g1', 'c', 'A', 'B', { pts: 20 });

        aggregateGameStats(s, 'g1');
        const advDirty = s.db
          .select()
          .from(playerSeasonAdvanced)
          .where(eq(playerSeasonAdvanced.playerId, 'c'))
          .get()!;

        expect(advDirty.dirty).toBe(true);
        expect(advDirty.computedAt).toBeNull();

        // Batch recompute
        recomputeSeasonAdvanced(s, 2026, 'REGULAR_SEASON');

        const advClean = s.db
          .select()
          .from(playerSeasonAdvanced)
          .where(eq(playerSeasonAdvanced.playerId, 'c'))
          .get()!;

        expect(advClean.dirty).toBe(false);
        expect(advClean.computedAt).toBe('2026-12-20');
        expect(typeof advClean.bpm).toBe('number');
        expect(typeof advClean.tsPct).toBe('number');
        expect(typeof advClean.usgPct).toBe('number');

        // New game aggregated marks row dirty again
        makeGame(s, 'g2');
        addPlayerLog(s, 'g2', 'c', 'A', 'B', { pts: 22 });
        aggregateGameStats(s, 'g2');

        const advDirtyAgain = s.db
          .select()
          .from(playerSeasonAdvanced)
          .where(eq(playerSeasonAdvanced.playerId, 'c'))
          .get()!;

        expect(advDirtyAgain.dirty).toBe(true);
      } finally {
        s.close();
      }
    });

    it('null handling: DNP / 0-minute players produce null advanced metrics cleanly', () => {
      const s = acceptanceFixture();
      try {
        makeGame(s, 'g1');
        addPlayerLog(s, 'g1', 'c', 'A', 'B', {
          secondsPlayedDs: 0,
          pts: 0,
          fga: 0,
          fgm: 0,
          fta: 0,
          dnpReason: "Coach's decision",
        });

        aggregateGameStats(s, 'g1');
        recomputeSeasonAdvanced(s, 2026, 'REGULAR_SEASON');

        const statsRow = s.db
          .select()
          .from(playerSeasonStats)
          .where(eq(playerSeasonStats.playerId, 'c'))
          .get()!;
        expect(statsRow.gp).toBe(0);
        expect(statsRow.secondsDs).toBe(0);

        const advRow = s.db
          .select()
          .from(playerSeasonAdvanced)
          .where(eq(playerSeasonAdvanced.playerId, 'c'))
          .get()!;

        expect(advRow.dirty).toBe(false);
        expect(advRow.tsPct).toBeNull();
        expect(advRow.efgPct).toBeNull();
        expect(advRow.usgPct).toBeNull();
        expect(advRow.ortg).toBeNull();
        expect(advRow.bpm).toBeNull();
      } finally {
        s.close();
      }
    });
  });

  describe('Disk reopen persistence', () => {
    it('persists aggregated stats and advanced metrics through close and disk reopen', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nba-stats-reopen-'));
      const dbPath = path.join(tmpDir, 'test.db');

      try {
        const h = acceptanceFixture();
        fs.writeFileSync(dbPath, h.sqlite.serialize());
        h.close();

        const s = openSaveDb(dbPath);
        try {
          makeGame(s, 'g1');
          addPlayerLog(s, 'g1', 'c', 'A', 'B', { pts: 25, fga: 18, secondsPlayedDs: 20_000 });
          aggregateGameStats(s, 'g1');
          recomputeSeasonAdvanced(s, 2026, 'REGULAR_SEASON');
        } finally {
          s.close();
        }

        // Reopen from disk
        const reopened = openSaveDb(dbPath);
        try {
          const stats = reopened.db
            .select()
            .from(playerSeasonStats)
            .where(eq(playerSeasonStats.playerId, 'c'))
            .get()!;
          expect(stats).toBeDefined();
          expect(stats.pts).toBe(25);
          expect(stats.secondsDs).toBe(20_000);

          const adv = reopened.db
            .select()
            .from(playerSeasonAdvanced)
            .where(eq(playerSeasonAdvanced.playerId, 'c'))
            .get()!;
          expect(adv).toBeDefined();
          expect(adv.dirty).toBe(false);
          expect(typeof adv.bpm).toBe('number');
        } finally {
          reopened.close();
        }
      } finally {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          // ignore transient cleanup lock on Windows
        }
      }
    });
  });

  describe('Acceptance compatibility fixture', () => {
    it('trades pass real acceptance gate using aggregated current-season stats', () => {
      const s = acceptanceFixture();
      try {
        // Ensure player 'c' is on team A (user team), player 'b' on team B (counterparty)
        s.db.update(contract).set({ teamId: 'A' }).where(eq(contract.playerId, 'c')).run();
        s.db.update(contractYear).set({ teamId: 'A' }).where(eq(contractYear.contractId, 'c-c')).run();
        s.db.update(rosterSlot).set({ teamId: 'A' }).where(eq(rosterSlot.playerId, 'c')).run();

        // Generate 15 games for Team A and 15 games for Team B so each has >= 10 GP and >= 500 minutes (300,000 ds)
        for (let i = 1; i <= 15; i++) {
          const gameId = `compat-g${i}`;
          makeGame(s, gameId, {
            homeTeamId: 'A',
            awayTeamId: 'B',
            date: `2026-11-${String(i).padStart(2, '0')}`,
            homeScore: 104,
            awayScore: 102,
          });

          // Player c on Team A: solid guard numbers (21,600 ds = 36 min/game -> 15 * 21,600 = 324,000 ds = 540 min)
          addPlayerLog(s, gameId, 'c', 'A', 'B', {
            pts: 22,
            fga: 16,
            fgm: 8,
            ast: 7,
            secondsPlayedDs: 21_600,
          });

          // Player b on Team B: solid center numbers (21,600 ds = 36 min/game -> 15 * 21,600 = 324,000 ds = 540 min)
          addPlayerLog(s, gameId, 'b', 'B', 'A', {
            pts: 16,
            fga: 10,
            fgm: 7,
            orb: 3,
            drb: 8,
            blk: 2,
            secondsPlayedDs: 21_600,
          });

          aggregateGameStats(s, gameId);
        }

        // Recompute advanced metrics (dirty=false, computedAt set to save's currentDate 2026-12-20)
        recomputeSeasonAdvanced(s, 2026, 'REGULAR_SEASON');

        // Check that each traded player has exactly one current-season row in both tables
        const statsC = s.db.select().from(playerSeasonStats).where(eq(playerSeasonStats.playerId, 'c')).all();
        const statsB = s.db.select().from(playerSeasonStats).where(eq(playerSeasonStats.playerId, 'b')).all();
        expect(statsC).toHaveLength(1);
        expect(statsB).toHaveLength(1);
        expect(statsC[0]!.gp).toBe(15);
        expect(statsB[0]!.gp).toBe(15);
        expect(statsC[0]!.secondsDs).toBeGreaterThanOrEqual(500 * 600);
        expect(statsB[0]!.secondsDs).toBeGreaterThanOrEqual(500 * 600);

        const advC = s.db.select().from(playerSeasonAdvanced).where(eq(playerSeasonAdvanced.playerId, 'c')).all();
        const advB = s.db.select().from(playerSeasonAdvanced).where(eq(playerSeasonAdvanced.playerId, 'b')).all();
        expect(advC).toHaveLength(1);
        expect(advB).toHaveLength(1);
        expect(advC[0]!.dirty).toBe(false);
        expect(advB[0]!.dirty).toBe(false);
        expect(advC[0]!.bpm).not.toBeNull();
        expect(advB[0]!.bpm).not.toBeNull();

        // Now evaluate the trade proposal between Team A and Team B
        const proposal: Trade = {
          teams: ['A', 'B'],
          assets: [
            { kind: 'PLAYER', playerId: 'c', from: 'A', to: 'B' },
            { kind: 'PLAYER', playerId: 'b', from: 'B', to: 'A' },
          ],
        };

        const preview = validateTradeProposal(s, proposal);

        // Verification: The acceptance reader successfully processes the authoritative current-season rows
        // without throwing COUNTERPARTY_ACCEPTANCE_UNAVAILABLE!
        expect(preview.blockers.some((b) => b.code === 'COUNTERPARTY_ACCEPTANCE_UNAVAILABLE')).toBe(false);
        expect(preview.acceptance).toBeDefined();

        // Verification: The acceptance reader successfully processes the authoritative current-season rows
        // without throwing COUNTERPARTY_ACCEPTANCE_UNAVAILABLE!
        expect(preview.blockers.some((b) => b.code === 'COUNTERPARTY_ACCEPTANCE_UNAVAILABLE')).toBe(false);
        expect(preview.acceptance).toBeDefined();
      } finally {
        s.close();
      }
    });
  });
});
