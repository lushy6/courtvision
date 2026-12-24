import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { Session } from 'node:inspector';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { buildHost } from '../host.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { acknowledgeContractReminders } from '../soak/deadlinePolicy.js';

import * as cup from '../season/cup.js';
import * as chemistry from '../chemistry/service.js';
import * as demands from '../demands/service.js';
import * as consequences from '../demands/consequences.js';
import * as media from '../media/feed.js';
import * as rivalries from '../rivalries/ledger.js';
import * as trades from '../transactions/tradeService.js';

// Same outer-call categories and UTC week buckets as the GATE-8 harness.
// Single-week probes run after sampling; season probes start at the original fixture clock.
async function measureHookWeek(host: Awaited<ReturnType<typeof buildHost>>) {
  let depth = 0, totalMs = 0;
  let totalDays = 0;
  const weekTotals = new Map<number, number>();
  const categories: Record<string, { calls: number; ms: number }> = {};
  function wrap(module: any, name: string) {
    const original = module[name];
    vi.spyOn(module, name).mockImplementation((...args: any[]) => {
      const outer = depth++ === 0;
      const date = outer ? (name === 'processPublicDemandFines' ? args[1] : args[2]) ??
        args[0].sqlite.prepare('SELECT current_date FROM save_meta LIMIT 1').get().current_date : undefined;
      const week = date ? Math.floor(Date.parse(`${date}T12:00:00Z`) / (7 * 86400000)) : 0;
      const start = performance.now();
      try { return original(...args); } finally {
        const elapsed = performance.now() - start; depth--;
        const category = categories[name] ??= { calls: 0, ms: 0 };
        category.calls++; category.ms += elapsed;
        if (outer) { totalMs += elapsed; weekTotals.set(week, (weekTotals.get(week) ?? 0) + elapsed); }
      }
    });
  }
  wrap(cup, 'progressCup'); wrap(chemistry, 'runTeamChemistryWeek');
  wrap(demands, 'evaluateStarTradeDemands'); wrap(consequences, 'processPublicDemandFines');
  wrap(consequences, 'applyTradeDemandLanding'); wrap(media, 'refreshMediaFeed'); wrap(rivalries, 'refreshRivalries');
  try {
    let stop = '';
    do {
      const response = await host.inject({ method: 'POST', url: '/api/advance', payload: { mode: 'week' } });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      const days = (body.result ?? body).daysAdvanced;
      totalDays += days;
      stop = (body.result ?? body).stoppedReason;
      if (stop === 'USER_DECISIONS_PENDING' && process.env.NBA_PORT_PROFILE_SEASON) {
        const acknowledged = await acknowledgeContractReminders(async (method, path) => {
          const r = await host.inject({ method, url: '/api' + path });
          return { status: r.statusCode, json: r.json() };
        });
        expect(acknowledged).toBeGreaterThan(0);
      } else if (!days) break;
    } while (process.env.NBA_PORT_PROFILE_SEASON && ['COMPLETED', 'USER_DECISIONS_PENDING'].includes(stop));
    const weeks = [...weekTotals.values()];
    const sorted = [...weeks].sort((a,b)=>a-b);
    return { totalMs, days: totalDays, msPerWeek: totalMs * 7 / totalDays, p95: sorted[Math.ceil(sorted.length*.95)-1], max: sorted.at(-1), weeks, stop, categories };
  } finally { vi.restoreAllMocks(); }
}

function stateDigest(path: string): string {
  const db = new Database(path, { readonly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
    const rows = tables.map(({ name }) => [name, (db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`).all() as Record<string, unknown>[]).map(row => {
      if (name !== 'save_meta') return row;
      const settings = JSON.parse(row.settings as string);
      // Session accounting is wall-clock data, outside deterministic simulation state.
      if (settings.franchise) { delete settings.franchise.playtimeMs; delete settings.franchise.lastPlayedAt; }
      return { ...row, settings: JSON.stringify(settings) };
    })]);
    return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  } finally { db.close(); }
}

// Opt-in sampling diagnostic; only disposable copies of fixtures are written.
describe.skipIf(!process.env.NBA_PORT_PROFILE_FIXTURE)('Rust port CPU baseline', () => {
  it('samples one public advance with the TypeScript path', async () => {
    expect(process.env.NBA_RUST).toBeUndefined();
    const root = mkdtempSync(join(tmpdir(), 'nba-rust-profile-'));
    const source = new Database(process.env.NBA_PORT_PROFILE_FIXTURE!, { readonly: true, fileMustExist: true });
    try { await source.backup(join(root, 'benchmark.sqlite')); } finally { source.close(); }
    const host = await buildHost({ savesDir: root, leaguePath: DEFAULT_LEAGUE, autoload: 'benchmark', logger: false });
    const session = new Session(); session.connect();
    const post = (method: string, params = {}) => new Promise<any>((resolve, reject) => {
      session.post(method as any, params, (error, result) => error ? reject(error) : resolve(result));
    });
    try {
      expect((await host.inject({ method: 'GET', url: '/api/league' })).statusCode).toBe(200);
      // Full-season timing starts at the fixture clock, with no inspector sampling or warm-up advance.
      // The baseline switch reproduces the old demand call for a controlled before/after comparison.
      if (process.env.NBA_PORT_PROFILE_SEASON) {
        if (process.env.NBA_PORT_PROFILE_BASE_DEMANDS) {
          const inspect = trades.inspect;
          vi.spyOn(trades, 'inspect').mockImplementation((save, proposal, options) =>
            inspect(save, proposal, { ...options, demandPreferencesOnly: false }));
        }
        const hooks = await measureHookWeek(host);
        const report = { root, hooks, stateDigest: stateDigest(join(root, 'benchmark.sqlite')) };
        writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2));
        console.log('GATE8_HOOK_SEASON', JSON.stringify(report));
        expect(hooks.stop).toBe('REGULAR_SEASON_END');
        if (process.env.NBA_PORT_PROFILE_EXPECT_SEASON_STATE) expect(report.stateDigest).toBe(process.env.NBA_PORT_PROFILE_EXPECT_SEASON_STATE);
        return;
      }
      await post('Profiler.enable'); await post('Profiler.setSamplingInterval', { interval: 1000 });
      await post('Profiler.start');
      const start = performance.now();
      const response = await host.inject({ method: 'POST', url: process.env.NBA_PORT_PROFILE_ENDPOINT ?? '/api/advance',
        payload: { mode: process.env.NBA_PORT_PROFILE_MODE ?? 'week' } });
      const wallMs = performance.now() - start;
      const { profile } = await post('Profiler.stop');
      writeFileSync(join(root, 'advance.cpuprofile'), JSON.stringify(profile));
      const nodes = new Map<number, any>(profile.nodes.map((n: any) => [n.id, n]));
      const parents = new Map<number, number>();
      for (const n of profile.nodes) for (const child of n.children ?? []) parents.set(child, n.id);
      const callers = new Map<string, number>();
      const times = new Map<string, { function: string; location: string; selfUs: number }>();
      for (let i = 0; i < profile.samples.length; i++) {
        const frame = nodes.get(profile.samples[i])!.callFrame;
        const name = frame.functionName || '(anonymous)';
        const location = `${frame.url}:${frame.lineNumber + 1}`;
        const key = `${name}@${location}`;
        const row = times.get(key) ?? { function: name, location, selfUs: 0 };
        row.selfUs += profile.timeDeltas[i]; times.set(key, row);
        if (!frame.url || /node_modules\/(drizzle-orm|better-sqlite3)\//.test(frame.url)) {
          let id = profile.samples[i];
          while (parents.has(id)) {
            id = parents.get(id)!;
            const f = nodes.get(id)!.callFrame;
            if (f.url.includes('/apps/server/src/') && !f.url.endsWith('/save/preparedRead.ts')) {
              const caller = `${f.functionName}@${f.url}:${f.lineNumber + 1}`;
              callers.set(caller, (callers.get(caller) ?? 0) + profile.timeDeltas[i]);
              break;
            }
          }
        }
      }
      const totalUs = [...times.values()].reduce((sum, row) => sum + row.selfUs, 0);
      const ranked = [...times.values()].sort((a, b) => b.selfUs - a.selfUs)
        .map(row => ({ ...row, percent: 100 * row.selfUs / totalUs }));
      const digest = createHash('sha256').update(response.body)
        .update((await host.inject({ method: 'GET', url: '/api/league' })).body).digest('hex');
      const report = { root, fixture: process.env.NBA_PORT_PROFILE_FIXTURE, wallMs, totalUs, digest,
        stateDigest: stateDigest(join(root, 'benchmark.sqlite')),
        callers: [...callers].sort((a, b) => b[1] - a[1]).slice(0, 25),
        samples: profile.samples.length, status: response.statusCode, response: response.json(), ranked };
      if (process.env.NBA_PORT_PROFILE_EXPECT_STATE) expect(report.stateDigest).toBe(process.env.NBA_PORT_PROFILE_EXPECT_STATE);
      const hooks = process.env.NBA_PORT_PROFILE_HOOKS ? await measureHookWeek(host) : undefined;
      if (hooks) console.log('GATE8_HOOK_WEEK', JSON.stringify(hooks));
      writeFileSync(join(root, 'report.json'), JSON.stringify({ ...report, hooks }, null, 2));
      console.log('RUST_PORT_PROFILE', JSON.stringify({ root, wallMs, samples: profile.samples.length, ranked: ranked.slice(0, 10) }));
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect((body.result ?? body).daysAdvanced).toBe(process.env.NBA_PORT_PROFILE_MODE === 'day' ? 1 : 7);
      expect((body.result ?? body).stoppedReason).toBe('COMPLETED');
    } finally { session.disconnect(); await host.close(); }
  }, 600_000);
});
