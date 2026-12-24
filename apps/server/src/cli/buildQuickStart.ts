import { readFileSync } from 'node:fs';
import type { LeagueFile } from '@nba/league-import';
import { DEFAULT_LEAGUE } from '../paths.js';
import { buildQuickStartFixture, quickStartFixturePath } from '../sandbox/quickStart.js';

/** `npm run quickstart -w @nba/server`: bake the static Quick Start sandbox snapshot next to the league file. */
const leaguePath = process.env.LEAGUE ?? DEFAULT_LEAGUE;
const out = quickStartFixturePath(leaguePath);
const started = Date.now();
buildQuickStartFixture(out, JSON.parse(readFileSync(leaguePath, 'utf8')) as LeagueFile);
console.log(`Quick Start snapshot written to ${out} in ${Date.now() - started} ms.`);
