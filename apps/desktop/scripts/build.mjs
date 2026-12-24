import assert from 'node:assert/strict';
import { cp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const desktop = fileURLToPath(new URL('..', import.meta.url));
const repo = resolve(desktop, '../..');
const output = join(desktop, 'build');
const require = createRequire(import.meta.url);
assert.equal(process.platform, 'win32', 'Build the Windows package on Windows');
assert.equal(process.arch, 'x64', 'This package currently targets Windows x64');
assert.equal(Number(process.versions.node.split('.')[0]), 24, 'Bundle Node 24 to match the SQLite runtime');
assert.equal(relative(desktop, output), 'build');
const standalone = join(repo, 'apps/web/.next/standalone');
assert.ok(existsSync(standalone), 'Build @nba/web with standalone output first');
assert.ok(existsSync(join(repo, 'data/league-2026-27.json')), 'Generate the real league dataset first');
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });

await build({ entryPoints: [join(desktop, 'src/main.ts')], outfile: join(output, 'desktop.cjs'), platform: 'node', target: 'node24', format: 'cjs', bundle: true, external: ['electron'] });
await build({ entryPoints: [join(desktop, 'src/backend.ts')], outfile: join(output, 'backend/backend.cjs'), platform: 'node', target: 'node24', format: 'cjs', bundle: true, external: ['better-sqlite3'], logLevel: 'warning',
  plugins: [{ name: 'no-repo-paths-in-desktop', setup(builder) {
    builder.onLoad({ filter: /[\\/]server[\\/]src[\\/]paths\.ts$/ }, () => { throw new Error('Desktop backend must receive paths from its entry point; paths.ts is not bundle-safe'); });
  } }],
});
await cp(standalone, join(output, 'web'), { recursive: true, dereference: true });
// Standalone tracing can omit packages reached through shared node_modules junctions.
// Copy Next's declared runtime dependency tree so the shipped app is self-contained.
async function copyRuntimeDependencies(manifestPath, destination) {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const sourceRequire = createRequire(manifestPath);
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    const dependencyManifest = sourceRequire.resolve.paths(name)
      ?.map(path => join(path, name, 'package.json')).find(path => existsSync(path));
    assert.ok(dependencyManifest, `Missing runtime dependency: ${name}`);
    const source = await realpath(dirname(dependencyManifest));
    const target = join(destination, 'node_modules', name);
    await mkdir(dirname(target), { recursive: true });
    await cp(source, target, { recursive: true, dereference: true });
    await copyRuntimeDependencies(join(source, 'package.json'), target);
  }
}
await copyRuntimeDependencies(require.resolve('next/package.json'), join(output, 'web/node_modules/next'));
await cp(join(repo, 'apps/web/.next/static'), join(output, 'web/apps/web/.next/static'), { recursive: true });
if (existsSync(join(repo, 'apps/web/public'))) await cp(join(repo, 'apps/web/public'), join(output, 'web/apps/web/public'), { recursive: true });
await mkdir(join(output, 'runtime'), { recursive: true });
await cp(process.execPath, join(output, 'runtime/node.exe'));
await mkdir(join(output, 'data'), { recursive: true });
await cp(join(repo, 'data/league-2026-27.json'), join(output, 'data/league-2026-27.json'));
if (existsSync(join(repo, 'data/schedule-2026-27.json'))) await cp(join(repo, 'data/schedule-2026-27.json'), join(output, 'data/schedule-2026-27.json'));
if (existsSync(join(repo, 'data/quickstart-2026-27.sqlite'))) await cp(join(repo, 'data/quickstart-2026-27.sqlite'), join(output, 'data/quickstart-2026-27.sqlite'));
if (existsSync(join(repo, 'data/results-2026-27.json'))) await cp(join(repo, 'data/results-2026-27.json'), join(output, 'data/results-2026-27.json'));
await cp(join(desktop, 'resources/lifecycle.cjs'), join(output, 'lifecycle.cjs'));
await cp(join(desktop, 'resources/loading.html'), join(output, 'loading.html'));
await cp(join(desktop, 'resources/logo.png'), join(output, 'logo.png'));
await cp(join(desktop, 'resources/icon.ico'), join(output, 'icon.ico'));

// Keep SQLite on the bundled Node ABI. Do not rebuild the repo's native addon for Electron.
const sqliteRoot = dirname(require.resolve('better-sqlite3/package.json'));
const sqliteOutput = join(output, 'backend/node_modules/better-sqlite3');
await mkdir(sqliteOutput, { recursive: true });
for (const name of ['lib', 'prebuilds', 'build', 'package.json', 'LICENSE']) {
  if (existsSync(join(sqliteRoot, name))) await cp(join(sqliteRoot, name), join(sqliteOutput, name), { recursive: true });
}
// Optional Rust core (opt-in via NBA_RUST=1; TypeScript is the default). N-API addon, so no Electron/Node rebuild is needed.
const rustAddon = join(repo, 'target/release/courtvision-core.node');
if (existsSync(rustAddon)) await cp(rustAddon, join(output, 'backend/courtvision-core.node'));
else console.warn('Rust addon not built (npm run build -w packages/native); desktop build ships without it, TypeScript fallback applies.');
const desktopPackage = JSON.parse(await readFile(join(desktop, 'package.json'), 'utf8'));
await writeFile(join(output, 'package.json'), JSON.stringify({ name: 'nba-manager', productName: 'CourtVision', version: desktopPackage.version, private: true, main: 'desktop.cjs', description: desktopPackage.description }, null, 2));
await writeFile(join(output, 'runtime-info.json'), JSON.stringify({ node: process.version, nodeAbi: process.versions.modules, arch: process.arch }, null, 2));
console.log(`Desktop runtime prepared at ${output}`);
