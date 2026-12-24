import { diffDays, type Dollars, type IsoDate } from '@nba/core';
import { phaseAt, type LeagueCalendar } from './calendar.js';
import { exceptionRules, type SigningExceptionType } from './exceptions.js';
import type { LeagueFinancials } from './financials.js';
export interface ExceptionProrationInput {
  calendar: LeagueCalendar; date: IsoDate; used: Dollars; unusedOnJan10?: Dollars; matchingOfferSheet?: boolean;
}
/** CBA Article VII §6(n)(4), printed p.248, https://nbpa.com/cba.
 * Reductions accrue from January 10, but do not apply to use through the trade
 * deadline or to offer-sheet matching. Later use requires the actual January 10
 * unused balance, not an estimate from today's balance. Return null if unknown.
 * Floor the spendable amount so an integer-dollar offer never exceeds the limit.
 */
export function proratedExceptionRemaining(type: SigningExceptionType, lf: LeagueFinancials, input: ExceptionProrationInput): Dollars | null {
  const { calendar, date, used, unusedOnJan10 } = input;
  phaseAt(calendar, date);
  const amount = exceptionRules(type, lf).amount;
  if (calendar.season !== lf.season || !Number.isSafeInteger(used) || used < 0 || used > amount) throw new RangeError('Invalid exception usage or cap year');
  const remaining = amount - used;
  if (type === 'MINIMUM' || date <= calendar.keyDates.tradeDeadline || input.matchingOfferSheet || remaining === 0) return remaining;
  if (unusedOnJan10 === undefined) return null;
  if (!Number.isSafeInteger(unusedOnJan10) || unusedOnJan10 < 0 || unusedOnJan10 > amount || remaining > unusedOnJan10) throw new RangeError('Invalid January 10 unused exception balance');
  const jan10 = `${calendar.season + 1}-01-10`;
  const total = diffDays(calendar.keyDates.regularSeasonStart, calendar.keyDates.regularSeasonEnd) + 1;
  const through = date < calendar.keyDates.regularSeasonEnd ? date : calendar.keyDates.regularSeasonEnd;
  const elapsed = Math.max(0, diffDays(jan10, through) + 1);
  return Math.max(0, Math.floor((remaining * total - unusedOnJan10 * elapsed) / total));
}
