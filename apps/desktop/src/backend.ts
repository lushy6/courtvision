import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import { buildHost } from '@nba/server';

/**
 * Desktop backend: the save host over the userData saves folder. The last-played franchise is
 * preloaded (so "Continue" on the title screen is instant); first launch starts with no save and
 * the player creates one from New Franchise.
 */
async function main() {
  // The packaged Rust addon sits next to this bundle; it is only used when NBA_RUST=1.
  const shippedAddon = join(__dirname, 'courtvision-core.node');
  if (!process.env.NBA_RUST_ADDON && existsSync(shippedAddon)) process.env.NBA_RUST_ADDON = shippedAddon;
  const [savePath, leaguePath] = process.argv.slice(2);
  if (!savePath || !leaguePath) throw new Error('Desktop backend requires save and league paths');
  const api = await buildHost({
    savesDir: dirname(savePath),
    leaguePath,
    // P11-5: the official schedule ships next to the league file when it was built.
    schedulePath: join(dirname(leaguePath), 'schedule-2026-27.json'),
    autoload: '@last',
  });
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    await api.close();
    process.exit(0);
  };
  process.on('disconnect', () => { void close(); });
  process.on('message', (message) => { if (message === 'shutdown') void close(); });
  process.on('SIGTERM', () => { void close(); });
  process.on('SIGINT', () => { void close(); });
  const url = await api.listen({ host: '127.0.0.1', port: 0 });
  process.send?.({ type: 'ready', url });
  // The New Franchise preview league is built once on first use (about 2 s). Build it after the
  // title screen is up so that button opens immediately.
  setTimeout(() => { void api.inject({ method: 'GET', url: '/api/setup' }).catch((error: unknown) => { console.error(error); }); }, 2000);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
