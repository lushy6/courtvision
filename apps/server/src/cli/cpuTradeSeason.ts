import { buildLeagueCalendar } from '@nba/cba';
import { draftPick, openSaveDb, trade, tradeAsset, tradeOffer } from '@nba/schema';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { buildHost } from '../host.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { advance } from '../season/loop.js';
import { cpuTradeLog, cpuTradeMetrics, readOffer, resetCpuTradeMetrics } from '../transactions/cpuTrades.js';

/**
 * One regular season on the real league with the CPU trade generator (trade AI slice 2 measurement).
 * Season only, no offseason. A fresh opening-night CHI save is advanced one day at a time to the end of
 * the regular season; the user team makes no moves (CPU offers to it simply expire).
 *
 *   npx tsx apps/server/src/cli/cpuTradeSeason.ts --seed 41 [--work dir] [--out file.json]
 *
 * Reports committed CPU trades (B9 target 25–60), the share inside the 14-day deadline rush, players and
 * picks moved, CPU offers to the user, and the generator's own wall time per simulated day.
 */
const { values } = parseArgs({ options: { seed: { type: 'string', default: '41' }, work: { type: 'string' }, out: { type: 'string' } } });
const seed = Number(values.seed);
const work = values.work ?? join(tmpdir(), `nba-cpu-trades-${seed}`);
const savesDir = join(work, 'saves');
const name = `cpu-trades-${seed}`;
const file = join(savesDir, `${name}.sqlite`);
if (existsSync(file)) rmSync(file);
mkdirSync(savesDir, { recursive: true });
const log = (line: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);

const host = await buildHost({ savesDir, leaguePath: DEFAULT_LEAGUE, autoload: null });
const created = await host.inject({ method: 'POST', url: '/api/saves', payload: { displayName: name, teamId: 'CHI', startOption: 'opening-night', seed } });
if (created.statusCode !== 200 && created.statusCode !== 201) throw new Error(created.body);
if (created.json().name !== name) throw new Error(`save name ${created.json().name} != ${name}`);
await host.close();

const save = openSaveDb(file, { migrate: false });
resetCpuTradeMetrics();
const dayMs: number[] = [];
const genMs: number[] = [];
const started = Date.now();
for (let guard = 0; guard < 260; guard++) {
  const before = cpuTradeMetrics().ms;
  const t0 = performance.now();
  const r = advance(save, 'day');
  dayMs.push(performance.now() - t0);
  genMs.push(cpuTradeMetrics().ms - before);
  if (guard % 20 === 0) log(`[seed ${seed}] ${r.to}: CPU trades so far ${cpuTradeMetrics().committed}`);
  if (r.stoppedReason !== 'COMPLETED' || r.to > buildLeagueCalendar(2026).keyDates.regularSeasonEnd) break;
}
const trades = cpuTradeLog(save);
const deadline = buildLeagueCalendar(2026).keyDates.tradeDeadline;
const rushStart = new Date(Date.parse(`${deadline}T00:00:00Z`) - 13 * 86_400_000).toISOString().slice(0, 10);
const assets = save.db.select().from(tradeAsset).all().filter(a => trades.some(t => t.id === a.tradeId));
const offers = save.db.select().from(tradeOffer).all().filter(o => readOffer(o));
const all = save.db.select().from(trade).all();
const round = new Map(save.db.select().from(draftPick).all().map(p => [p.id, p.round]));
const m = cpuTradeMetrics();
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
const summary = {
  seed, days: dayMs.length, committed: trades.length, target: '25-60',
  deadlineRush: { from: rushStart, to: deadline, trades: trades.filter(t => t.date >= rushStart && t.date <= deadline).length },
  byMonth: Object.fromEntries([...new Set(trades.map(t => t.date.slice(0, 7)))].sort().map(k => [k, trades.filter(t => t.date.startsWith(k)).length])),
  byMotive: Object.fromEntries(['BUY', 'SELL', 'RELIEF', 'BALANCE'].map(k => [k, trades.filter(t => (t.generator as { motive?: string })?.motive === k).length])),
  playersMoved: assets.filter(a => a.assetType === 'PLAYER').length, picksMoved: assets.filter(a => a.assetType === 'PICK').length,
  firstRoundPicksMoved: assets.filter(a => a.assetType === 'PICK' && round.get(a.refId ?? '') === 1).length,
  tradesWithFirst: trades.filter(t => assets.some(a => a.tradeId === t.id && a.assetType === 'PICK' && round.get(a.refId ?? '') === 1)).length,
  teamsInvolved: new Set(trades.flatMap(t => t.teams)).size,
  userOffers: { made: offers.length, byStatus: Object.fromEntries([...new Set(offers.map(o => o.status))].map(s => [s, offers.filter(o => o.status === s).length])) },
  allExecutedTrades: all.length,
  generator: { windowDays: m.windowDays, prescreened: m.prescreened, candidates: m.candidates, validated: m.validated, rejected: m.rejected, msTotal: Math.round(m.ms), msPerDay: +(m.ms / Math.max(1, m.days)).toFixed(1),
    msPerWindowDay: +(m.ms / Math.max(1, m.windowDays)).toFixed(1), maxDayMs: Math.round(m.maxDayMs) },
  dayMs: { mean: Math.round(mean(dayMs)), generatorShare: +(mean(genMs) / Math.max(1, mean(dayMs))).toFixed(4) },
  wallSeconds: Math.round((Date.now() - started) / 1000),
};
log(`[seed ${seed}] ${JSON.stringify(summary)}`);
const out = values.out ?? join(work, `cpu-trades-${seed}.json`);
writeFileSync(out, JSON.stringify({ summary, trades }, null, 2));
log(`wrote ${out}`);
save.close();
