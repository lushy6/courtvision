import type { Dollars, IsoDate, Rng } from '@nba/core';
import { phaseAt, phaseInfo, type LeagueCalendar } from './calendar.js';
import { capHit } from './contracts.js';
import type { LeagueFinancials } from './financials.js';
import { hardCapLine } from './hardCap.js';
import { nonLotteryOrder, type StandingsEntry } from './lottery.js';
import { minSalary } from './minimums.js';
import { teamSalary, type DeadMoneyEntry, type TeamBooks } from './teamSalary.js';
import type { TradedPlayerException } from './trade.js';
import type { Contract, HardCapLevel, Violation } from './types.js';

/**
 * Waivers, stretch provision, set-off and claims (docs/research/02 §5.9).
 * Functions return what changes; the caller removes the contract and books the rows.
 */

export const STRETCH_LIMIT_PCT = 0.15;
const TPE_CUSHION = 250_000;
const TWO_WAY_SLOTS = 3;

export interface OwedSeason {
  season: number;
  amount: Dollars;
}

/**
 * Guaranteed salary still owed if the contract is waived on `date`.
 * Current season: a contract still on the roster after the Jan 7 waive date becomes fully guaranteed
 * (it clears waivers on Jan 10). Future seasons owe their guaranteed amount.
 * Simplification: salary already paid for days on the roster is not deducted.
 */
export function guaranteedRemaining(contract: Contract, date: IsoDate, cal: LeagueCalendar): OwedSeason[] {
  const k = cal.keyDates;
  const out: OwedSeason[] = [];
  for (const y of contract.years) {
    if (y.season < cal.season) continue;
    let amount = y.guarantee.amount;
    if (y.season === cal.season && date > k.waiveForGuarantee && date >= k.regularSeasonStart) amount = y.baseSalary;
    if (amount > 0) out.push({ season: y.season, amount });
  }
  return out;
}

export interface WaiveOptions {
  stretch: boolean;
  /** The waiving team's existing dead money (to enforce the stretch limit). */
  existingDeadMoney: readonly DeadMoneyEntry[];
}

export interface WaiveResult {
  legal: boolean;
  violations: Violation[];
  deadMoney: DeadMoneyEntry[];
  totalOwed: Dollars;
}

export function waivePlayer(
  contract: Contract,
  date: IsoDate,
  cal: LeagueCalendar,
  lf: LeagueFinancials,
  opts: WaiveOptions,
): WaiveResult {
  const owed = guaranteedRemaining(contract, date, cal);
  const totalOwed = owed.reduce((a, o) => a + o.amount, 0);
  const tag = (season: number, amount: Dollars, stretched: boolean): DeadMoneyEntry => {
    const e: DeadMoneyEntry = { season, amount, playerId: contract.playerId };
    if (stretched) e.stretched = true;
    return e;
  };

  if (!opts.stretch) {
    return { legal: true, violations: [], deadMoney: owed.map((o) => tag(o.season, o.amount, false)), totalOwed };
  }

  // Waived by Aug 31: the current season is stretched too. Later: it counts normally.
  const includeCurrent = date <= cal.keyDates.stretchCutoff;
  const fixed = includeCurrent ? [] : owed.filter((o) => o.season === cal.season);
  const toStretch = includeCurrent ? owed : owed.filter((o) => o.season > cal.season);
  const deadMoney = fixed.map((o) => tag(o.season, o.amount, false));
  if (toStretch.length === 0) return { legal: true, violations: [], deadMoney, totalOwed };

  const n = 2 * toStretch.length + 1;
  const total = toStretch.reduce((a, o) => a + o.amount, 0);
  const per = Math.floor(total / n);
  const firstSeason = includeCurrent ? cal.season : cal.season + 1;
  for (let i = 0; i < n; i++) deadMoney.push(tag(firstSeason + i, i === 0 ? total - per * (n - 1) : per, true));

  const violations: Violation[] = [];
  const limit = Math.round(STRETCH_LIMIT_PCT * lf.cap);
  for (const row of deadMoney.filter((d) => d.stretched)) {
    const existing = opts.existingDeadMoney
      .filter((d) => d.stretched && d.season === row.season)
      .reduce((a, d) => a + d.amount, 0);
    if (existing + row.amount > limit) {
      violations.push({
        code: 'STRETCH_LIMIT',
        detail: `Stretched dead money in ${row.season} would be ${existing + row.amount}, above 15% of the cap (${limit})`,
      });
      break;
    }
  }
  return { legal: violations.length === 0, violations, deadMoney, totalOwed };
}

/**
 * Set-off: when a waived player signs elsewhere, the waiving team's obligation for a season the
 * new contract covers drops by half the difference between the new salary and his YOS minimum.
 */
export function setOffAmount(newSalary: Dollars, yos: number, lf: LeagueFinancials, owed: Dollars): Dollars {
  return Math.min(owed, Math.max(0, Math.floor((newSalary - minSalary(yos, lf)) / 2)));
}

/** Claim priority, worst record first. Before the switch date the previous season's standings apply. */
export function waiverPriority(
  current: readonly StandingsEntry[],
  previous: readonly StandingsEntry[],
  date: IsoDate,
  cal: LeagueCalendar,
  rng: Rng,
): string[] {
  return nonLotteryOrder(date < cal.keyDates.waiverStandingsSwitch ? previous : current, rng);
}

export interface ClaimTeamState {
  teamId: string;
  books: TeamBooks;
  hardCap: HardCapLevel;
  tpes: readonly TradedPlayerException[];
}

export interface ClaimContext {
  date: IsoDate;
  season: number;
  lf: LeagueFinancials;
  calendar: LeagueCalendar;
}

export type ClaimMechanism = 'CAP_ROOM' | 'MINIMUM' | 'TPE' | 'TWO_WAY_SLOT';

export interface ClaimValidationResult {
  legal: boolean;
  violations: Violation[];
  mechanism?: ClaimMechanism;
  tpeId?: string;
  postSalary: Dollars;
}

/** A claiming team must absorb the whole contract: cap room, a TPE, or the minimum exception. */
export function validateWaiverClaim(
  contract: Contract,
  team: ClaimTeamState,
  ctx: ClaimContext,
): ClaimValidationResult {
  const { lf, season } = ctx;
  const info = phaseInfo(phaseAt(ctx.calendar, ctx.date));
  const V: Violation[] = [];
  const isTwoWay = contract.type === 'TWO_WAY';
  const hit = capHit(contract, season);
  const pre = teamSalary(team.books, season, lf, { offseason: info.capHoldsApply });
  const post = isTwoWay ? pre : pre + hit;

  let mechanism: ClaimMechanism | undefined;
  let tpeId: string | undefined;
  if (isTwoWay) {
    mechanism = 'TWO_WAY_SLOT';
  } else if (post <= lf.cap) {
    mechanism = 'CAP_ROOM';
  } else if (contract.mechanism === 'MINIMUM' || contract.type === 'MINIMUM') {
    mechanism = 'MINIMUM';
  } else if (post <= lf.apron2) {
    const usable = team.tpes
      .filter((t) => t.expiresOn >= ctx.date && t.amount + TPE_CUSHION >= hit)
      // Above the 1st apron only TPEs created this Salary Cap Year may be used.
      .filter((t) => post <= lf.apron1 || t.createdSeason === season)
      .sort((a, b) => a.amount - b.amount);
    if (usable[0]) {
      mechanism = 'TPE';
      tpeId = usable[0].id;
    }
  }
  if (!mechanism) {
    V.push({ code: 'NO_ABSORPTION_MECHANISM', detail: `No cap room, usable TPE or minimum exception absorbs ${hit}` });
  }

  if (post > hardCapLine(team.hardCap, lf)) {
    V.push({ code: 'HARD_CAP_EXCEEDED', detail: `Team salary ${post} would exceed its ${team.hardCap} hard cap` });
  }

  const counted = team.books.contracts.filter((c) => capHit(c, season) > 0);
  if (isTwoWay) {
    if (counted.filter((c) => c.type === 'TWO_WAY').length + 1 > TWO_WAY_SLOTS) {
      V.push({ code: 'TWO_WAY_SLOTS_FULL', detail: `All ${TWO_WAY_SLOTS} two-way slots are taken` });
    }
  } else if (counted.filter((c) => c.type !== 'TWO_WAY').length + 1 > info.rosterMax) {
    V.push({ code: 'ROSTER_OVER_MAX', detail: `Roster is full (max ${info.rosterMax})` });
  }

  const result: ClaimValidationResult = { legal: V.length === 0, violations: V, postSalary: post };
  if (mechanism) result.mechanism = mechanism;
  if (tpeId) result.tpeId = tpeId;
  return result;
}
