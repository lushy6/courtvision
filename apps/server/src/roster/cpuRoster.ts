import { buildLeagueCalendar, hardCapLine, teamSalary } from '@nba/cba';
import { deriveSeed, diffDays, type IsoDate } from '@nba/core';
import { contract, contractYear, game, person, rosterSlot, teamStrategyState, transactionLedger, type SaveHandle } from '@nba/schema';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { teamSigningState } from '../offseason/freeAgency.js';
import { seasonFinancials } from '../save/financials.js';
import { savedMetaColumns } from '../save/settingsMemo.js';
import { ageOn, SaveReader } from '../save/readModel.js';
import { ConversionError, convertCpuTwoWay } from './twoWayConversion.js';
import { buyoutCpuContract, capYearOf, WaiveError } from './waive.js';

class HardCapBreach extends Error {}

/** Cap-year payroll against the team's hard-cap line (Infinity when not hard-capped), as the soak invariant measures it. */
function hardCapPosition(save: SaveHandle, teamId: string, year: number, lf: Parameters<typeof teamSalary>[2]) {
  const st = teamSigningState(save, teamId, year - 1);
  return { salary: teamSalary({ ...st.books, capHolds: [] }, year, lf, { offseason: false }), line: st.hardCap === 'NONE' ? Infinity : hardCapLine(st.hardCap, lf) };
}

/** GAME policy, not CBA rules: late-season promotions and one veteran agreement per seller.
 * All roster, calendar, guarantee, cap/apron and owner constraints stay in the user rule paths.
 */
export function runCpuRosterDay(save: SaveHandle, date: IsoDate): { conversions: string[]; buyouts: string[] } {
  if (!save.sqlite.inTransaction) throw new Error('CPU roster decisions require the day transaction');
  const result = { conversions: [] as string[], buyouts: [] as string[] };
  const year = capYearOf(date), cal = buildLeagueCalendar(year);
  if (date < cal.keyDates.waiveForGuarantee || date > cal.keyDates.regularSeasonEnd) return result;
  const meta = savedMetaColumns(save);
  const afterDeadline = diffDays(cal.keyDates.tradeDeadline, date);
  // Promotions are reviewed weekly; each team's buyout review is spread over the three weeks after the deadline.
  const promotionDay = diffDays(cal.keyDates.waiveForGuarantee, date) % 7 === 0;
  if (!promotionDay && (afterDeadline < 1 || afterDeadline > 21)) return result;
  const allSlots = save.db.select().from(rosterSlot).all();
  const allTeams = [...new Set(allSlots.map(s => s.teamId))].filter(t => t !== meta.userTeamId).sort();
  // Off promotion days only teams whose seeded buyout review falls today can act; read ratings for them alone
  // (ratings are not memoized inside the day transaction, so a league-wide read every day is the cost).
  const teams = promotionDay ? allTeams : allTeams.filter(t => afterDeadline === 1 + deriveSeed(meta.saveSeed, 'cpu-buyout-review', year, t) % 21);
  if (!teams.length) return result;
  const teamSet = new Set(teams);
  const slots = allSlots.filter(s => teamSet.has(s.teamId));
  const ratings = new SaveReader(save).ratings(slots.map(s => s.playerId));
  const value = (id: string) => ratings.get(id)?.overall ?? -Infinity;
  const fin = seasonFinancials(save, year);
  for (const teamId of teams) {
    const roster = slots.filter(s => s.teamId === teamId).sort((a, b) => value(b.playerId) - value(a.playerId) || a.playerId.localeCompare(b.playerId));
    const live = save.db.select().from(contract).where(and(eq(contract.teamId, teamId), isNull(contract.terminatedDate))).all();
    if (promotionDay) for (const [rank, slot] of roster.entries()) {
      if (rank >= 13 || slot.slotType !== 'TWO_WAY' || !Number.isFinite(value(slot.playerId))) continue;
      // A clear rotation place, rather than an alphabetical tie at the edge of the roster.
      if (roster[13] && value(slot.playerId) < value(roster[13]!.playerId) + 1) continue;
      const c = live.find(c => c.playerId === slot.playerId && c.type === 'TWO_WAY');
      if (!c) continue;
      try { convertCpuTwoWay(save, c.id, teamId, date); result.conversions.push(c.playerId); }
      catch (e) { if (!(e instanceof ConversionError)) throw e; }
    }
    if (!fin.ok || afterDeadline !== 1 + deriveSeed(meta.saveSeed, 'cpu-buyout-review', year, teamId) % 21) continue;
    if (save.db.select().from(transactionLedger).where(and(eq(transactionLedger.teamId, teamId), eq(transactionLedger.season, year), eq(transactionLedger.type, 'BUYOUT'))).get()) continue;
    const strategy = save.db.select().from(teamStrategyState).where(and(eq(teamStrategyState.teamId, teamId), eq(teamStrategyState.season, year))).orderBy(desc(teamStrategyState.date)).get();
    const games = save.db.select().from(game).where(and(eq(game.season, year), eq(game.status, 'FINAL'))).all()
      .filter(g => g.date <= date && (g.homeTeamId === teamId || g.awayTeamId === teamId));
    const wins = games.filter(g => g.homeTeamId === teamId ? g.homeScore! > g.awayScore! : g.awayScore! > g.homeScore!).length;
    if (strategy?.direction !== 'REBUILD' && (games.length < 40 || wins / games.length >= 0.5)) continue;
    for (const slot of roster.slice(3).reverse()) {
      if (slot.slotType !== 'STANDARD') continue;
      // Poor rebuilding rosters can give a marginal veteran rotation minutes. Protect the top three;
      // otherwise either a small role (outside the top eight) or low absolute value warrants release.
      if (roster.indexOf(slot) < 8 && value(slot.playerId) > 76) continue;
      const age = ageOn(save.db.select().from(person).where(eq(person.id, slot.playerId)).get()?.birthDate ?? null, date);
      if (age === null || age < 30) continue;
      const c = live.find(c => c.playerId === slot.playerId && c.type !== 'TWO_WAY');
      if (!c) continue;
      const salary = save.db.select().from(contractYear).where(and(eq(contractYear.contractId, c.id), eq(contractYear.season, year))).get();
      // A quarter of an MLE is already meaningful money for a veteran outside the primary rotation.
      if (!salary || salary.baseSalary < fin.lf.ntMLE / 4) continue;
      // A buyout leaves dead money on the books and can raise payroll; a hard-capped team must never end above its line.
      try {
        save.sqlite.transaction(() => {
          buyoutCpuContract(save, c.id, teamId, date);
          const { salary: after, line } = hardCapPosition(save, teamId, year, fin.lf);
          if (after > line) throw new HardCapBreach();
        })();
        result.buyouts.push(c.playerId); break;
      }
      catch (e) { if (!(e instanceof WaiveError) && !(e instanceof HardCapBreach)) throw e; }
    }
  }
  return result;
}
