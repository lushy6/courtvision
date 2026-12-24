import { buildLeagueCalendar } from '@nba/cba';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { buildHost } from '../host.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { probePair } from '../soak/fiveSeasonSoak.js';

/**
 * Read-only in-season trade-acceptance probe (Lane E/T, B9 calibration). Reproduces the soak's
 * AUTO_GM_V1 in-season probe: a fresh opening-night CHI save is advanced by month to the first stop
 * on/after Dec 16, then each of the 29 CPU teams gets one salary-matched 1-for-1 offer from
 * `probePair`. It only calls `POST /trades/validate`: nothing is ever committed.
 *
 *   npx tsx apps/server/src/cli/tradeProbe.ts --seed 41 [--work dir] [--out file.json]
 *
 * The advanced save is kept under --work and reused on the next run with the same seed, so a
 * before/after comparison sees byte-identical state. Both pools are probed: `EVALUABLE_V1` (the
 * soak's own preference for healthy one-year players) and `ALL` (every standard player).
 */
const { values } = parseArgs({ options: { seed: { type: 'string', default: '41' }, work: { type: 'string' }, out: { type: 'string' }, label: { type: 'string', default: 'run' } } });
const seed = Number(values.seed);
const work = values.work ?? join(tmpdir(), `nba-trade-probe-${seed}`);
const savesDir = join(work, 'saves');
const name = `probe-${seed}`;
const reuse = existsSync(join(savesDir, `${name}.sqlite`));
mkdirSync(savesDir, { recursive: true });
const log = (line: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const host = await buildHost({ savesDir, leaguePath: DEFAULT_LEAGUE, autoload: reuse ? name : null });
const call = async (method: 'GET' | 'POST', url: string, payload?: object) => {
  const r = await host.inject({ method, url: `/api${url}`, ...(payload ? { payload } : {}) });
  let json: Json = null;
  try { json = r.json(); } catch { json = r.body; }
  if (r.statusCode >= 500) throw new Error(`${method} ${url} -> ${r.statusCode} ${r.body.slice(0, 500)}`);
  return { status: r.statusCode, json };
};
const teamId = 'CHI';
if (!reuse) {
  const created = await call('POST', '/saves', { displayName: name, teamId, startOption: 'opening-night', seed });
  if (created.status !== 200 && created.status !== 201) throw new Error(JSON.stringify(created.json));
  if (created.json.name !== name) throw new Error(`save name ${created.json.name} != ${name}; rerun with that name`);
  const season = 2026;
  const deadline = buildLeagueCalendar(season).keyDates.tradeDeadline;
  for (let guard = 0; guard < 6; guard++) {
    const a = await call('POST', '/advance', { mode: 'month' });
    if (a.status !== 200) throw new Error(JSON.stringify(a.json));
    log(`advanced to ${a.json.to} (${a.json.stoppedReason})`);
    if (a.json.to >= `${season}-12-16` && a.json.to <= deadline) break;
  }
} else log(`reusing ${name}.sqlite`);

const teams = ((await call('GET', '/teams')).json as { id: string }[]).map(t => t.id).filter(id => id !== teamId).sort();
const mine = (await call('GET', `/teams/${teamId}/roster`)).json.players;
const result: Record<string, Json> = { seed, label: values.label, pools: {} };
for (const pool of ['EVALUABLE_V1', 'ALL'] as const) {
  const attempts: Json[] = [];
  for (const [i, partner] of teams.entries()) {
    const pair = probePair(i, 2026, mine, (await call('GET', `/teams/${partner}/roster`)).json.players, pool);
    if (!pair.get) { attempts.push({ partner, outcome: 'NO_SALARY_MATCH' }); continue; }
    const proposal = { teams: [teamId, partner], assets: [
      { kind: 'PLAYER', playerId: pair.give.id, from: teamId, to: partner }, { kind: 'PLAYER', playerId: pair.get.id, from: partner, to: teamId }] };
    const v = await call('POST', '/trades/validate', proposal);
    if (v.status !== 200) { attempts.push({ partner, give: pair.give.id, get: pair.get.id, outcome: 'ERROR', codes: [v.json?.code] }); continue; }
    const p = v.json, a = p.acceptance;
    const codes = [...new Set<string>([...(p.validation?.violations ?? []).map((x: Json) => `CBA:${x.code}`), ...(p.blockers ?? []).map((b: Json) => b.code)])].sort();
    const failed = a ? Object.entries(a.checks ?? {}).filter(([, ok]) => ok === false).map(([k]) => `AI:${k}`).sort() : [];
    attempts.push({ partner, give: pair.give.id, get: pair.get.id, legal: p.validation?.legal, committable: p.committable,
      outcome: !a ? 'UNVALUED' : a.accepted ? 'ACCEPTED' : 'REJECTED', codes: [...codes, ...failed],
      ...(a ? { utility: Math.round(a.utility), minimumEdge: a.minimumEdge, reasons: a.reasons } : {}),
      ...(!a ? { detail: p.blockers?.find((b: Json) => b.code === 'COUNTERPARTY_ACCEPTANCE_UNAVAILABLE')?.detail } : {}) });
  }
  const count = (f: (x: Json) => boolean) => attempts.filter(f).length;
  const codes: Record<string, number> = {};
  for (const t of attempts) for (const c of t.codes ?? []) codes[c] = (codes[c] ?? 0) + 1;
  const summary = { partners: attempts.length, noSalaryMatch: count(t => t.outcome === 'NO_SALARY_MATCH'), validated: count(t => t.outcome !== 'NO_SALARY_MATCH'),
    valued: count(t => t.outcome === 'ACCEPTED' || t.outcome === 'REJECTED'), unvalued: count(t => t.outcome === 'UNVALUED'),
    accepted: count(t => t.outcome === 'ACCEPTED'), rejected: count(t => t.outcome === 'REJECTED'), committable: count(t => t.committable), codes };
  result.pools[pool] = { summary, attempts };
  log(`[seed ${seed} ${values.label}] pool ${pool}: ${JSON.stringify(summary)}`);
}
await host.close();
const out = values.out ?? join(work, `probe-${seed}-${values.label}.json`);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(result, null, 2));
log(`wrote ${out}`);
