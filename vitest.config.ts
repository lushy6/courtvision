import { defineConfig } from 'vitest/config';

/**
 * Wall-clock gates (GATE-8 25 ms/week, per-request/day budgets) and the heaviest real-league timeouts.
 * They run in their own group AFTER the parallel suite, one file at a time, so CPU contention from other
 * workers cannot fail them. Their limits are unchanged; only the scheduling differs.
 */
const TIMING = [
  'apps/server/src/world/service.test.ts',
  'apps/server/src/draft/scouting/scheduler.real.test.ts',
  'apps/server/src/offseason/readinessCache.test.ts',
  'apps/server/src/season/deadlineReminders.test.ts',
  'apps/server/src/season/replay.test.ts',
  'apps/server/src/season/seasonStatsWriter.test.ts',
  'apps/server/src/offseason/rfaSeason.seed*.test.ts',
  'packages/cba/src/stepienExchanges.test.ts',
  'apps/server/src/coaching/adjustments/season.test.ts',
];

const shared = {
  // Keep pre-v5 mock history semantics during the toolchain-only migration.
  clearMocks: false,
  // Real-dataset replay tests create several SQLite saves in one test. The v5
  // runner exceeds its 5s default even in an isolated two-file run on Windows.
  testTimeout: 15_000,
  environment: 'node',
} as const;

export default defineConfig({
  oxc: { jsx: { runtime: 'automatic' } },
  test: {
    // Each worker loads real-league SQLite saves; one per core (23 here) ran out of memory.
    maxWorkers: 8,
    projects: [
      { extends: true, test: { ...shared, name: 'suite', sequence: { groupOrder: 0 },
        include: ['packages/*/src/**/*.test.ts', 'tools/*/src/**/*.test.ts', 'apps/server/src/**/*.test.ts', 'apps/server/src/acceptance/**/*.spec.ts', 'apps/desktop/src/**/*.test.ts', 'apps/web/**/*.test.ts'],
        exclude: ['**/node_modules/**', '**/.next/**', ...TIMING] } },
      { extends: true, test: { ...shared, name: 'timing', sequence: { groupOrder: 1 }, include: TIMING, fileParallelism: false } },
    ],
  },
});
