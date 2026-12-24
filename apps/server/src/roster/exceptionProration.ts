import { exceptionRules, type SigningExceptionType, type SigningTeamState } from '@nba/cba';
import { capException, team, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { nextSeasonFinancials } from '../offseason/financials.js';
import { savedMetaColumns, savedSettings, updateSettingsNamespace } from '../save/settingsMemo.js';

const TYPES = ['NT_MLE', 'TP_MLE', 'ROOM_MLE', 'BAE'] as const;
interface Capture { date: string; authority: string; balances: Record<string, Partial<Record<SigningExceptionType, number>>> }
interface Captures { version: 1; seasons: Record<string, Capture> }
const captures = (save: SaveHandle): Captures | undefined => {
  const raw = savedSettings(save).exceptionProration as Captures | undefined;
  return raw?.version === 1 && raw.seasons && typeof raw.seasons === 'object' && !Array.isArray(raw.seasons) ? raw : undefined;
};

/** CBA VII §6(n)(4): save the actual unused balance at the beginning of January
 * 10, before the first signing/day mutation. Later dates never backfill it.
 * Called only under the calendar/signing writer's outer transaction.
 */
export function captureExceptionProrationBalances(save: SaveHandle, season: number, date: string): boolean {
  if (date !== `${season + 1}-01-10` || savedMetaColumns(save).currentDate > date) return false;
  if (!save.sqlite.inTransaction) throw new Error('January 10 balances require the signing/calendar transaction');
  if (captures(save)?.version === 1 && captures(save)?.seasons[season]) return false;
  const fin = nextSeasonFinancials(save, season);
  if (!fin) return false;
  const amounts = TYPES.map(type => exceptionRules(type, fin.lf).amount);
  const rows = save.db.select().from(capException).where(eq(capException.season, season)).all();
  const balances: Capture['balances'] = {};
  for (const t of save.db.select({ id: team.id }).from(team).all()) {
    const byType: Capture['balances'][string] = {};
    for (const [i, type] of TYPES.entries()) {
      const existing = rows.filter(e => e.teamId === t.id && e.type === type);
      const amount = amounts[i]!;
      if (existing.some(e => e.originalAmount !== amount || !Number.isSafeInteger(e.remainingAmount) || e.remainingAmount < 0 || e.remainingAmount > amount)) continue;
      const used = existing.reduce((sum, e) => sum + e.originalAmount - e.remainingAmount, 0);
      if (used <= amount) byType[type] = amount - used;
    }
    balances[t.id] = byType;
  }
  updateSettingsNamespace(save, 'exceptionProration', raw => {
    const old = raw as Captures | undefined;
    return { version: 1, seasons: { ...(old?.version === 1 ? old.seasons : {}), [season]: { date, authority: JSON.stringify(amounts), balances } } } satisfies Captures;
  });
  return true;
}

/** Missing, legacy, or mismatched authority stays unknown; never today's balance. */
export function exceptionProrationEvidence(save: SaveHandle, teamId: string, season: number): SigningTeamState['exceptionUnusedOnJan10'] {
  const doc = captures(save), row = doc?.version === 1 ? doc.seasons[season] : undefined;
  if (!row || row.date !== `${season + 1}-01-10`) return undefined;
  const fin = nextSeasonFinancials(save, season);
  if (!fin || row.authority !== JSON.stringify(TYPES.map(type => exceptionRules(type, fin.lf).amount))) return undefined;
  const values = row.balances?.[teamId];
  if (!values || TYPES.some(type => values[type] !== undefined && (!Number.isSafeInteger(values[type]) || values[type]! < 0 || values[type]! > exceptionRules(type, fin.lf).amount))) return undefined;
  return values;
}
