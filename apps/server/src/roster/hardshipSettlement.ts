import { contractYear, expenseLedger, revenueLedger, teamFinanceSeason, type SaveHandle } from '@nba/schema';
import { and, eq } from 'drizzle-orm';
import { savedSettings, updateSettingsNamespace } from '../save/settingsMemo.js';

export const HARDSHIP_NAMESPACE = 'hardship';
export type HardshipGrant = {
  authorizationId: string; requestId: string; teamId: string; season: number; date: string;
  playerId: string; contractId: string; termStart: string; termEnd: string; termDays: number; pay: number; capCharge: number; leagueReimbursement: number;
};
export type HardshipSettlement = { season: number; date: string; contracts: { contractId: string; teamId: string; pay: number; leagueReimbursement: number }[] };
export type HardshipNamespace = { grants?: Record<string, HardshipGrant>; settled?: Record<string, HardshipSettlement> };
type Namespace = HardshipNamespace;

/**
 * Season close (ruling msg_11f5c410e2b5): for each system-issued hardship deal of the cap year (expired, live or
 * terminated), book its earned gross pay as a PLAYER_SALARY expense and any league reimbursement as a distinct
 * revenue receipt, then update the season finance rollup once. Exactly once per season and contract (namespace
 * receipt + deterministic ledger ids); outside trade-cash counters; the 2-YOS cap charge stays on the cap books.
 * Only deals with a grant record are settled: legacy imported 10-days are never inferred.
 * Call inside the season-close transaction.
 */
export function settleHardshipSeason(save: SaveHandle, season: number, date: string): HardshipSettlement {
  if (!save.sqlite.inTransaction) throw new Error('Hardship settlement requires the season-close transaction.');
  const ns = (savedSettings(save)[HARDSHIP_NAMESPACE] as Namespace | undefined) ?? {};
  const done = ns.settled?.[String(season)];
  if (done) return done;
  const contracts: HardshipSettlement['contracts'] = [];
  const perTeam = new Map<string, { expense: number; revenue: number }>();
  for (const g of Object.values(ns.grants ?? {}).filter((x) => x.season === season)) {
    const y = save.db.select().from(contractYear).where(and(eq(contractYear.contractId, g.contractId), eq(contractYear.season, season))).get();
    if (!y) continue; // no saved evidence of earned pay: nothing is inferred
    const pay = y.baseSalary, reimbursement = y.isReimbursedMin ? (y.leagueReimbursement ?? 0) : 0;
    save.db.insert(expenseLedger).values({ id: `${season}-hardship-pay-${g.contractId}`, teamId: g.teamId, season, category: 'PLAYER_SALARY', amount: pay, date,
      note: `Hardship 10-day ${g.termStart} to ${g.termEnd}: earned gross salary.` }).run();
    if (reimbursement > 0) {
      save.db.insert(revenueLedger).values({ id: `${season}-hardship-reimbursement-${g.contractId}`, teamId: g.teamId, season, stream: 'OTHER', amount: reimbursement, date,
        note: `League reimbursement, veteran minimum 10-day (CBA IV §6(h)): gross pay ${pay} less the 2-YOS charge ${y.capHit}.` }).run();
    }
    const t = perTeam.get(g.teamId) ?? { expense: 0, revenue: 0 };
    perTeam.set(g.teamId, { expense: t.expense + pay, revenue: t.revenue + reimbursement });
    contracts.push({ contractId: g.contractId, teamId: g.teamId, pay, leagueReimbursement: reimbursement });
  }
  for (const [teamId, t] of perTeam) {
    const where = and(eq(teamFinanceSeason.teamId, teamId), eq(teamFinanceSeason.season, season));
    const f = save.db.select().from(teamFinanceSeason).where(where).get();
    if (f) save.db.update(teamFinanceSeason).set({ revenueTotal: f.revenueTotal + t.revenue, expenseTotal: f.expenseTotal + t.expense, operatingProfit: f.operatingProfit + t.revenue - t.expense }).where(where).run();
    else save.db.insert(teamFinanceSeason).values({ teamId, season, revenueTotal: t.revenue, expenseTotal: t.expense, operatingProfit: t.revenue - t.expense,
      payrollAtTaxDate: null, taxPaid: 0, isRepeater: false, taxpayerHistory: [], cashSentInTrades: 0, cashReceivedInTrades: 0 }).run();
  }
  const settlement: HardshipSettlement = { season, date, contracts };
  updateSettingsNamespace(save, HARDSHIP_NAMESPACE, (v) => { const cur = (v ?? {}) as Namespace; return { ...cur, settled: { ...(cur.settled ?? {}), [String(season)]: settlement } }; });
  return settlement;
}
