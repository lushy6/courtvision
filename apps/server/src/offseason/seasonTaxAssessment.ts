import {
  buildLeagueCalendar, distributeTaxProceeds, isRepeaterTaxpayer, luxuryTax, splitFloorShortfall, taxHistoryFromApronHistory, teamSalary, TAX_DISTRIBUTION_SHARE,
  type ApronStatus, type Contract, type LeagueFinancials, type TaxDistribution, type TaxHistory,
} from '@nba/cba';
import { diffDays, type IsoDate } from '@nba/core';
import { expenseLedger, inboxMessage, person, revenueLedger, saveMeta, team, teamApronHistory, teamFinanceSeason, teamSeasonSnapshot, type SaveHandle } from '@nba/schema';
import { and, asc, eq, gte, inArray, lt } from 'drizzle-orm';
import { recordSeasonApronHistory, savedApronHistory } from './apronHistory.js';
import { evaluateSeasonFrozenPicks } from './frozenPicks.js';
import type { LastRegularSeasonGameBooks } from './lastRegularSeasonGameBooks.js';
import { seasonLabel } from './options.js';
import { offseasonSettings, recordEvents, writeOffseasonSettings, type OffseasonEvent } from './store.js';
import { savedMetaColumns } from '../save/settingsMemo.js';
import { seasonFinancials } from '../save/financials.js';

/**
 * Season-end luxury tax, tax distribution and Minimum Team Salary shortfall (docs/research/02 §1.3, §1.7,
 * season timeline "Last regular-season day"). Assessed once, inside the same IMMEDIATE transaction that
 * captures the regular-season closing books, from each team's captured last-game books.
 *
 * Sourced: tax on Team Salary at the end of the regular season over the tax line, 2025-26+ rate tables;
 * repeater = paid in ≥3 of the previous 4 seasons; up to 50% of proceeds to non-taxpayers equally,
 * below-floor teams excluded; a below-floor team pays its shortfall to its roster players.
 * Every unsourced detail is a labelled GAME convention in `SEASON_TAX_CONVENTIONS`.
 */
export const SEASON_TAX_CONVENTIONS = [
  'GAME: Team Salary is the cap sheet rule applied to each team\'s books captured at the start of its own last regular-season game: base salary plus likely bonuses (or the booked hit for reimbursed minimums and Arenas sheets), dead money, no two-way contracts. Actual incentive outcomes and the Article VII §2(d)(1)(i)(A)–(F) adjustments are not modelled.',
  'GAME: repeater status reads only tax assessments saved in this franchise. Seasons before the save (or without a saved assessment) count as not paying tax, so no team can be a repeater before it has paid in 3 of 4 saved seasons; real pre-save history is never assumed.',
  `GAME: the distribution uses the full ${TAX_DISTRIBUTION_SHARE * 100}% "up to" maximum, split into equal whole-dollar shares; the indivisible remainder stays with the league.`,
  'GAME: tax, distributions and shortfall payments are booked on the last day of the regular season.',
  'GAME: the floor shortfall is split among players on standard, ten-day and hardship roster slots at the team\'s last game, pro rata by regular-season days on the roster (largest remainders, exact to the dollar).',
] as const;

export interface SeasonTaxTeam {
  teamId: string;
  booksDate: string;
  booksGameId: string;
  salary: number;
  isRepeater: boolean;
  /** Previous four seasons, oldest first; `false` includes seasons with no saved assessment. */
  taxpayerHistory: boolean[];
  taxBill: number;
  belowFloor: boolean;
  floorShortfall: number;
  /** Shortfall by player id; empty with `floorShortfallUnpaid` when no eligible roster day exists. */
  floorShortfallPayments: Record<string, number>;
  floorShortfallUnpaid: number;
  distributionReceived: number;
}

export interface SeasonTaxAssessment {
  version: 1;
  season: number;
  date: string;
  status: 'ASSESSED' | 'UNAVAILABLE';
  /** Present when UNAVAILABLE: nothing was charged or paid. */
  reason?: string;
  missingTeamIds?: string[];
  measurement: 'TEAM_LAST_REGULAR_SEASON_GAME_BOOKS';
  financials: { floor: number; tax: number; taxBracketSize: number; projected: boolean };
  conventions: readonly string[];
  /** For each of the previous four seasons: whether a saved assessment supplied the history. */
  historyBasis: Record<string, 'SAVED_ASSESSMENT' | 'NOT_IN_SAVE'>;
  teams: Record<string, SeasonTaxTeam>;
  distribution: TaxDistribution | null;
}

const SLOT_TYPES_PAID = new Set(['STANDARD', 'TEN_DAY', 'HARDSHIP']);
const money = (n: number) => `$${n.toLocaleString('en-US')}`;

/** Team Salary from captured books, using the cap sheet's contract rules. */
export function booksTeamSalary(b: LastRegularSeasonGameBooks, lf: LeagueFinancials): number {
  const headers = new Map(b.contracts.map((c) => [c.id, c]));
  const contracts: Contract[] = [];
  for (const y of b.contractYears) {
    const c = headers.get(y.contractId);
    // Header ownership decides the books (as on the cap sheet); a terminated deal is carried by its dead money.
    if (!c || c.teamId !== b.teamId || y.season !== b.season || y.optionExercised === false) continue;
    if (c.terminatedDate !== null && c.terminatedDate <= b.date) continue;
    const year: Contract['years'][number] = {
      season: y.season, baseSalary: y.baseSalary, guarantee: { type: y.guaranteeType, amount: y.guaranteeAmount },
      option: y.optionType, likelyBonus: y.likelyBonus, unlikelyBonus: y.unlikelyBonus,
    };
    if (y.isReimbursedMin || c.offerSheetArenasAveraging) year.reimbursedCapHit = y.capHit;
    contracts.push({ id: c.id, playerId: c.playerId, teamId: c.teamId, type: c.type, mechanism: c.mechanism, years: [year] });
  }
  const dead = b.deadMoney.filter((d) => d.teamId === b.teamId).map((d) => ({ season: d.season, amount: d.amount, stretched: d.isStretched }));
  return teamSalary({ contracts, capHolds: [], deadMoney: dead }, b.season, lf, { offseason: false });
}

/**
 * Saved tax history only, read from `team_apron_history` (rows exist only for ASSESSED seasons):
 * season → finished above the tax line, for the previous four seasons. A season without a row is false.
 */
export function savedTaxHistory(save: SaveHandle, teamId: string, season: number): { history: TaxHistory; basis: SeasonTaxAssessment['historyBasis'] } {
  const saved = savedApronHistory(save, teamId, { from: season - 4, to: season });
  const paid = taxHistoryFromApronHistory(saved);
  const history: Record<number, boolean> = {};
  const basis: SeasonTaxAssessment['historyBasis'] = {};
  for (let s = season - 4; s < season; s++) {
    history[s] = paid[s] ?? false;
    basis[s] = saved[s] ? 'SAVED_ASSESSMENT' : 'NOT_IN_SAVE';
  }
  return { history, basis };
}

/** League-level basis: which of the previous four seasons have any saved apron history. */
function leagueHistoryBasis(save: SaveHandle, season: number): SeasonTaxAssessment['historyBasis'] {
  const saved = new Set(save.db.selectDistinct({ season: teamApronHistory.season }).from(teamApronHistory)
    .where(and(gte(teamApronHistory.season, season - 4), lt(teamApronHistory.season, season))).all().map((r) => r.season));
  const basis: SeasonTaxAssessment['historyBasis'] = {};
  for (let s = season - 4; s < season; s++) basis[s] = saved.has(s) ? 'SAVED_ASSESSMENT' : 'NOT_IN_SAVE';
  return basis;
}

export function seasonTaxAssessment(save: SaveHandle, season: number): SeasonTaxAssessment | null {
  return offseasonSettings(save).seasonTaxAssessments?.[season] ?? null;
}

/**
 * Called by `captureSeasonCloseBooks` right after the archive is written, inside advance's transaction.
 * Writes exactly once per season; a replay or later call never recomputes, repays or backfills.
 */
export function assessSeasonTax(save: SaveHandle, season: number, date: string, fin: { lf: LeagueFinancials; projected: boolean }): void {
  if (!save.sqlite.inTransaction) throw new Error('SEASON_TAX requires the season-close transaction.');
  if (seasonTaxAssessment(save, season)) return;
  const { lf } = fin;
  const teams = save.db.select().from(team).orderBy(asc(team.id)).all();
  const books = offseasonSettings(save).lastRegularSeasonGameBooks?.[season] ?? {};
  const base = {
    version: 1 as const, season, date, measurement: 'TEAM_LAST_REGULAR_SEASON_GAME_BOOKS' as const,
    financials: { floor: lf.floor, tax: lf.tax, taxBracketSize: lf.taxBracketSize, projected: fin.projected },
    conventions: SEASON_TAX_CONVENTIONS,
  };
  const missing = teams.filter((t) => !books[t.id]).map((t) => t.id);
  if (missing.length) {
    // All teams are needed for the distribution; never charge part of the league from guessed books.
    const assessment: SeasonTaxAssessment = { ...base, status: 'UNAVAILABLE', missingTeamIds: missing, historyBasis: {}, teams: {}, distribution: null,
      reason: `${missing.length} team(s) have no books captured at the start of their last regular-season game (${missing.join(', ')}); books are never reconstructed afterwards.` };
    writeOffseasonSettings(save, (off) => ({ ...off, seasonTaxAssessments: { ...off.seasonTaxAssessments, [season]: assessment } }));
    recordEvents(save, [{ id: `${season}:SEASON_TAX`, season, date, kind: 'SEASON_TAX_UNAVAILABLE', summary: `Luxury tax, distribution and floor shortfall were not assessed: ${assessment.reason}` }]);
    return;
  }

  const seasonStart = buildLeagueCalendar(season).keyDates.regularSeasonStart;
  const historyBasis = leagueHistoryBasis(save, season);
  const assessed: Record<string, SeasonTaxTeam> = {};
  for (const t of teams) {
    const b = books[t.id]!;
    const salary = booksTeamSalary(b, lf);
    const { history } = savedTaxHistory(save, t.id, season);
    const isRepeater = isRepeaterTaxpayer(history, season);
    const taxBill = luxuryTax(salary, lf, isRepeater);
    const floorShortfall = Math.max(0, lf.floor - salary);
    const days = b.rosterSlots.filter((r) => SLOT_TYPES_PAID.has(r.slotType)).map((r) => ({
      playerId: r.playerId, days: Math.max(0, diffDays((r.since > seasonStart ? r.since : seasonStart) as IsoDate, date as IsoDate) + 1),
    }));
    const payments = splitFloorShortfall(floorShortfall, days);
    const paid = Object.values(payments).reduce((n, v) => n + v, 0);
    assessed[t.id] = {
      teamId: t.id, booksDate: b.date, booksGameId: b.game.id, salary, isRepeater,
      taxpayerHistory: Array.from({ length: 4 }, (_, i) => history[season - 4 + i] ?? false),
      taxBill, belowFloor: salary < lf.floor, floorShortfall, floorShortfallPayments: payments, floorShortfallUnpaid: floorShortfall - paid,
      distributionReceived: 0,
    };
  }
  const distribution = distributeTaxProceeds(Object.values(assessed).map((a) => ({ teamId: a.teamId, taxBill: a.taxBill, belowFloor: a.belowFloor })));
  for (const [id, amount] of Object.entries(distribution.shares)) assessed[id]!.distributionReceived = amount;

  const assessment: SeasonTaxAssessment = { ...base, status: 'ASSESSED', historyBasis, teams: assessed, distribution };
  writeOffseasonSettings(save, (off) => ({ ...off, seasonTaxAssessments: { ...off.seasonTaxAssessments, [season]: assessment } }));
  // Same transaction and same measured salaries: the season's apron history (the next seasons' repeater input).
  recordSeasonApronHistory(save, season, date, lf, Object.values(assessed).map((a) => ({ teamId: a.teamId, salary: a.salary })));
  evaluateSeasonFrozenPicks(save, season, date, lf);
  applyEffects(save, assessment);
}

function applyEffects(save: SaveHandle, a: SeasonTaxAssessment): void {
  const { season, date } = a;
  const events: OffseasonEvent[] = [];
  for (const t of Object.values(a.teams)) {
    const expenses = t.taxBill + (t.floorShortfall - t.floorShortfallUnpaid);
    if (t.taxBill > 0) {
      save.db.insert(expenseLedger).values({ id: `${season}-luxury-tax-${t.teamId}`, teamId: t.teamId, season, category: 'LUXURY_TAX', amount: t.taxBill, date,
        note: `${seasonLabel(season)} luxury tax on ${money(t.salary)} Team Salary (${t.isRepeater ? 'repeater' : 'standard'} rates).` }).run();
      events.push({ id: `${season}:LUXURY_TAX:${t.teamId}`, season, date, kind: 'LUXURY_TAX', entityId: t.teamId,
        summary: `${t.teamId} pays ${money(t.taxBill)} luxury tax on ${money(t.salary)} (${t.isRepeater ? 'repeater' : 'standard'} rates).` });
    }
    if (t.floorShortfall > 0) {
      const paid = t.floorShortfall - t.floorShortfallUnpaid;
      if (paid > 0) {
        save.db.insert(expenseLedger).values({ id: `${season}-floor-shortfall-${t.teamId}`, teamId: t.teamId, season, category: 'PLAYER_SALARY', amount: paid, date,
          note: `${seasonLabel(season)} Minimum Team Salary shortfall paid to ${Object.keys(t.floorShortfallPayments).length} roster player(s) (GAME split by roster days).` }).run();
      }
      events.push({ id: `${season}:FLOOR_SHORTFALL:${t.teamId}`, season, date, kind: 'FLOOR_SHORTFALL', entityId: t.teamId,
        summary: `${t.teamId} finished ${money(t.floorShortfall)} below the Minimum Team Salary and pays it to its roster players${t.floorShortfallUnpaid ? `; ${money(t.floorShortfallUnpaid)} has no eligible roster player and is recorded unpaid` : ''}.` });
    }
    if (t.distributionReceived > 0) {
      save.db.insert(revenueLedger).values({ id: `${season}-tax-distribution-${t.teamId}`, teamId: t.teamId, season, stream: 'TAX_DISTRIBUTION', amount: t.distributionReceived, date,
        note: `${seasonLabel(season)} luxury-tax distribution: equal share for non-taxpaying teams at or above the floor.` }).run();
      events.push({ id: `${season}:TAX_DISTRIBUTION:${t.teamId}`, season, date, kind: 'TAX_DISTRIBUTION', entityId: t.teamId,
        summary: `${t.teamId} receives a ${money(t.distributionReceived)} luxury-tax distribution.` });
    }
    const f = save.db.select().from(teamFinanceSeason).where(and(eq(teamFinanceSeason.teamId, t.teamId), eq(teamFinanceSeason.season, season))).get();
    const finance = { payrollAtTaxDate: t.salary, taxPaid: t.taxBill, isRepeater: t.isRepeater, taxpayerHistory: t.taxpayerHistory };
    if (f) {
      save.db.update(teamFinanceSeason).set({ ...finance, revenueTotal: f.revenueTotal + t.distributionReceived, expenseTotal: f.expenseTotal + expenses,
        operatingProfit: f.operatingProfit + t.distributionReceived - expenses })
        .where(and(eq(teamFinanceSeason.teamId, t.teamId), eq(teamFinanceSeason.season, season))).run();
    } else {
      save.db.insert(teamFinanceSeason).values({ teamId: t.teamId, season, ...finance, revenueTotal: t.distributionReceived, expenseTotal: expenses,
        operatingProfit: t.distributionReceived - expenses, cashSentInTrades: 0, cashReceivedInTrades: 0 }).run();
    }
    const snap = save.db.select().from(teamSeasonSnapshot).where(and(eq(teamSeasonSnapshot.teamId, t.teamId), eq(teamSeasonSnapshot.season, season))).get();
    const closing = { endOfSeasonSalary: t.salary, taxBill: t.taxBill, isRepeater: t.isRepeater, floorShortfall: t.floorShortfall, taxDistributionReceived: t.distributionReceived };
    if (snap) save.db.update(teamSeasonSnapshot).set(closing).where(eq(teamSeasonSnapshot.id, snap.id)).run();
    // No row means no hard cap and no room use this season; apron2Above stays the operational default (frozen picks are out of scope).
    else save.db.insert(teamSeasonSnapshot).values({ id: `${season}-close-${t.teamId}`, teamId: t.teamId, season, hardCapLevel: 'NONE', usedRoomThisSeason: false, apron2Above: false, ...closing }).run();
  }
  const d = a.distribution!;
  const taxpayers = Object.values(a.teams).filter((t) => t.taxBill > 0).length;
  const below = Object.values(a.teams).filter((t) => t.belowFloor).length;
  events.push({ id: `${season}:SEASON_TAX`, season, date, kind: 'SEASON_TAX', summary: `${seasonLabel(season)} season-end books: ${taxpayers} taxpayer(s) owe ${money(d.totalProceeds)}; ${money(d.distributed)} goes to ${d.recipients.length} team(s) (${money(d.perTeam)} each); ${below} team(s) below the floor pay their shortfall.` });
  recordEvents(save, events);

  const userTeamId = savedMetaColumns(save).userTeamId;
  const mine = userTeamId ? a.teams[userTeamId] : undefined;
  if (mine) {
    const lines = [
      `Team Salary at your last regular-season game: ${money(mine.salary)} (tax line ${money(a.financials.tax)}, Minimum Team Salary ${money(a.financials.floor)}).`,
      mine.taxBill > 0 ? `Luxury tax owed: ${money(mine.taxBill)} at ${mine.isRepeater ? 'repeater' : 'standard'} rates.` : 'You finished at or under the tax line and owe no luxury tax.',
      mine.distributionReceived > 0 ? `Tax distribution received: ${money(mine.distributionReceived)}.`
        : mine.taxBill > 0 ? 'Taxpaying teams do not share in the distribution.' : mine.belowFloor ? 'Teams below the floor do not share in the distribution.' : 'No tax was collected this season, so nothing was distributed.',
      ...(mine.floorShortfall > 0 ? [`Floor shortfall: ${money(mine.floorShortfall)}, paid to your roster players.`] : []),
      'Repeater status counts only tax seasons played in this save. Distribution share, rounding, payment date and the shortfall split are game conventions.',
    ];
    save.db.insert(inboxMessage).values({ id: `season-tax-${season}`, date, category: 'FINANCE', from: 'League office',
      subject: mine.taxBill > 0 ? `${seasonLabel(season)} luxury tax bill: ${money(mine.taxBill)}`
        : mine.floorShortfall > 0 ? `${seasonLabel(season)} floor shortfall: ${money(mine.floorShortfall)}`
        : `${seasonLabel(season)} season-end tax statement`,
      body: lines.join('\n'), actions: [], read: false, resolved: false }).run();
  }
}

export interface SeasonTaxDto {
  season: number;
  status: SeasonTaxAssessment['status'];
  date: string;
  reason: string | null;
  financials: SeasonTaxAssessment['financials'];
  payrollThresholds?: { cap: number; tax: number; apron1: number; apron2: number } | null;
  conventions: readonly string[];
  /** Seasons whose repeater history came from a saved assessment versus none in this save. */
  historyBasis: SeasonTaxAssessment['historyBasis'];
  distribution: Omit<TaxDistribution, 'shares'> | null;
  userTeam: (SeasonTaxTeamView & { shortfallPayments: { playerId: string; name: string; amount: number }[] }) | null;
  teams: SeasonTaxTeamView[];
}

/** A team's assessment line plus its saved end-of-season apron status (null only if no history row exists). */
export type SeasonTaxTeamView = Omit<SeasonTaxTeam, 'floorShortfallPayments'> & { apronStatus: ApronStatus | null; teamName?: string };

/** Read-only projection of the saved assessment for the offseason view; never computes or writes. */
export function seasonTaxView(save: SaveHandle, season: number, userTeamId: string | null): SeasonTaxDto | null {
  const a = seasonTaxAssessment(save, season);
  if (!a) return null;
  const statuses = new Map(save.db.select({ teamId: teamApronHistory.teamId, status: teamApronHistory.status }).from(teamApronHistory)
    .where(eq(teamApronHistory.season, season)).all().map((r) => [r.teamId, r.status]));
  const teamNames = new Map(save.db.select({ id: team.id, city: team.city, name: team.name }).from(team).all()
    .map(t => [t.id, `${t.city} ${t.name}`]));
  const financials = seasonFinancials(save, season);
  const payrollThresholds = financials.ok && financials.lf.tax === a.financials.tax && financials.lf.floor === a.financials.floor
    ? { cap: financials.lf.cap, tax: financials.lf.tax, apron1: financials.lf.apron1, apron2: financials.lf.apron2 } : null;
  const strip = ({ floorShortfallPayments: _p, ...t }: SeasonTaxTeam): SeasonTaxTeamView =>
    ({ ...t, teamName: teamNames.get(t.teamId) ?? t.teamId, apronStatus: statuses.get(t.teamId) ?? null });
  const mine = userTeamId ? a.teams[userTeamId] : undefined;
  let userTeam: SeasonTaxDto['userTeam'] = null;
  if (mine) {
    const ids = Object.keys(mine.floorShortfallPayments);
    const names = new Map(ids.length ? save.db.select({ id: person.id, first: person.firstName, last: person.lastName }).from(person).where(inArray(person.id, ids)).all()
      .map((p) => [p.id, `${p.first} ${p.last}`.trim()]) : []);
    userTeam = { ...strip(mine), shortfallPayments: ids.sort().map((id) => ({ playerId: id, name: names.get(id) ?? id, amount: mine.floorShortfallPayments[id]! })) };
  }
  const { shares: _s, ...distribution } = a.distribution ?? { shares: {} };
  return {
    season: a.season, status: a.status, date: a.date, reason: a.reason ?? null, financials: a.financials, payrollThresholds,
    conventions: a.conventions, historyBasis: a.historyBasis,
    distribution: a.distribution ? distribution as Omit<TaxDistribution, 'shares'> : null,
    userTeam, teams: Object.values(a.teams).map(strip).sort((x, y) => x.teamId.localeCompare(y.teamId)),
  };
}
