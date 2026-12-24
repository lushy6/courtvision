import { buildHost } from './host.js';
import { DEFAULT_LEAGUE, DEFAULT_SCHEDULE, SAVES_DIR } from './paths.js';

/**
 * Serves the saves folder through the save host (menu, save manager, settings) and forwards game
 * routes to the loaded franchise. `SAVE=default PORT=4000 npm run start -w @nba/server` preloads
 * a save (dev/smoke workflow); without SAVE the app starts at the title screen. Localhost only.
 */
const port = Number(process.env.PORT ?? 4000);
const app = await buildHost({
  savesDir: process.env.SAVES_DIR ?? SAVES_DIR,
  leaguePath: process.env.LEAGUE ?? DEFAULT_LEAGUE,
  schedulePath: process.env.SCHEDULE ?? DEFAULT_SCHEDULE,
  autoload: process.env.SAVE ?? null,
  logger: true,
});
const close = async () => {
  await app.close();
  process.exit(0);
};
process.on('SIGINT', close);
process.on('SIGTERM', close);
await app.listen({ host: '127.0.0.1', port });
