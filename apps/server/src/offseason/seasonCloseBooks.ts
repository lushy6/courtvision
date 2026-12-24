import { buildLeagueCalendar, type LeagueFinancials } from '@nba/cba';
import { contract, contractYear, deadMoney, game, leagueFinancials, teamSeasonSnapshot, type SaveHandle } from '@nba/schema';
import { asc, eq } from 'drizzle-orm';
import { seasonFinancials, type CapProjection } from '../save/financials.js';
import { offseasonSettings, recordEvents, writeOffseasonSettings } from './store.js';
import { OffseasonError } from './types.js';
import { assessSeasonTax } from './seasonTaxAssessment.js';
import { settleHardshipSeason } from '../roster/hardshipSettlement.js';

/** Evidence captured at the boundary. The season tax/floor assessment is a separate record (seasonTaxAssessment.ts);
 * this archive itself is not a certified apron or frozen-pick assessment.
 * In particular, imported bonus outcomes and pre-save tax/apron history are not supplied.
 * Keep raw headers (including terminated deals) and years: do not reconstruct them after FA.
 */
export interface SeasonCloseBooks {
  version: 1;
  season: number;
  date: string;
  status: 'BOOKS_CAPTURED';
  financials: {
    source: 'LEAGUE_FINANCIALS' | 'OFFSEASON_PROJECTION';
    projected: boolean;
    lf: LeagueFinancials;
    leagueRow: typeof leagueFinancials.$inferSelect | null;
    projection: CapProjection | null;
  };
  contractYears: { contract: typeof contract.$inferSelect; year: typeof contractYear.$inferSelect }[];
  deadMoney: (typeof deadMoney.$inferSelect)[];
  /** Existing operational rows only; their default flags are not historical certification. */
  operationalSnapshots: (typeof teamSeasonSnapshot.$inferSelect)[];
}

/** Called after the final day's games, inside advance's IMMEDIATE transaction.
 * Never backfill old saves from later books. Never invoke from rollover or a GET.
 */
export function captureSeasonCloseBooks(save: SaveHandle, season: number, date: string): void {
  if (date !== buildLeagueCalendar(season).keyDates.regularSeasonEnd) return;
  if (!save.sqlite.inTransaction) throw new Error('CLOSE_BOOKS requires the day transition transaction.');
  if (offseasonSettings(save).seasonCloseBooks?.[season]) return;
  const games = save.db.select().from(game).where(eq(game.season, season)).all().filter(g => g.seasonType === 'REGULAR_SEASON');
  if (!games.length || games.some(g => g.status !== 'FINAL' || g.date > date)) {
    throw new OffseasonError(409, 'CLOSE_BOOKS_GAMES_INCOMPLETE', 'CLOSE_BOOKS requires all scheduled regular-season games to be final by the closing date.');
  }
  const fin = seasonFinancials(save, season);
  if (!fin.ok) throw new OffseasonError(409, 'CLOSE_BOOKS_FINANCIALS_UNAVAILABLE', `CLOSE_BOOKS cannot capture ${season} financial authority: ${fin.reason}.`);
  const rows = save.db.select({ contract, year: contractYear }).from(contractYear).innerJoin(contract, eq(contract.id, contractYear.contractId))
    .where(eq(contractYear.season, season)).orderBy(asc(contractYear.id)).all();
  const captured: SeasonCloseBooks = {
    version: 1, season, date, status: 'BOOKS_CAPTURED',
    financials: { source: fin.source, projected: fin.projected, lf: fin.lf,
      leagueRow: save.db.select().from(leagueFinancials).where(eq(leagueFinancials.season, season)).get() ?? null,
      projection: fin.projection },
    contractYears: rows,
    deadMoney: save.db.select().from(deadMoney).where(eq(deadMoney.season, season)).orderBy(asc(deadMoney.id)).all(),
    operationalSnapshots: save.db.select().from(teamSeasonSnapshot).where(eq(teamSeasonSnapshot.season, season)).orderBy(asc(teamSeasonSnapshot.id)).all(),
  };
  writeOffseasonSettings(save, off => ({ ...off, seasonCloseBooks: { ...off.seasonCloseBooks, [season]: captured } }));
  recordEvents(save, [{ id: `${season}:CLOSE_BOOKS`, season, date, kind: 'CLOSE_BOOKS',
    summary: 'Regular-season books captured from persisted terms and financial authority; frozen-pick assessment remains uncomputed.' }]);
  // Same transaction: luxury tax, distribution and floor shortfall from each team's last-game books.
  assessSeasonTax(save, season, date, { lf: fin.lf, projected: fin.projected });
  // Plan 1A: system-issued hardship deals settle gross pay and any league reimbursement, once per season.
  settleHardshipSeason(save, season, date);
}
