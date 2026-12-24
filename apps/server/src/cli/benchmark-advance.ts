import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Session } from 'node:inspector';

// Measurement only: read-only fixture backup; fresh process/host/disposable writer
// per trial. Setup/imports/backup/hash/close are excluded from request timing.
export function parseBenchmarkArgs(args: string[]) {
  const { values: v } = parseArgs({ args, options: {
    fixture: { type: 'string' }, days: { type: 'string', default: '7' },
    runs: { type: 'string', default: '5' }, seed: { type: 'string' },
    label: { type: 'string', default: 'advance' }, 'json-out': { type: 'string' },
    'compare-ref': { type: 'string' }, offseason: { type: 'boolean', default: false },
    rollover: { type: 'boolean', default: false }, 'cpu-prof': { type: 'boolean', default: false },
    league: { type: 'string' }, schedule: { type: 'string' },
    'build-fixtures': { type: 'string' }, help: { type: 'boolean', default: false },
  } });
  const integer = (value: string, name: string, max: number, min = 1) => {
    const n = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max) throw new Error(`Invalid --${name}: ${value}`);
    return n;
  };
  if (!v.help && !v['build-fixtures'] && (!v.fixture || !v['json-out'])) throw new Error('--fixture and --json-out are required');
  if (v.offseason && v.rollover) throw new Error('Choose --offseason or --rollover');
  return { ...v, days: integer(v.days!, 'days', 366), runs: integer(v.runs!, 'runs', 100),
    seed: v.seed === undefined ? undefined : integer(v.seed, 'seed', 0xffffffff, 0) };
}
export function medianRange(values: number[]) {
  if (!values.length || values.some(v => !Number.isFinite(v))) throw new Error('Expected finite nonempty samples');
  const sorted = [...values].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
  return { median: sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2,
    min: sorted[0]!, max: sorted.at(-1)! };
}
type Options = ReturnType<typeof parseBenchmarkArgs>;
const harness = fileURLToPath(import.meta.url), repo = resolve(dirname(harness), '../../../..');
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
const fileSha = async (path: string) => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
};
function acPower() {
  if (process.platform !== 'win32') throw new Error('AC power check requires Windows Win32_Battery');
  const raw = execFileSync('powershell.exe', ['-NoProfile', '-Command',
    'Get-CimInstance Win32_Battery -ErrorAction Stop | ForEach-Object { $_.BatteryStatus }'], { encoding: 'utf8' }).trim();
  const statuses = raw ? raw.split(/\s+/).map(Number) : [];
  if (statuses.some(s => s !== 2)) throw new Error(`Timing aborted: battery status ${raw}`);
  return { checkedUtc: new Date().toISOString(), batteryStatuses: statuses, ac: true };
}
const moduleAt = (root: string, path: string) => import(pathToFileURL(join(root, path)).href);
async function trial(o: Options, source: string, output: string) {
  const { buildHost } = await moduleAt(source, 'apps/server/src/host.ts') as typeof import('../host.js');
  const { openSaveDb } = await moduleAt(source, 'packages/schema/src/index.ts') as typeof import('@nba/schema');
  const { outcomesHash, saveClock } = await moduleAt(source, 'apps/server/src/soak/invariants.ts') as typeof import('../soak/invariants.js');
  const work = mkdtempSync(join(tmpdir(), 'cv-advance-benchmark-')), savesDir = join(work, 'host');
  mkdirSync(savesDir);
  const path = join(savesDir, 'benchmark.sqlite');
  const input = new Database(resolve(o.fixture!), { readonly: true, fileMustExist: true });
  try { await input.backup(path); } finally { input.close(); }
  const before = openSaveDb(path);
  let startClock;
  const workCounts = (save: ReturnType<typeof openSaveDb>) => save.sqlite.prepare("select count(*) as transactions, sum(case when type = 'SIGN' then 1 else 0 end) as signings from transaction_ledger").get() as { transactions: number; signings: number };
  let countsBefore;
  try { startClock = saveClock(before); countsBefore = workCounts(before); } finally { before.close(); }
  if (o.seed !== undefined && o.seed !== startClock.seed) throw new Error(`--seed ${o.seed} does not match fixture seed ${startClock.seed}; build a separate fixture instead of reseeding history`);
  const league = resolve(o.league ?? join(source, 'data/league-2026-27.json'));
  const schedule = resolve(o.schedule ?? join(source, 'data/schedule-2026-27.json'));
  const host = await buildHost({ savesDir, leaguePath: league, ...(existsSync(schedule) ? { schedulePath: schedule } : {}), autoload: 'benchmark', logger: false });
  const endpoint = o.rollover ? '/api/offseason/rollover' : o.offseason ? '/api/offseason/advance' : '/api/advance';
  let days = 0, games = 0, ms = 0, cpuMs = 0;
  const responses: { status: number; days: number; games: number; stoppedReason: string | null; stopDetail: string | null; events: number; gamesScheduled: number; body?: unknown }[] = [];
  const session = o['cpu-prof'] ? new Session() : undefined;
  const post = (method: string, params = {}) => new Promise<any>((res, rej) => session!.post(method as any, params, (e, r) => e ? rej(e) : res(r)));
  try {
    const warm = await host.inject({ method: 'GET', url: '/api/league' });
    if (warm.statusCode !== 200) throw new Error(`Host warmup failed: ${warm.body}`);
    if (session) { session.connect(); await post('Profiler.enable'); await post('Profiler.start'); }
    const tick = performance.now(), cpu = process.cpuUsage();
    do {
      const remaining = o.days - days, mode = remaining >= 7 ? 'week' : 'day';
      const response = await host.inject({ method: 'POST', url: endpoint, payload: o.rollover ? { season: startClock.season } : { mode } });
      const raw = response.json(), body = raw.result ?? raw;
      const advanced = body.daysAdvanced ?? 0, played = body.gamesPlayed ?? 0;
      days += advanced; games += played;
      responses.push({ status: response.statusCode, days: advanced, games: played, stoppedReason: body.stoppedReason ?? null,
        stopDetail: body.stopDetail ?? null, events: body.events?.length ?? 0, gamesScheduled: body.gamesScheduled ?? 0,
        ...(response.statusCode !== 200 || (!advanced && !o.rollover) ? { body: raw } : {}) });
      if (o.rollover || response.statusCode !== 200 || !advanced || advanced < (mode === 'week' ? 7 : 1)) break;
    } while (days < o.days);
    ms = performance.now() - tick;
    const used = process.cpuUsage(cpu); cpuMs = (used.user + used.system) / 1000;
    if (session) { const { profile } = await post('Profiler.stop'); writeFileSync(output + '.cpuprofile', JSON.stringify(profile)); }
  } finally { session?.disconnect(); await host.close(); }
  const save = openSaveDb(path);
  try {
    const clock = saveClock(save);
    const countsAfter = workCounts(save);
    if (o.rollover) days = Math.round((Date.parse(clock.date) - Date.parse(startClock.date)) / 86400000);
    const complete = responses.every(r => r.status === 200) && (o.rollover ? clock.season > startClock.season : days === o.days);
    writeFileSync(output, JSON.stringify({ ms, cpuMs, days, daysPerSecond: days * 1000 / ms, games,
      peakRssBytes: process.resourceUsage().maxRSS * 1024, outcomesHash: outcomesHash(save),
      workCounts: { transactions: countsAfter.transactions - countsBefore.transactions, signings: (countsAfter.signings ?? 0) - (countsBefore.signings ?? 0) },
      startClock, clock, endpoint, responses, complete }, null, 2));
  } finally {
    save.close();
    if (dirname(realpathSync(path)) !== realpathSync(savesDir) || dirname(realpathSync(savesDir)) !== realpathSync(work) || !work.startsWith(join(tmpdir(), 'cv-advance-benchmark-'))) throw new Error('Unsafe scratch cleanup');
    rmSync(work, { recursive: true, force: true });
  }
}
async function buildFixtures(o: Options) {
  const { createSaveFromLeague } = await import('../save/newSave.js');
  const { buildHost } = await import('../host.js');
  const root = resolve(o['build-fixtures']!); mkdirSync(root, { recursive: true });
  const league = JSON.parse(readFileSync(resolve(o.league ?? join(repo, 'data/league-2026-27.json')), 'utf8'));
  for (const seed of [41, 7, 42]) {
    const path = join(root, `early-regular-${seed}.sqlite`);
    if (existsSync(path)) throw new Error(`Refusing to overwrite ${path}`);
    const save = createSaveFromLeague(path, league, { name: `benchmark-${seed}`, saveSeed: seed, userTeamId: 'CHI', startDate: '2026-10-20' });
    save.close();
    const host = await buildHost({ savesDir: root, leaguePath: resolve(o.league ?? join(repo, 'data/league-2026-27.json')), autoload: `early-regular-${seed}`, logger: false });
    try {
      const office = (await host.inject({ method: 'GET', url: '/api/owner-office' })).json();
      const accepted = await host.inject({ method: 'POST', url: '/api/owner-office/commit', payload: {
        choice: 'STANDARD', stateVersion: office.stateVersion, requestId: `benchmark-mandate-${seed}`,
      } });
      if (accepted.statusCode !== 200) throw new Error(accepted.body);
    } finally { await host.close(); }
    console.log(`${path} ${await fileSha(path)}`);
  }
}
async function main() {
  const o = parseBenchmarkArgs(process.argv.slice(2));
  if (o.help) { console.log('benchmark-advance --fixture FILE --days 7 --runs 5 --seed N --label NAME --json-out NEW.json [--compare-ref SHA|WORKTREE] [--offseason|--rollover] [--cpu-prof] [--league FILE --schedule FILE] [--build-fixtures DIR]'); return; }
  if (o['build-fixtures']) { await buildFixtures(o); return; }
  if (process.env.NBA_BENCH_TRIAL) { await trial(o, process.env.NBA_BENCH_SOURCE!, process.env.NBA_BENCH_TRIAL); return; }
  const out = resolve(o['json-out']!), fixture = resolve(o.fixture!);
  if (!existsSync(fixture) || existsSync(out) || fixture === out) throw new Error('Fixture must exist and report must be a new, separate file');
  mkdirSync(dirname(out), { recursive: true });
  const work = mkdtempSync(join(tmpdir(), 'cv-paired-benchmark-')), power = acPower();
  const sources = [{ label: 'candidate', root: repo }];
  let archive: string | undefined;
  if (o['compare-ref']) {
    let root = resolve(o['compare-ref']);
    if (!existsSync(root)) {
      root = join(work, 'baseline'); mkdirSync(root);
      archive = git(repo, 'rev-parse', '--verify', `${o['compare-ref']}^{commit}`);
      const tar = join(work, 'baseline.tar');
      execFileSync('git', ['-C', repo, 'archive', '--format=tar', `--output=${tar}`, archive]);
      execFileSync('tar', ['-xf', tar, '-C', root]);
      symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'), 'junction');
    }
    sources.unshift({ label: 'baseline', root });
  }
  type Result = { ms: number; daysPerSecond: number; games: number; outcomesHash: string; complete: boolean; peakRssBytes: number };
  const league = resolve(o.league ?? join(repo, 'data/league-2026-27.json'));
  const schedule = resolve(o.schedule ?? join(repo, 'data/schedule-2026-27.json'));
  const report = {
    label: o.label, startedUtc: new Date().toISOString(), node: process.version,
    cpu: cpus()[0]?.model, logicalCpus: cpus().length, memoryBytes: totalmem(), power,
    fixture, fixtureSha256: await fileSha(fixture), harnessSha256: await fileSha(harness), options: o,
    leagueSha256: await fileSha(league), scheduleSha256: existsSync(schedule) ? await fileSha(schedule) : null,
    sources: sources.map(s => ({ ...s, commit: s.label === 'baseline' && archive ? archive : git(s.root, 'rev-parse', 'HEAD'),
      trackedTreeDirty: s.label === 'baseline' && archive ? false : !!git(s.root, 'status', '--porcelain', '--untracked-files=no') })),
    cases: [] as (Result & { source: string; run: number })[], summaries: {} as Record<string, unknown>, complete: false,
    pairedOutcomesMatch: true, fixtureUnchanged: false,
  };
  writeFileSync(out, JSON.stringify(report, null, 2));
  for (let run = 0; run < o.runs; run++) {
    // Adjacent AB/BA pairs counterbalance drift without sharing a process/JIT.
    for (const source of run % 2 ? [...sources].reverse() : sources) {
      acPower();
      const resultPath = join(work, `${source.label}-${run}.json`);
      // Shared node_modules contains workspace symlinks. Explicit paths ensure
      // every @nba import resolves inside the selected source, including archives.
      const config = join(work, `${source.label}.tsconfig.json`);
      writeFileSync(config, JSON.stringify({ extends: join(source.root, 'tsconfig.json'), compilerOptions: { paths: {
        '@nba/*': [join(source.root, 'packages/*/src/index.ts')],
        '@nba/schema/enums': [join(source.root, 'packages/schema/src/enums.ts')],
        '@nba/league-import': [join(source.root, 'tools/league-import/src/index.ts')],
      } } }));
      const args = ['--import', 'tsx', harness, '--fixture', fixture, '--json-out', out,
        '--days', String(o.days), '--runs', '1', '--league', league, '--schedule', schedule,
        ...(o.seed === undefined ? [] : ['--seed', String(o.seed)]),
        ...(o.offseason ? ['--offseason'] : []), ...(o.rollover ? ['--rollover'] : []),
        ...(o['cpu-prof'] ? ['--cpu-prof'] : [])];
      if (o['cpu-prof']) args.unshift('--cpu-prof', `--cpu-prof-dir=${work}`);
      execFileSync(process.execPath, args, { cwd: source.root, env: { ...process.env, TSX_TSCONFIG_PATH: config, NBA_BENCH_SOURCE: source.root, NBA_BENCH_TRIAL: resultPath }, stdio: ['ignore', 'pipe', 'pipe'] });
      const result = JSON.parse(readFileSync(resultPath, 'utf8')) as Result;
      report.cases.push({ ...result, source: source.label, run: run + 1 });
      console.log(`${o.label} ${source.label} ${run + 1}/${o.runs}: ${result.ms.toFixed(1)} ms, ${result.games} games, complete=${result.complete}`);
      writeFileSync(out, JSON.stringify(report, null, 2));
    }
  }
  for (const source of sources) {
    const cases = report.cases.filter(c => c.source === source.label);
    report.summaries[source.label] = { ms: medianRange(cases.map(c => c.ms)), daysPerSecond: medianRange(cases.map(c => c.daysPerSecond)),
      peakRssBytes: medianRange(cases.map(c => c.peakRssBytes)), deterministic: new Set(cases.map(c => c.outcomesHash)).size === 1 };
  }
  report.fixtureUnchanged = report.fixtureSha256 === await fileSha(fixture);
  report.pairedOutcomesMatch = new Set(report.cases.map(c => c.outcomesHash)).size === 1;
  report.complete = report.fixtureUnchanged && report.pairedOutcomesMatch && report.cases.every(c => c.complete);
  Object.assign(report, { scratch: work, finishedPower: acPower(), finishedUtc: new Date().toISOString() });
  writeFileSync(out, JSON.stringify(report, null, 2)); console.log(JSON.stringify(report.summaries));
  if (!report.complete) process.exitCode = 1;
}
if (process.argv[1] && resolve(process.argv[1]) === harness) main().catch(error => { console.error(error); process.exitCode = 1; });
