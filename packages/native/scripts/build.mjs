import { execFileSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../../../', import.meta.url));
execFileSync('cargo', ['build', '--release', '-p', 'courtvision-core'], { cwd: root, stdio: 'inherit' });
const library = process.platform === 'win32' ? 'courtvision_core.dll'
  : process.platform === 'darwin' ? 'libcourtvision_core.dylib' : 'libcourtvision_core.so';
copyFileSync(join(root, 'target/release', library), join(root, 'target/release/courtvision-core.node'));
