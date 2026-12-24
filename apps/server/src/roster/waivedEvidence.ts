import { buildLeagueCalendar, type SigningPlayer } from '@nba/cba';
import { contract, contractYear, transactionLedger, type SaveHandle } from '@nba/schema';
import { and, eq, or } from 'drizzle-orm';

const MARKER = '\nWAIVED_SALARY_V1:';

/** Immutable salary snapshot taken before termination or buyout reductions; no schema migration. */
export function waiverSalaryNote(save: SaveHandle, contractId: string, date: string): string {
  const year = Number(date.slice(0, 4));
  const season = date >= `${year}-07-01` ? year : year - 1;
  const k = buildLeagueCalendar(season).keyDates;
  if (date < k.regularSeasonStart || date > k.regularSeasonEnd) return '';
  const y = save.db.select().from(contractYear).where(and(eq(contractYear.contractId, contractId), eq(contractYear.season, season))).get();
  return MARKER + JSON.stringify({ season, salary: y?.baseSalary ?? null, source: 'CONTRACT_YEAR_BEFORE_WAIVER', ref: y?.id ?? null, contractId });
}

/** Null means a current-season waiver exists without trustworthy salary evidence, not zero salary. */
export function waivedSigningEvidence(save: SaveHandle, playerId: string, season: number, date: string): Pick<SigningPlayer, 'waivedThisSeasonSalary'> {
  const k = buildLeagueCalendar(season).keyDates;
  // No date can be both inside this regular season and on/before an earlier offseason day.
  // Keep the same empty evidence without scanning every prior season's waiver ledger per offer.
  if (date < k.regularSeasonStart) return {};
  const inWindow = (d: string) => d >= k.regularSeasonStart && d <= k.regularSeasonEnd && d <= date;
  const rows = save.db.select().from(transactionLedger)
    .where(or(eq(transactionLedger.type, 'WAIVE'), eq(transactionLedger.type, 'BUYOUT'))).all()
    .filter(r => r.playerIds.includes(playerId) && inWindow(r.date));
  // GAME_CONVENTION: unexplained in-season terminations are possible legacy waivers; fail closed above the apron.
  const ended = save.db.select().from(contract).where(eq(contract.playerId, playerId)).all()
    .filter(c => c.terminatedDate && inWindow(c.terminatedDate));
  if (ended.some(c => !rows.some(r => r.contractId === c.id))) return { waivedThisSeasonSalary: null };
  if (!rows.length) return {};
  let salary = 0;
  for (const row of rows) {
    try {
      const index = row.notes?.lastIndexOf(MARKER) ?? -1;
      if (index < 0) return { waivedThisSeasonSalary: null };
      const e = JSON.parse(row.notes!.slice(index + MARKER.length));
      if (e.season !== season || e.contractId !== row.contractId || e.source !== 'CONTRACT_YEAR_BEFORE_WAIVER' ||
        typeof e.ref !== 'string' || !e.ref || !Number.isSafeInteger(e.salary) || e.salary < 0) return { waivedThisSeasonSalary: null };
      salary = Math.max(salary, e.salary);
    } catch { return { waivedThisSeasonSalary: null }; }
  }
  return { waivedThisSeasonSalary: salary };
}
