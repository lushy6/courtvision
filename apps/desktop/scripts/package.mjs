import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';

const desktop = fileURLToPath(new URL('..', import.meta.url));
const electronPackage = JSON.parse(await readFile(new URL('../../../node_modules/electron/package.json', import.meta.url), 'utf8'));
// NBA_DESKTOP_OUT packages beside an existing build (e.g. one that is open) instead of overwriting it.
// Relative paths resolve from where npm was invoked (INIT_CWD), not this workspace folder.
const out = process.env.NBA_DESKTOP_OUT ? resolve(process.env.INIT_CWD ?? process.cwd(), process.env.NBA_DESKTOP_OUT) : join(desktop, 'dist');
const paths = await packager({
  dir: join(desktop, 'build'), out, name: 'CourtVision',
  executableName: 'CourtVision', appBundleId: 'com.nba-manager.desktop',
  icon: join(desktop, 'resources/icon.ico'),
  platform: 'win32', arch: 'x64', electronVersion: electronPackage.version,
  // Sidecar executables, native SQLite and the standalone Next files need real paths.
  asar: false, prune: false, overwrite: true,
  win32metadata: { CompanyName: 'CourtVision', FileDescription: 'CourtVision — GM + Head Coach', ProductName: 'CourtVision' },
});
for (const path of paths) console.log(`Launch ${join(path, 'CourtVision.exe')}`);
