import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const desktop = fileURLToPath(new URL('..', import.meta.url));
const packaged = process.argv[2];
const dataDir = await mkdtemp(join(tmpdir(), 'nba-desktop-smoke-'));
const corruptBytes = 'Deliberately corrupt disposable save';
// Exercise recovery in the actual bundled backend, not only in the source-level host tests.
if (process.argv.includes('--corrupt-last')) {
  const saves = join(dataDir, 'saves');
  await mkdir(saves, { recursive: true });
  await writeFile(join(saves, 'broken.sqlite'), corruptBytes);
  await writeFile(join(saves, '.session.json'), JSON.stringify({ last: 'broken' }));
}
const reportPath = join(dataDir, 'report.json');
let executable;
if (packaged) {
  const original = resolve(packaged);
  assert.ok(existsSync(original), `Executable not found: ${original}`);
  // Prove the deliverable cannot resolve missing dependencies from this checkout.
  await cp(dirname(original), join(dataDir, 'application'), { recursive: true, dereference: true });
  executable = join(dataDir, 'application', basename(original));
} else executable = (await import('electron')).default;
assert.ok(existsSync(executable), `Executable not found: ${executable}`);
const env = { ...process.env, NBA_DESKTOP_DATA_DIR: dataDir, NBA_DESKTOP_SMOKE_REPORT: reportPath };
const courtOnly=process.argv.includes('--court-demo');
if(courtOnly)env.NBA_DESKTOP_COURT_SMOKE='1';
const draftTrade = process.argv.includes('--draft-trade');
if (draftTrade) env.NBA_DESKTOP_DRAFT_TRADE_SMOKE = '1';
const draftRights = process.argv.includes('--draft-rights');
if (draftRights) env.NBA_DESKTOP_DRAFT_RIGHTS_SMOKE = '1';
const deadlines = process.argv.includes('--deadline-reminders');
if (deadlines) env.NBA_DESKTOP_DEADLINE_SMOKE = '1';
const coaching = process.argv.includes('--coaching');
if (coaching) env.NBA_DESKTOP_COACHING_SMOKE = '1';
delete env.NODE_OPTIONS;
delete env.NODE_PATH;
if (packaged) env.PATH = `${process.env.SystemRoot}\\System32;${process.env.SystemRoot}`;
const child = spawn(executable, packaged ? [] : [join(desktop, 'build')], {
  cwd: dataDir, env,
  windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
child.stdout.on('data', (v) => { logs += String(v); });
child.stderr.on('data', (v) => { logs += String(v); });
const code = await new Promise((resolveCode, reject) => {
  const timeout = setTimeout(() => { child.kill(); reject(new Error(`Desktop startup timed out. Logs: ${logs}\nData: ${dataDir}`)); }, 300_000); // Includes simulating the remaining season to the draft lottery.
  child.once('error', (error) => { clearTimeout(timeout); reject(error); });
  child.once('exit', (exitCode) => { clearTimeout(timeout); resolveCode(exitCode); });
});
const report = existsSync(reportPath) ? JSON.parse(await readFile(reportPath, 'utf8')) : {};
assert.equal(code, 0, `Desktop exited unexpectedly: ${report.error ?? logs}\nData: ${dataDir}`);
assert.ok(!report.error, report.error);
if(courtOnly){
  assert.equal(report.courtDemo,true);
  assert.deepEqual(report.pages,['court:menu-entry','court:step','court:rewind','court:instant-final','court:filter-score','court:reload']);
}else{
assert.equal(report.pages.length, 40 + (draftTrade ? 6 : 0) + (draftRights ? 3 : 0) + (deadlines ? 3 : 0) + (coaching ? 6 : 0));
if (coaching) for (const step of ['full', 'shared', 'manual', 'skills-keyboard', 'reload-responsive', 'hire-reset']) assert.ok(report.pages.includes(`coaching:${step}`), `Smoke skipped coaching ${step}`);
if (deadlines) for (const step of ['blocked', 'contract-link', 'dismiss-reload']) assert.ok(report.pages.includes(`deadline:${step}`), `Smoke skipped deadline ${step}`);
if (draftRights) for (const step of ['reserve', 'stashed', 'renounced']) assert.ok(report.pages.includes(`draft-rights:${step}`), `Smoke skipped draft rights ${step}`);
if (draftTrade) for (const step of ['cancelled', 'keyboard', 'mobile', 'committed', 'ownership', 'resumed']) assert.ok(report.pages.includes(`draft-trade:${step}`), `Smoke skipped draft trade ${step}`);
assert.ok(report.pages.includes('/franchise-history?team=BOS'), 'Smoke skipped the franchise history museum');
for (const step of ['/menu', '/draft-lottery', 'palette:Draft lottery', '/draft-lottery#results', '/draft', '/offseason', '/draft/room', 'draft-room:league-settlement', 'draft-room:round1-complete', 'draft-room:round2-complete', 'header:one-row', 'draft-rights:scale-saved-at-finals', 'draft-rights:retained']) assert.ok(report.pages.includes(step), `Smoke skipped ${step}`);
assert.ok(report.pages.some((p) => p.startsWith('continue:')), 'Smoke skipped gameplay Continue');
for (const step of ['offseason:projection-shared', 'offseason:responsive', 'offseason:decision-center', 'offseason:cap-plan-read-only', 'offseason:cap-plan-responsive']) assert.ok(report.pages.includes(step), `Smoke skipped ${step}`);
assert.ok(report.pages.some((p) => p.startsWith('draft-room:selected:')), 'Smoke made no draft selection');
assert.ok(report.pages.some((p) => /^media:[1-9]/.test(p)), 'Smoke rendered no bundled media');
assert.ok(existsSync(report.savePath), 'First launch did not create a local save');
}
if (process.argv.includes('--corrupt-last')) {
  // The damaged autoload target is quarantined as a copy; the original file is never changed or moved.
  const quarantine = join(dataDir, 'saves', 'quarantine');
  assert.equal(await readFile(join(dataDir, 'saves', 'broken.sqlite'), 'utf8'), corruptBytes, 'Corrupt save was modified or moved');
  assert.ok(existsSync(quarantine), 'Corrupt-profile run did not create quarantine directory');
  const files = await readdir(quarantine);
  const copy = files.find((f) => f.startsWith('broken--') && f.endsWith('.sqlite'));
  assert.ok(copy, 'Corrupt save was not copied to quarantine');
  assert.equal(await readFile(join(quarantine, copy), 'utf8'), corruptBytes, 'Quarantine copy does not match the original bytes');
  assert.ok(files.some((f) => f.startsWith('broken--') && f.endsWith('.json')), 'Quarantine metadata was not recorded');
}
assert.deepEqual(report.rendererAccess, { require: 'undefined', process: 'undefined' });
for (const pid of report.pids) assert.throws(() => process.kill(pid, 0), `Child process ${pid} survived app shutdown`);
for (const url of [report.apiUrl, report.webUrl]) {
  let stopped = false;
  for (let attempt = 0; attempt < 20; attempt++) {
    try { await fetch(url, { signal: AbortSignal.timeout(300) }); await delay(100); }
    catch { stopped = true; break; }
  }
  assert.ok(stopped, `Service left running after app quit: ${url}`);
}
if (draftTrade) console.log('Packaged draft trade passed: cancellation, keyboard activation, mobile layout, real CPU acceptance, ownership transfer and resumed draft.');
console.log(courtOnly?`Packaged offline Court Viewer: 6 checks passed; renderer isolated; no franchise created; services stopped. Report: ${reportPath}`:`Desktop opened menus and management screens, played to the draft lottery, opened the draft board and offseason, made a draft-room selection, saw rookie signing offered at the labelled secondary-sourced scale and retained the rights,${process.argv.includes('--corrupt-last') ? ' left the corrupt last save untouched with a verified quarantine copy,' : ''} and shut down its services. Report: ${reportPath}`);
