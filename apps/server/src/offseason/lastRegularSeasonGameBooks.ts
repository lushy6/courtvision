import { capException, capHold, contract, contractYear, deadMoney, game, leagueFinancials, rosterSlot, team, teamSeasonSnapshot, type SaveHandle } from '@nba/schema';
import { asc, eq } from 'drizzle-orm';
import { seasonFinancials } from '../save/financials.js';
import { savedMetaColumns } from '../save/settingsMemo.js';
import { preparedRead } from '../save/preparedRead.js';
import { offseasonSettings, writeOffseasonSettings } from './store.js';
import { OffseasonError } from './types.js';
import type { Statement } from 'better-sqlite3';

const scheduleReads = new WeakMap<SaveHandle['sqlite'], Statement>();

/** Raw saved evidence, NOT Tax Team Salary or a tax/floor/repeater assessment.
 * 2023 CBA Art. VII §2(d)(1)(i), printed pp.179–181 / PDF pp.203–205:
 * the base instant is the start of each team's own last regular-season game.
 * Actual incentives and other required later adjustments remain uncomputed.
 */
export interface LastRegularSeasonGameBooks {
  version: 1;
  season: number;
  teamId: string;
  date: string;
  status: 'RAW_BOOKS_CAPTURED';
  boundary: 'START_OF_TEAM_LAST_SCHEDULED_REGULAR_SEASON_GAME';
  game: typeof game.$inferSelect;
  team: typeof team.$inferSelect;
  contracts: (typeof contract.$inferSelect)[];
  contractYears: (typeof contractYear.$inferSelect)[];
  deadMoney: (typeof deadMoney.$inferSelect)[];
  operationalSnapshots: (typeof teamSeasonSnapshot.$inferSelect)[];
  capHolds: (typeof capHold.$inferSelect)[];
  capExceptions: (typeof capException.$inferSelect)[];
  rosterSlots: (typeof rosterSlot.$inferSelect)[];
  financials: {
    source: 'LEAGUE_FINANCIALS' | 'OFFSEASON_PROJECTION';
    projected: boolean;
    leagueRow: typeof leagueFinancials.$inferSelect | null;
    /** Original envelope (including legacy shape/provenance), never a normalized reconstruction. */
    projection: unknown;
  };
}

/** Only advance calls this, immediately before simulation within its IMMEDIATE transaction.
 * Re-read the persisted game/schedule. FINAL games and dates already passed are never backfilled.
 * Dates have no tip-off times: multiple regular-season games for one team on its last date
 * are ambiguous and fail closed rather than inventing which game was last.
 */
export function captureLastRegularSeasonGameBooks(save: SaveHandle, gameId: string, date: string): void {
  const g = preparedRead(save, game, 'WHERE id=?').get(gameId);
  const meta = savedMetaColumns(save);
  if (!g || g.status !== 'SCHEDULED' || g.seasonType !== 'REGULAR_SEASON' || g.date !== date || date < meta.currentDate) return;
  if (!save.sqlite.inTransaction) throw new Error('LAST_GAME_BOOKS requires the advance transaction.');
  let scheduleRead = scheduleReads.get(save.sqlite);
  if (!scheduleRead) {
    scheduleRead = save.sqlite.prepare("SELECT home_team_id AS homeTeamId,away_team_id AS awayTeamId,date FROM game WHERE season=? AND season_type='REGULAR_SEASON'");
    scheduleReads.set(save.sqlite, scheduleRead);
  }
  const schedule = scheduleRead.all(g.season) as { homeTeamId: string; awayTeamId: string; date: string }[];
  for (const teamId of [g.homeTeamId, g.awayTeamId]) {
    if (offseasonSettings(save).lastRegularSeasonGameBooks?.[g.season]?.[teamId]) continue;
    const own = schedule.filter(row => row.homeTeamId === teamId || row.awayTeamId === teamId);
    if (own.some(row => row.date > date)) continue;
    if (own.filter(row => row.date === date).length !== 1) {
      throw new OffseasonError(409, 'LAST_GAME_BOOKS_AMBIGUOUS_SCHEDULE', `LAST_GAME_BOOKS cannot identify ${teamId}'s last game on ${date} without tip-off ordering.`);
    }
    const fin = seasonFinancials(save, g.season);
    if (!fin.ok) throw new OffseasonError(409, 'LAST_GAME_BOOKS_FINANCIALS_UNAVAILABLE', `LAST_GAME_BOOKS cannot capture ${g.season} financial authority: ${fin.reason}.`);
    const headers = save.db.select().from(contract).orderBy(asc(contract.id)).all();
    const teamHeaders = new Set(headers.filter(c => c.teamId === teamId).map(c => c.id));
    // Include mismatched header/year ownership as evidence, without repairing it.
    const years = save.db.select().from(contractYear).where(eq(contractYear.season, g.season)).orderBy(asc(contractYear.id)).all()
      .filter(y => y.teamId === teamId || teamHeaders.has(y.contractId));
    const dead = save.db.select().from(deadMoney).where(eq(deadMoney.season, g.season)).orderBy(asc(deadMoney.id)).all().filter(row => row.teamId === teamId);
    const linkedHeaders = new Set([...years.map(y => y.contractId), ...dead.map(row => row.contractId)]);
    const captured: LastRegularSeasonGameBooks = {
      version: 1, season: g.season, teamId, date, status: 'RAW_BOOKS_CAPTURED', boundary: 'START_OF_TEAM_LAST_SCHEDULED_REGULAR_SEASON_GAME', game: g,
      team: save.db.select().from(team).where(eq(team.id, teamId)).get()!,
      contracts: headers.filter(c => c.teamId === teamId || linkedHeaders.has(c.id)), contractYears: years, deadMoney: dead,
      operationalSnapshots: save.db.select().from(teamSeasonSnapshot).where(eq(teamSeasonSnapshot.season, g.season)).orderBy(asc(teamSeasonSnapshot.id)).all().filter(row => row.teamId === teamId),
      capHolds: save.db.select().from(capHold).where(eq(capHold.season, g.season)).orderBy(asc(capHold.id)).all().filter(row => row.teamId === teamId),
      capExceptions: save.db.select().from(capException).where(eq(capException.season, g.season)).orderBy(asc(capException.id)).all().filter(row => row.teamId === teamId),
      rosterSlots: save.db.select().from(rosterSlot).where(eq(rosterSlot.teamId, teamId)).orderBy(asc(rosterSlot.id)).all(),
      financials: { source: fin.source, projected: fin.projected,
        leagueRow: save.db.select().from(leagueFinancials).where(eq(leagueFinancials.season, g.season)).get() ?? null,
        projection: offseasonSettings(save).financials?.[g.season] ?? null },
    };
    writeOffseasonSettings(save, off => ({ ...off, lastRegularSeasonGameBooks: { ...off.lastRegularSeasonGameBooks,
      [g.season]: { ...off.lastRegularSeasonGameBooks?.[g.season], [teamId]: captured } } }));
  }
}
