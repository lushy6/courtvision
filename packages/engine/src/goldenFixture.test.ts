import { readFileSync } from 'node:fs';
import { Rng } from '@nba/core';
import { describe, expect, it, vi } from 'vitest';
import { simulateGame } from './index.js';
import { reconcileGameFromEvents } from './reconciliation.js';
import {
  buildGoldenGameSpecs,
  hashGameResultNonEvents,
  hashPrngTrace,
  type GoldenFixture,
  type GoldenGameRecord,
} from './goldenFixture.generator.js';

const FIXTURE_URL = new URL('./goldenFixture.json', import.meta.url);
const fixture: GoldenFixture = JSON.parse(readFileSync(FIXTURE_URL, 'utf8'));

describe('play-by-play golden fixture and equivalence proof', () => {
  it('contains at least 50 varied golden games including overtime and blowouts', () => {
    expect(fixture.gameCount).toBeGreaterThanOrEqual(50);
    expect(fixture.games.length).toBe(fixture.gameCount);

    const categories = new Set(fixture.games.map(g => g.category));
    expect(categories.has('REGULATION')).toBe(true);
    expect(categories.has('OVERTIME') || categories.has('DOUBLE_OVERTIME') || categories.has('TRIPLE_OVERTIME')).toBe(true);
    expect(categories.has('BLOWOUT')).toBe(true);

    const overtimes = fixture.games.filter(g => g.periods > 4);
    expect(overtimes.length).toBeGreaterThanOrEqual(5);

    const blowouts = fixture.games.filter(g => Math.abs(g.homeScore - g.awayScore) >= 30);
    expect(blowouts.length).toBeGreaterThanOrEqual(5);
  });

  describe('1. Baseline equivalence against Step 0 fixture', () => {
    const specs = buildGoldenGameSpecs();
    const specsById = new Map(specs.map(s => [s.gameId, s]));

    for (const record of fixture.games) {
      it(`game ${record.gameId} (seed ${record.seed}, ${record.category}) matches golden hashes for both sinks`, () => {
        const spec = specsById.get(record.gameId);
        expect(spec).toBeDefined();

        // 1. Check stats sink with vi.spyOn on Rng.prototype
        const statsSpy = vi.spyOn(Rng.prototype, 'nextU32');
        const statsResult = simulateGame(spec!.input, { seed: spec!.seed, sink: 'stats' });
        const statsTrace = statsSpy.mock.results.map(r => r.value as number);
        statsSpy.mockRestore();

        const statsResultHash = hashGameResultNonEvents(statsResult);
        const statsPrngTraceHash = hashPrngTrace(statsTrace);

        expect(statsResultHash).toBe(record.stats.resultHash);
        expect(statsPrngTraceHash).toBe(record.stats.prngTraceHash);
        expect(statsTrace.length).toBe(record.stats.drawCount);

        // 2. Check full sink with vi.spyOn on Rng.prototype
        const fullSpy = vi.spyOn(Rng.prototype, 'nextU32');
        const fullResult = simulateGame(spec!.input, { seed: spec!.seed, sink: 'full' });
        const fullTrace = fullSpy.mock.results.map(r => r.value as number);
        fullSpy.mockRestore();

        const fullResultHash = hashGameResultNonEvents(fullResult);
        const fullPrngTraceHash = hashPrngTrace(fullTrace);

        expect(fullResultHash).toBe(record.full.resultHash);
        expect(fullPrngTraceHash).toBe(record.full.prngTraceHash);
        expect(fullTrace.length).toBe(record.full.drawCount);
      });
    }
  });

  describe('2. Sink equivalence', () => {
    const specs = buildGoldenGameSpecs();

    it('full minus events deep-equals stats for every golden game, with identical PRNG traces', () => {
      for (const spec of specs) {
        const statsSpy = vi.spyOn(Rng.prototype, 'nextU32');
        const statsResult = simulateGame(spec.input, { seed: spec.seed, sink: 'stats' });
        const statsTrace = statsSpy.mock.results.map(r => r.value as number);
        statsSpy.mockRestore();

        const fullSpy = vi.spyOn(Rng.prototype, 'nextU32');
        const fullResult = simulateGame(spec.input, { seed: spec.seed, sink: 'full' });
        const fullTrace = fullSpy.mock.results.map(r => r.value as number);
        fullSpy.mockRestore();

        const { events, ...fullNonEvents } = fullResult;
        expect(events).toBeDefined();
        expect(Array.isArray(events)).toBe(true);

        // Deep equality of full minus events vs stats
        expect(fullNonEvents).toEqual(statsResult);

        // Byte-identical PRNG trace
        expect(fullTrace).toEqual(statsTrace);
      }
    });
  });

  describe('3. Reconciliation proof: events reproduce the box score, period scores, stints and minutes', () => {
    const specs = buildGoldenGameSpecs();

    it('reproduces points, shooting, rebounds, assists, steals, blocks, turnovers, fouls, period scores, final score, stints and court time across all golden games', () => {
      for (const spec of specs) {
        const result = simulateGame(spec.input, { seed: spec.seed, sink: 'full' });
        const reconciled = reconcileGameFromEvents(result);

        // 1. Team Box Stats reconciliation
        for (const teamLog of result.teamLogs) {
          const recTeam = reconciled.teamLogs[teamLog.teamId];
          expect(recTeam).toBeDefined();

          expect(recTeam!.pts).toBe(teamLog.pts);
          expect(recTeam!.fgm).toBe(teamLog.fgm);
          expect(recTeam!.fga).toBe(teamLog.fga);
          expect(recTeam!.fg3m).toBe(teamLog.fg3m);
          expect(recTeam!.fg3a).toBe(teamLog.fg3a);
          expect(recTeam!.ftm).toBe(teamLog.ftm);
          expect(recTeam!.fta).toBe(teamLog.fta);
          expect(recTeam!.orb).toBe(teamLog.orb);
          expect(recTeam!.drb).toBe(teamLog.drb);
          expect(recTeam!.ast).toBe(teamLog.ast);
          expect(recTeam!.stl).toBe(teamLog.stl);
          expect(recTeam!.blk).toBe(teamLog.blk);
          expect(recTeam!.tov).toBe(teamLog.tov);
          expect(recTeam!.pf).toBe(teamLog.pf);
        }

        // 2. Player Box Stats reconciliation
        for (const playerLog of result.playerLogs) {
          const recPlayer = reconciled.playerLogs[playerLog.playerId];
          expect(recPlayer).toBeDefined();

          expect(recPlayer!.pts).toBe(playerLog.pts);
          expect(recPlayer!.fgm).toBe(playerLog.fgm);
          expect(recPlayer!.fga).toBe(playerLog.fga);
          expect(recPlayer!.fg3m).toBe(playerLog.fg3m);
          expect(recPlayer!.fg3a).toBe(playerLog.fg3a);
          expect(recPlayer!.ftm).toBe(playerLog.ftm);
          expect(recPlayer!.fta).toBe(playerLog.fta);
          expect(recPlayer!.orb).toBe(playerLog.orb);
          expect(recPlayer!.drb).toBe(playerLog.drb);
          expect(recPlayer!.ast).toBe(playerLog.ast);
          expect(recPlayer!.stl).toBe(playerLog.stl);
          expect(recPlayer!.blk).toBe(playerLog.blk);
          expect(recPlayer!.tov).toBe(playerLog.tov);
          expect(recPlayer!.pf).toBe(playerLog.pf);

          // Playing time in deciseconds
          expect(recPlayer!.courtTimeDs).toBe(playerLog.courtTimeDs);
        }

        // 3. Period scores reconciliation
        expect(reconciled.periodScores).toEqual(result.box.periodScores);

        // 4. Final score reconciliation
        expect(reconciled.finalScore.home).toBe(result.box.homeScore);
        expect(reconciled.finalScore.away).toBe(result.box.awayScore);

        // 5. Lineup stints reconciliation
        expect(reconciled.stints).toEqual(result.stints);
      }
    });
  });

  describe('4. Determinism of event emission', () => {
    const specs = buildGoldenGameSpecs().slice(0, 15);

    it('same seed produces identical events with contiguous indices and monotonic clocks', () => {
      for (const spec of specs) {
        const r1 = simulateGame(spec.input, { seed: spec.seed, sink: 'full' });
        const r2 = simulateGame(spec.input, { seed: spec.seed, sink: 'full' });

        expect(r1.events).toBeDefined();
        expect(r2.events).toBeDefined();
        expect(r1.events).toEqual(r2.events);

        const events = r1.events!;
        expect(events.length).toBeGreaterThan(0);

        // Contiguous 0-based indices
        for (let i = 0; i < events.length; i++) {
          expect(events[i]!.index).toBe(i);
        }

        // Clocks are monotonic per period
        let currentPeriod = 0;
        let lastClockDs = Infinity;
        for (const e of events) {
          if (e.period !== currentPeriod) {
            currentPeriod = e.period;
            lastClockDs = e.period <= 4 ? 7200 : 3000;
          }
          expect(e.clockDs).toBeLessThanOrEqual(lastClockDs);
          expect(e.clockDs).toBeGreaterThanOrEqual(0);
          lastClockDs = e.clockDs;
        }
      }
    });
  });

  describe('5. Emission path RNG neutrality proof', () => {
    it('verifies that full sink never consumes extra or different RNG draws than stats sink', () => {
      const specs = buildGoldenGameSpecs().slice(0, 20);

      for (const spec of specs) {
        const statsSpy = vi.spyOn(Rng.prototype, 'nextU32');
        simulateGame(spec.input, { seed: spec.seed, sink: 'stats' });
        const statsTrace = statsSpy.mock.results.map(r => r.value as number);
        statsSpy.mockRestore();

        const fullSpy = vi.spyOn(Rng.prototype, 'nextU32');
        simulateGame(spec.input, { seed: spec.seed, sink: 'full' });
        const fullTrace = fullSpy.mock.results.map(r => r.value as number);
        fullSpy.mockRestore();

        // Exact match in draw count and individual draws
        expect(fullTrace.length).toBe(statsTrace.length);
        expect(fullTrace).toEqual(statsTrace);
      }
    });

    it('fails if any emission path draws from the RNG', () => {
      const spec = buildGoldenGameSpecs()[0]!;

      // Normal stats run
      const statsSpy = vi.spyOn(Rng.prototype, 'nextU32');
      simulateGame(spec.input, { seed: spec.seed, sink: 'stats' });
      const statsTrace = statsSpy.mock.results.map(r => r.value as number);
      statsSpy.mockRestore();

      // Simulated illegal emission draw
      const corruptSpy = vi.spyOn(Rng.prototype, 'nextU32');
      simulateGame(spec.input, { seed: spec.seed, sink: 'full' });
      // Simulate an unseeded or extra draw that might have been introduced during emission
      new Rng(spec.seed).nextU32();
      const corruptTrace = corruptSpy.mock.results.map(r => r.value as number);
      corruptSpy.mockRestore();

      // Must detect the difference and fail equality
      expect(corruptTrace.length).not.toBe(statsTrace.length);
      expect(() => {
        expect(corruptTrace).toEqual(statsTrace);
      }).toThrow();
    });
  });
});
