import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openSaveDb } from '@nba/schema';
import { buildHost } from '../host.js';
import { DEFAULT_LEAGUE, DEFAULT_SCHEDULE } from '../paths.js';
import { acknowledgeContractReminders } from '../soak/deadlinePolicy.js';
import { awardModelContext, awardModelRows, MODEL_AWARDS, scoreAwardModel } from '../awards/awardModel.js';
import { priorMipGameScores } from '../awards/mipBaseline.js';
import { eligibilityPace } from '../awards/awardRace.js';

/**
 * Award-model calibration (AWARD_MODEL_V2). Read-only on --save; --simulate plays one opening-night season
 * to the end of the regular season in a disposable folder and copies the save to --out.
 *   npx tsx apps/server/src/cli/awardCalibration.ts --simulate --out <file> [--seed 41]
 *   npx tsx apps/server/src/cli/awardCalibration.ts --save <file> [--roy-mpg 12]   (report-only ROY floor comparison)
 */
const { values } = parseArgs({ options: { save: { type: 'string' }, simulate: { type: 'boolean', default: false }, out: { type: 'string' }, seed: { type: 'string', default: '41' }, 'roy-mpg': { type: 'string' } } });

async function simulate(out: string, seed: number) {
  const dir = mkdtempSync(join(tmpdir(), 'nba-award-cal-'));
  const host = await buildHost({ savesDir: dir, leaguePath: DEFAULT_LEAGUE, schedulePath: DEFAULT_SCHEDULE, autoload: null });
  const call = async (method: 'GET' | 'POST', url: string, payload?: object) => {
    const r = await host.inject({ method, url: `/api${url}`, ...(payload ? { payload } : {}) });
    return { status: r.statusCode, json: r.body ? r.json() : null };
  };
  try {
    const created = await call('POST', '/saves', { displayName: `Award calibration ${seed}`, teamId: 'CHI', startOption: 'opening-night', seed });
    if (created.status !== 201) throw new Error(`create: ${created.status} ${JSON.stringify(created.json)}`);
    for (let guard = 0; guard < 30; guard++) {
      let a = await call('POST', '/advance', { mode: 'month' });
      if (a.status === 409 && a.json?.code === 'OWNER_COMMITMENT_REQUIRED') {
        const office = await call('GET', '/owner-office');
        await call('POST', '/owner-office/commit', { choice: 'STANDARD', stateVersion: office.json.stateVersion, requestId: `cal-${seed}` });
        a = await call('POST', '/advance', { mode: 'month' });
      }
      if (a.status !== 200) throw new Error(`advance: ${a.status} ${JSON.stringify(a.json).slice(0, 500)}`);
      if (a.json.stoppedReason === 'USER_DECISIONS_PENDING') { if (!(await acknowledgeContractReminders(call))) throw new Error('Unresolvable user decision'); continue; }
      console.log(`advanced to ${a.json.to} (${a.json.stoppedReason})`);
      if (a.json.stoppedReason === 'REGULAR_SEASON_END' || a.json.stoppedReason === 'SEASON_COMPLETE') break;
    }
    await call('POST', '/session/unload');
    copyFileSync(join(dir, `${created.json.name}.sqlite`), out);
    console.log(`saved ${out}`);
  } finally { await host.close(); rmSync(dir, { recursive: true, force: true }); }
}

function report(path: string) {
  const save = openSaveDb(path, { readonly: true, migrate: false });
  try {
    const season = (save.sqlite.prepare('SELECT MAX(season) AS s FROM season').get() as { s: number }).s;
    const asOf = (save.sqlite.prepare('SELECT "current_date" AS d FROM save_meta').get() as { d: string }).d;
    const { logs, games } = awardModelRows(save, season, asOf);
    const scored = scoreAwardModel(logs, games, asOf, awardModelContext(save, season, priorMipGameScores(save, season, asOf)));
    const names = new Map((save.sqlite.prepare('SELECT id, first_name || \' \' || last_name AS n FROM person').all() as { id: string; n: string }[]).map((p) => [p.id, p.n]));
    for (const award of MODEL_AWARDS) {
      console.log(`\n${award}`);
      const list = scored[award].filter((x) => x.qualified && eligibilityPace(x.counted, x.teamGames) !== 'INELIGIBLE').slice(0, 10);
      list.forEach((x, i) => console.log(`${String(i + 1).padStart(2)} ${(names.get(x.playerId) ?? x.playerId).padEnd(26)} ${x.teamId} ${x.score.toFixed(1).padStart(6)} ${x.mpg.toFixed(1)}mpg ${x.played}gp | ${x.components.map((c) => `${c.label.split(' ')[0]} ${c.value.toFixed(1)}`).join(' ')}`));
      const perTeam = new Map<string, number>(); for (const x of list) perTeam.set(x.teamId, (perTeam.get(x.teamId) ?? 0) + 1);
      console.log(`   max per team in top 10: ${Math.max(...perTeam.values())}`);
    }
    if (values['roy-mpg']) {
      const alt = scoreAwardModel(logs, games, asOf, awardModelContext(save, season, priorMipGameScores(save, season, asOf)), { ROY: Number(values['roy-mpg']) });
      const ladder = (xs: typeof alt.ROY) => xs.filter((x) => x.qualified && eligibilityPace(x.counted, x.teamGames) !== 'INELIGIBLE');
      const live = ladder(scored.ROY), exp = ladder(alt.ROY), liveIds = new Set(live.map((x) => x.playerId));
      const nm = (id: string) => names.get(id) ?? id;
      console.log(`
ROY floor comparison: live ${live.length} qualified, ${values['roy-mpg']} MPG ${exp.length}`);
      console.log(`   winner live: ${live[0] ? nm(live[0].playerId) : '-'} | at ${values['roy-mpg']} MPG: ${exp[0] ? nm(exp[0].playerId) : '-'}${live[0]?.playerId === exp[0]?.playerId ? ' (unchanged)' : ' (CHANGED)'}`);
      console.log(`   top 3 live: ${live.slice(0, 3).map((x) => nm(x.playerId)).join(', ')} | exp: ${exp.slice(0, 3).map((x) => nm(x.playerId)).join(', ')}`);
      for (const x of exp.filter((x) => !liveIds.has(x.playerId))) console.log(`   added: ${nm(x.playerId).padEnd(24)} ${x.teamId} rank ${exp.indexOf(x) + 1} score ${x.score.toFixed(1)} ${x.mpg.toFixed(1)}mpg ${x.played}gp`);
    }
  } finally { save.close(); }
}

if (values.simulate) { if (!values.out) throw new Error('--out required'); await simulate(values.out, Number(values.seed)); report(values.out); }
else if (values.save) report(values.save);
else console.log('Pass --save <file> or --simulate --out <file>.');
