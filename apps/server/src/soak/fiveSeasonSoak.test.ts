import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compareRuns, holdToRenounce, rolloverRefillCandidates, runSoak } from './fiveSeasonSoak.js';

// GATE-8 seed 41 regression: CHI's $62.5M of unrenounced own holds pushed its owner-policy payroll to
// the first apron, every minimum came back ILLEGAL_OFFER, and it opened S2027 with 11 standard contracts.
describe('AUTO_GM_V1 step 8b hold renunciation', () => {
  const fa = (playerId: string, priorTeamId: string, amount: number | null, extra: Record<string, unknown> = {}) =>
    ({ playerId, priorTeamId, signedTeamId: null, capHold: amount === null ? null : { amount, renounced: false }, ...extra });
  it('picks the largest unrenounced hold on an unsigned own free agent', () => {
    const pool = [fa('clownno01', 'CHI', 16242102), fa('essenno01', 'CHI', 17103600), fa('mitchda01', 'CHI', 14880000),
      fa('bigother', 'BOS', 40000000), fa('signed', 'CHI', 50000000, { signedTeamId: 'CHI' }),
      fa('gone', 'CHI', 60000000, { capHold: { amount: 60000000, renounced: true } }), fa('nohold', 'CHI', null)];
    expect(holdToRenounce(pool, 'CHI')).toBe('essenno01');
    expect(holdToRenounce(pool.filter(f => f.playerId !== 'essenno01'), 'CHI')).toBe('clownno01');
  });
  it('returns null when nothing can be renounced, and breaks ties by id', () => {
    expect(holdToRenounce([fa('a', 'BOS', 5), fa('b', 'CHI', null)], 'CHI')).toBeNull();
    expect(holdToRenounce([fa('z', 'CHI', 7), fa('y', 'CHI', 7)], 'CHI')).toBe('y');
  });
});

// Seed 41 S2034: one retirement at the rollover left CHI (the user) with 13 standard contracts; only CPU teams are refilled.
describe('AUTO_GM_V1 step 9b rollover refill', () => {
  const p = (playerId: string, ovr: number | null, route: string | null) => ({ playerId, ovr, route, minimumSalary: 3_000_000 });
  it('takes only minimum-route market players, best first, ties by id', () => {
    const market = { open: true, team: { standardContracts: 13 }, players: [p('b', 60, 'MINIMUM'), p('hi', 90, 'NT_MLE'), p('a', 60, 'MINIMUM'), p('top', 70, 'MINIMUM'), p('none', 99, null), p('unrated', null, 'MINIMUM')] };
    expect(rolloverRefillCandidates(market).map(x => x.playerId)).toEqual(['top', 'a', 'b', 'unrated']);
  });
  it('returns nothing while the market is closed', () => {
    expect(rolloverRefillCandidates({ open: false, team: null, players: [] })).toEqual([]);
    expect(rolloverRefillCandidates(undefined)).toEqual([]);
  });
});

/**
 * Opt-in five-season soak (Phase 5 acceptance gate; measurement only). Skipped in the normal suite.
 *
 *   NBA_SOAK=1 [NBA_SOAK_SEED=41] [NBA_SOAK_SEASONS=5] npx vitest run apps/server/src/soak
 *
 * It passes only when every requested season completes through the public routes, every boundary
 * invariant holds, and a fresh replay of the first season yields the same outcomes hashes. A blocked
 * run fails with the recorded blocker; see docs/handoffs/five-season-soak.md for the CLI and report.
 */
const enabled = process.env.NBA_SOAK === '1';
const seed = Number(process.env.NBA_SOAK_SEED ?? 41);
const seasons = Number(process.env.NBA_SOAK_SEASONS ?? 5);

describe.skipIf(!enabled)(`five-season soak (seed ${seed})`, () => {
  it(`completes ${seasons} seasons with every invariant holding and a deterministic replay`, async () => {
    const dir = mkdtempSync(join(tmpdir(), `nba-soak-test-${seed}-`));
    try {
      const main = await runSoak({ seed, seasons, workDir: join(dir, 'main') });
      const replay = await runSoak({ seed, seasons: 1, workDir: join(dir, 'replay') });
      const failed = main.boundaries.flatMap(b => b.checks.filter(c => !c.pass).map(c => `${b.label}: ${c.name}: ${c.detail}`));
      expect(failed).toEqual([]);
      const det = compareRuns(main, replay);
      expect(det.compared).toBeGreaterThan(0);
      expect(det.firstMismatch).toBeNull();
      expect(main.blocker, JSON.stringify(main.blocker)).toBeNull();
      expect(main.seasonsCompleted).toBe(seasons);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 6 * 60 * 60 * 1000);
});
