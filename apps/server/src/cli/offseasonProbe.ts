import { saveMeta, type SaveHandle } from '@nba/schema';
import { parseArgs } from 'node:util';
import { advanceOffseason } from '../offseason/calendar.js';
import { rfaSeasonFixture, saveStateHash } from '../offseason/rfaFixture.js';
import { offseasonContext } from '../offseason/options.js';
import { cpuTradeMetrics } from '../transactions/cpuTrades.js';
import { savedMetaColumns } from '../save/settingsMemo.js';

/**
 * Offseason cost and replay probe (work-queue Item 10, lane offseason-perf; measurement only).
 * Replays the `rfaSeason.seed{41,7,42}.test.ts` fixture one calendar day at a time, prints each day's wall time
 * and phase, and ends with a sha256 over every table, so a performance change can be shown to leave
 * the simulation byte-identical (run it before and after; the `stateHash` lines must match).
 *
 *   npx tsx apps/server/src/cli/offseasonProbe.ts --seed 7 [--until 2027-10-04] [--tables]
 */
const { values } = parseArgs({ options: {
  seed: { type: 'string', default: '7' }, until: { type: 'string', default: '2027-10-04' }, tables: { type: 'boolean', default: false },
} });
const s = rfaSeasonFixture(Number(values.seed));
const draftDone = (_s: SaveHandle, year: number) => ({ year, complete: true, unresolvedPickIds: [] });
const date = () => savedMetaColumns(s).currentDate;
const byPhase = new Map<string, { days: number; ms: number }>();
const t0 = performance.now();
let peakRss = 0;
while (date() < values.until!) {
  const a = performance.now();
  const r = advanceOffseason(s, draftDone, 'day');
  const ms = performance.now() - a;
  const phase = offseasonContext(s).phase;
  const agg = byPhase.get(phase) ?? byPhase.set(phase, { days: 0, ms: 0 }).get(phase)!;
  agg.days++; agg.ms += ms;
  peakRss = Math.max(peakRss, process.memoryUsage().rss);
  console.log(`${date()} ${phase} ${ms.toFixed(0)}ms ${r.stoppedReason} events=${r.events.length}`);
  if (r.stoppedReason !== 'COMPLETED') break;
}
const total = performance.now() - t0;
for (const [phase, v] of byPhase) console.log(`phase ${phase}: ${v.days} days, ${(v.ms / 1000).toFixed(1)} s`);
const trades = cpuTradeMetrics();
console.log(`cpuTrades committed=${trades.committed} offers=${trades.offers} validated=${trades.validated} prescreened=${trades.prescreened}`);
console.log(`total ${(total / 1000).toFixed(1)} s, peak rss ${(peakRss / 1e6).toFixed(0)} MB`);
const h = saveStateHash(s);
if (values.tables) for (const [t, v] of Object.entries(h.tables)) console.log(`  ${t} rows=${v.rows} ${v.hash}`);
console.log(`stateHash ${h.hash}`);
s.close();
