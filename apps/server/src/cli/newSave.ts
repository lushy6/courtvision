import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { LeagueFile } from '@nba/league-import';
import { createSaveFromLeague } from '../save/newSave.js';
import { DEFAULT_LEAGUE, SAVES_DIR } from '../paths.js';

/** `npm run new-save -w @nba/server -- --name my-save --team BOS [--seed 7] [--force]` */
const { values } = parseArgs({
  options: {
    name: { type: 'string', default: 'default' },
    team: { type: 'string' },
    seed: { type: 'string' },
    league: { type: 'string', default: DEFAULT_LEAGUE },
    force: { type: 'boolean', default: false },
  },
});

if (!existsSync(values.league)) {
  console.error(`League file not found: ${values.league}\nRun \`npm run import -w @nba/league-import\` first.`);
  process.exit(1);
}
if (!/^[\w-]+$/.test(values.name)) {
  console.error('Save name may only contain letters, digits, "-" and "_".');
  process.exit(1);
}
mkdirSync(SAVES_DIR, { recursive: true });
const path = join(SAVES_DIR, `${values.name}.sqlite`);
if (existsSync(path)) {
  if (!values.force) {
    console.error(`${path} already exists (pass --force to replace it).`);
    process.exit(1);
  }
  rmSync(path);
}

const league = JSON.parse(readFileSync(values.league, 'utf8')) as LeagueFile;
const team = values.team?.toUpperCase();
if (team && !league.teams.some((t) => t.id === team)) {
  console.error(`Unknown team ${team}.`);
  process.exit(1);
}
const seed = values.seed !== undefined ? Number(values.seed) >>> 0 : (Date.now() >>> 0);
const h = createSaveFromLeague(path, league, { name: values.name, saveSeed: seed, ...(team ? { userTeamId: team } : {}) });
h.close();
console.log(`Created ${path} (seed ${seed}${team ? `, team ${team}` : ''}).`);
