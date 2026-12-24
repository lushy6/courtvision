/**
 * Read-only probe: how many QO-eligible contracts in the real dataset get exact QO terms, by contract type and rule.
 * Builds an in-memory save (nothing on disk is written), moves it to the 2027 QO window and persists the GAME cap
 * projection there, exactly as the offseason calendar would, then prices every eligible contract with `qoAmountOffer`.
 *
 *   npx tsx apps/server/src/cli/qoAmountProbe.ts [--json]
 */
import { readFileSync } from 'node:fs';
import { playoffSeries, saveMeta, season } from '@nba/schema';
import type { LeagueFile } from '@nba/league-import';
import { eq } from 'drizzle-orm';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { ensureCapProjection } from '../offseason/financials.js';
import { offseasonContext } from '../offseason/options.js';
import { expiringContracts, qoAmountOffer } from '../offseason/qualifyingOffers.js';

const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
const save = createSaveFromLeague(':memory:', league, { name: 'QO probe', saveSeed: 41, userTeamId: 'CHI' });
save.db.update(saveMeta).set({ currentDate: '2027-06-20' }).run();
save.db.update(season).set({ phase: 'POST_FINALS_PRE_DRAFT' }).where(eq(season.season, 2026)).run();
save.db.insert(playoffSeries).values({ id: '2026-FINALS', season: 2026, round: 'FINALS', conference: null,
  highSeedTeamId: 'OKC', lowSeedTeamId: 'BOS', highSeed: 1, lowSeed: 1, bestOf: 7, format: '2-2-1-1-1',
  gameIds: [], highWins: 4, lowWins: 0, winnerTeamId: 'OKC' }).run();
ensureCapProjection(save, offseasonContext(save));

const eligible = expiringContracts(save, 2026).filter((e) => e.qoEligible);
type Row = { type: string; eligible: number; exact: number; byRule: Record<string, number>; byBinding: Record<string, number>; unavailable: Record<string, number> };
const rows = new Map<string, Row>();
const examples: { playerId: string; teamId: string; type: string; priorBase: number; nextYos: number; rule: string; binding?: string; amount: number }[] = [];
for (const e of eligible) {
  const r = rows.get(e.c.type) ?? { type: e.c.type, eligible: 0, exact: 0, byRule: {}, byBinding: {}, unavailable: {} };
  rows.set(e.c.type, r);
  r.eligible++;
  const { offer, reason } = qoAmountOffer(save, e, 2027);
  if (offer) {
    r.exact++;
    const rule = offer.rule?.id ?? 'LEGACY';
    r.byRule[rule] = (r.byRule[rule] ?? 0) + 1;
    const binding = offer.rule && 'binding' in offer.rule ? offer.rule.binding : undefined;
    if (binding) r.byBinding[binding] = (r.byBinding[binding] ?? 0) + 1;
    examples.push({ playerId: e.c.playerId, teamId: e.c.teamId, type: e.c.type, priorBase: e.y.baseSalary, nextYos: e.nextYos, rule,
      ...(binding ? { binding } : {}), amount: offer.tenderTerms.baseSalary });
  } else {
    const why = (reason ?? 'unknown').replace(/^Exact qualifying offer unavailable( \([^)]*\))?: /, '');
    r.unavailable[why] = (r.unavailable[why] ?? 0) + 1;
  }
}
const result = {
  eligible: eligible.length,
  exact: [...rows.values()].reduce((n, r) => n + r.exact, 0),
  byType: [...rows.values()].sort((a, b) => b.eligible - a.eligible),
  examples: [...new Map(examples.map((x) => [`${x.type}:${x.binding ?? ''}`, x])).values()],
};
if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
else {
  console.log(`QO-eligible contracts: ${result.eligible}; exact terms: ${result.exact}`);
  for (const r of result.byType) console.log(`  ${r.type}: ${r.exact}/${r.eligible} exact`, JSON.stringify({ byRule: r.byRule, byBinding: r.byBinding, unavailable: r.unavailable }));
  console.log('Examples:');
  for (const x of result.examples) console.log(`  ${x.playerId} (${x.teamId}, ${x.type}, next YOS ${x.nextYos}): prior $${x.priorBase} -> QO $${x.amount} [${x.rule}${x.binding ? `, ${x.binding}` : ''}]`);
}
save.close();
