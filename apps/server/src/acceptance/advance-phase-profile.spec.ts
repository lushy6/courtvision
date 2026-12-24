import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir, cpus } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import { openSaveDb } from '@nba/schema';
import * as engine from '@nba/engine';
import * as cba from '@nba/cba';
import * as hostModule from '../host.js';
import * as cpu from '../offseason/cpuFreeAgency.js';
import * as fa from '../offseason/freeAgency.js';
import * as snapshots from '../save/exhibition.js';
import * as replay from '../season/replay.js';
import { runSoak, SOAK_POLICY_VERSION } from '../soak/fiveSeasonSoak.js';
import { outcomesHash, saveClock } from '../soak/invariants.js';
import { DEFAULT_LEAGUE, DEFAULT_SCHEDULE } from '../paths.js';

// Opt-in diagnostics only. Inputs are backed up read-only; all writes go to a
// newly created temp directory. Generation uses unchanged AUTO_GM_V3 routes.
const mode = process.env.CV_PHASE_PROFILE;
const hashFile = async (path: string) => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
};
describe.skipIf(!mode)('public advance phase diagnostic', () => {
  it('captures reproducible fixtures or profiles one disposable public advance', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cv-phase-profile-'));
    const reportPath = join(root, 'report.json');
    const report: Record<string, unknown> = {
      root, startedUtc: new Date().toISOString(), mode,
      commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      dirtyState: execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim(),
      node: process.version, cpu: cpus()[0]?.model, policy: SOAK_POLICY_VERSION,
      leagueSha256: await hashFile(DEFAULT_LEAGUE), scheduleSha256: await hashFile(DEFAULT_SCHEDULE),
      harnessSha256: await hashFile(fileURLToPath(import.meta.url)),
      command: process.env.CV_PROFILE_COMMAND ?? null,
    };
    const persist = () => writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(`PHASE_PROFILE_REPORT ${reportPath}`);
    persist();
    try {
      if (mode === 'generate') {
        const seed = Number(process.env.CV_PROFILE_SEED ?? 41);
        const seasons = Number(process.env.CV_PROFILE_SEASONS ?? 10);
        expect(Number.isInteger(seasons) && seasons >= 1 && seasons <= 10).toBe(true);
        const fixtures: Record<string, unknown> = {};
        report.fixtures = fixtures; report.seed = seed; report.seasons = seasons;
        const original = hostModule.buildHost;
        vi.spyOn(hostModule, 'buildHost').mockImplementation(async options => {
          const host = await original(options);
          const inject = host.inject.bind(host) as (request: InjectOptions) => Promise<LightMyRequestResponse>;
          let source: string | undefined, initialSeason: number | undefined;
          const wrapped = async (request: InjectOptions) => {
            if (request.method === 'POST' && source && /\/api\/(advance|offseason\/(advance|rollover))$/.test(String(request.url))) {
              const save = openSaveDb(source, { readonly: true, migrate: false });
              try {
                const clock = saveClock(save);
                initialSeason ??= clock.season;
                const age = clock.season - initialSeason;
                const band = age === 0 ? 'early' : age === seasons - 1 ? 'late' : null;
                const rawPhase = cba.phaseAt(cba.buildLeagueCalendar(request.url === '/api/advance' ? clock.season : clock.season + 1), clock.date as `${number}-${number}-${number}`);
                const phase = String(request.url).endsWith('/rollover') ? 'rollover' : rawPhase.startsWith('REGULAR_SEASON') ? 'REGULAR_SEASON' : rawPhase;
                const supported = ['REGULAR_SEASON', 'FREE_AGENCY_OPEN', 'OFFSEASON_LATE', 'rollover'];
                const key = `${band}-${phase}`;
                if (band && supported.includes(phase) && !fixtures[key]) {
                  const path = join(root, `${key}.sqlite`);
                  await save.sqlite.backup(path);
                  fixtures[key] = { path, clock, sha256: await hashFile(path), beforeRequest: request };
                  persist(); console.log(`PHASE_FIXTURE ${key} ${clock.date} ${path}`);
                }
              } finally { save.close(); }
            }
            const response = await inject(request);
            if (request.method === 'POST' && request.url === '/api/saves' && response.statusCode < 300) {
              const names = readdirSync(options!.savesDir!).filter(name => name.endsWith('.sqlite'));
              expect(names).toHaveLength(1);
              source = join(options!.savesDir!, names[0]!);
            }
            return response;
          };
          host.inject = wrapped as unknown as typeof host.inject;
          return host;
        });
        const result = await runSoak({ seed, seasons, workDir: join(root, 'generation'), log: line => console.log(line) });
        report.generation = result; persist();
        expect(result.blocker, JSON.stringify(result.blocker)).toBeNull();
        expect(result.seasonsCompleted).toBe(seasons);
        expect(Object.keys(fixtures).some(key => key.startsWith('late-'))).toBe(true);
      } else {
        expect(['measure', 'prepare']).toContain(mode);
        const fixture = resolve(process.env.CV_PROFILE_FIXTURE ?? 'MISSING_FIXTURE');
        expect(existsSync(fixture)).toBe(true);
        report.fixture = fixture; report.fixtureSha256 = await hashFile(fixture);
        const savesDir = join(root, 'trial'); mkdirSync(savesDir);
        const input = new Database(fixture, { readonly: true, fileMustExist: true });
        try { await input.backup(join(savesDir, 'benchmark.sqlite')); } finally { input.close(); }
        const host = await hostModule.buildHost({ savesDir, leaguePath: DEFAULT_LEAGUE, autoload: 'benchmark', logger: false });
        const stats: Record<string, { calls: number; selfMs: number; inclusiveMs: number }> = {};
        const stack: { childMs: number }[] = [];
        let active = false;
        const timed = <T>(name: string, fn: () => T): T => {
          if (!active) return fn();
          const frame = { childMs: 0 }, start = performance.now(); stack.push(frame);
          try { return fn(); } finally {
            const elapsed = performance.now() - start; stack.pop();
            if (stack.length) stack[stack.length - 1]!.childMs += elapsed;
            const stat = stats[name] ??= { calls: 0, selfMs: 0, inclusiveMs: 0 };
            stat.calls++; stat.selfMs += elapsed - frame.childMs; stat.inclusiveMs += elapsed;
          }
        };
        const spy = (target: object, key: string, name: string) => {
          const original = (target as Record<string, (...args: unknown[]) => unknown>)[key]!;
          vi.spyOn(target as Record<string, (...args: unknown[]) => unknown>, key).mockImplementation(function (this: unknown, ...args: unknown[]) {
            return timed(name, () => original.apply(this, args));
          });
        };
        try {
          await host.inject({ method: 'GET', url: '/api/league' });
          if (mode === 'prepare') {
            const office = await host.inject({ method: 'GET', url: '/api/owner-office' });
            expect(office.statusCode).toBe(200);
            const committed = await host.inject({ method: 'POST', url: '/api/owner-office/commit', payload: {
              choice: 'STANDARD', stateVersion: office.json().stateVersion, requestId: 'soak-mandate-2026',
            } });
            expect(committed.statusCode).toBe(200);
            const path = join(root, 'prepared-regular.sqlite');
            const save = openSaveDb(join(savesDir, 'benchmark.sqlite'), { readonly: true, migrate: false });
            try { await save.sqlite.backup(path); report.clock = saveClock(save); } finally { save.close(); }
            report.preparedFixture = { path, sha256: await hashFile(path), action: 'AUTO_GM_V3 STANDARD preseason mandate' };
            persist(); console.log(JSON.stringify(report.preparedFixture));
            return;
          }
          spy(engine, 'simulateGame', 'gameEngine');
          spy(cpu, 'cpuOffers', 'cpuFreeAgency');
          spy(fa, 'teamSigningState', 'signingBooks');
          spy(cpu, 'rosterCounts', 'rosterCounts');
          spy(cba, 'validateSigning', 'capLegality');
          spy(cba, 'teamSalary', 'teamSalary');
          spy(snapshots, 'loadSnapshotContext', 'snapshots');
          spy(snapshots, 'buildTeamSnapshot', 'snapshots');
          spy(replay, 'saveSimInput', 'saveSimInput');
          spy(JSON, 'stringify', 'serialization');
          const probe = new Database(':memory:');
          const statementPrototype = Object.getPrototypeOf(probe.prepare('SELECT 1'));
          for (const method of ['all', 'get', 'run']) spy(statementPrototype, method, method === 'run' ? 'sqlWrite' : 'sqlRead');
          probe.close();
          const endpoint = process.env.CV_PROFILE_ENDPOINT ?? '/api/advance';
          const payload = { mode: process.env.CV_PROFILE_ADVANCE_MODE ?? 'week' };
          report.endpoint = endpoint; report.payload = payload;
          const start = performance.now(); active = true;
          let response: LightMyRequestResponse;
          try { response = await host.inject({ method: 'POST', url: endpoint, payload }); }
          finally { active = false; report.instrumentedWallMs = performance.now() - start; }
          report.status = response.statusCode; report.response = response.json();
          report.ranked = Object.entries(stats).sort((a, b) => b[1].selfMs - a[1].selfMs).map(([phase, costs]) => ({ phase, ...costs }));
          const save = openSaveDb(join(savesDir, 'benchmark.sqlite'), { readonly: true, migrate: false });
          try { report.clock = saveClock(save); report.outcomesHash = outcomesHash(save); } finally { save.close(); }
          persist();
          console.log(JSON.stringify({ reportPath, ranked: report.ranked, response: report.response, ms: report.instrumentedWallMs }));
          expect(response.statusCode).toBe(200);
        } finally { active = false; vi.restoreAllMocks(); await host.close(); }
      }
    } catch (error) { report.error = String(error); throw error; }
    finally { vi.restoreAllMocks(); persist(); }
  }, 12 * 60 * 60 * 1000);
});
