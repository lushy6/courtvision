import { projectStepien, stepienInventory } from '@nba/cba';
import { draftPick, openSaveDb, pickProtection, swapRight } from '@nba/schema';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { buildHost } from '../host.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { savedPickSource } from '../save/pickSource.js';
import { inspect, pickTradeBlockers, unresolvedFirstRoundPicks } from '../transactions/tradeService.js';

/**
 * Read-only diagnostic (trade AI slice 3): why first-round picks are or are not tradeable on the real
 * league. Builds a fresh opening-night save, then prints the unresolved first-round evidence (source
 * conditions by kind and year, unexercised swap rows), the picks P4 counts as not owned, and the
 * per-pick trade blockers.
 *
 *   npx tsx apps/server/src/cli/stepienProbe.ts [--seed 41] [--work dir]
 */
const { values } = parseArgs({ options: { seed: { type: 'string', default: '41' }, work: { type: 'string' } } });
const seed = Number(values.seed);
const work = values.work ?? join(tmpdir(), `nba-stepien-probe-${seed}`);
const savesDir = join(work, 'saves');
const name = `stepien-probe-${seed}`;
const file = join(savesDir, `${name}.sqlite`);
if (existsSync(file)) rmSync(file);
mkdirSync(savesDir, { recursive: true });
const host = await buildHost({ savesDir, leaguePath: DEFAULT_LEAGUE, autoload: null });
const created = await host.inject({ method: 'POST', url: '/api/saves', payload: { displayName: name, teamId: 'CHI', startOption: 'opening-night', seed } });
if (created.statusCode !== 200 && created.statusCode !== 201) throw new Error(created.body);
await host.close();

const save = openSaveDb(file, { migrate: false });
const source = savedPickSource(save);
const nextDraftYear = 2027;
const picks = save.db.select().from(draftPick).all();
const protections = save.db.select().from(pickProtection).all();
const swaps = save.db.select().from(swapRight).all().filter(s => s.exercised === null);
const r1Conditions = source?.conditions.filter(n => n.round === 1 && n.draftYear >= nextDraftYear) ?? [];
const count = <T,>(xs: T[], key: (x: T) => string) => Object.fromEntries([...new Set(xs.map(key))].sort().map(k => [k, xs.filter(x => key(x) === k).length]));
console.log(JSON.stringify({
  sourcePresent: !!source,
  r1Conditions: { total: r1Conditions.length, byKind: count(r1Conditions, n => n.kind), byYear: count(r1Conditions, n => String(n.draftYear)) },
  r1Swaps: swaps.filter(s => s.round === 1 && s.draftYear >= nextDraftYear).map(s => ({ id: s.id, holder: s.holderTeamId, year: s.draftYear, kind: s.kind, pool: s.pool })),
}, null, 2));
const r1 = picks.filter(p => p.round === 1 && p.draftYear >= nextDraftYear && !p.extinguished && !p.resolvedPlayerId);
const unresolved = unresolvedFirstRoundPicks(r1, { nextDraftYear, swaps, source });
const blockers = r1.map(p => pickTradeBlockers(p, { nextDraftYear, protections, swaps, source }));
console.log(JSON.stringify({
  firstRoundPicks: r1.length,
  p4NotOwned: unresolved.size,
  frozen: r1.filter(p => p.frozenPermanent).length,
  blockerCounts: count(blockers.flat(), c => c),
  outrightTradeable: blockers.filter(b => b.length === 0).length,
  sampleConditions: r1Conditions.slice(0, 6).map(n => ({ kind: n.kind, year: n.draftYear, from: n.originalOwnerId, to: n.currentOwnerId, involved: n.involvedTeamIds, text: n.conditionText.slice(0, 140) })),
}, null, 2));
// Which teams already fail Stepien before any trade once P4's unowned picks are removed.
const base = inspect(save, { teams: ['ATL', 'BOS'], assets: [] }, { cpuProposerTeamId: 'ATL', version: false }).ctx;
const p4Picks = stepienInventory(Object.values(base.picks), base.stepienUnowned);
const teamIds = [...new Set(picks.map(p => p.originalOwnerId))].sort();
const preViolating = teamIds.filter(t => projectStepien(p4Picks, nextDraftYear, [t]).violations.length > 0);
console.log(JSON.stringify({ preTradeP4Violations: { teams: preViolating.length, ids: preViolating } }));
const clean = teamIds.filter(t => !preViolating.includes(t) && t !== 'CHI');
// Each outright-tradeable first, alone, CPU owner to a pre-trade-clean CPU team, through the authoritative inspect.
const stepien: Record<string, number> = { pass: 0, violation: 0, unavailable: 0 };
const details: string[] = [];
for (const p of r1.filter((_, i) => blockers[i]!.length === 0 && r1[i]!.currentOwnerId !== 'CHI')) {
  const to = clean.find(t => t !== p.currentOwnerId)!;
  const { preview } = inspect(save, { teams: [p.currentOwnerId, to], assets: [{ kind: 'PICK', pickId: p.id, from: p.currentOwnerId, to }] },
    { cpuProposerTeamId: p.currentOwnerId, version: false });
  const v = preview.validation.violations.filter(x => x.code === 'STEPIEN_VIOLATION');
  if (!v.length) stepien.pass!++;
  else if (v.some(x => x.detail.startsWith('Cannot establish'))) { stepien.unavailable!++; details.push(`${p.id}: ${v[0]!.detail}`); }
  else { stepien.violation!++; if (details.length < 12) details.push(`${p.id}: ${v.map(x => x.detail).join('; ')}`); }
}
console.log(JSON.stringify({ stepienAlone: stepien, details }, null, 2));
save.close();
