import { buildLeagueCalendar, datedMinimumSalary, minSalary, validateSigning, type Contract, type SigningPlayer, type SigningTeamState } from '@nba/cba';
import type { SaveHandle } from '@nba/schema';
import { checkSigning } from '../offseason/freeAgency.js';
import { nextSeasonFinancials, type NextSeasonFinancials } from '../offseason/financials.js';

/** Input minimum offers name an annual rate; the signed first year pays only the
 * remaining regular-season days. Other negotiated salaries are contract amounts.
 * CBA I §1(kk), IV §6(h), VII §3(f); https://nbpa.com/cba.
 */
export function datedSigningPlan(save: SaveHandle, original: Contract, yos: number, nsf: NextSeasonFinancials, date: string) {
  const cal = buildLeagueCalendar(nsf.lf.season);
  const minimum = datedMinimumSalary(yos, nsf.lf, cal, date);
  const blockers: { code: string; detail: string }[] = [];
  if (original.type !== 'TWO_WAY' && minimum.remainingDays === 0) blockers.push({ code: 'SIGNING_WINDOW_CLOSED', detail: 'A rest-of-season agreement needs remaining regular-season days.' });
  let contract = original;
  if (original.mechanism === 'MINIMUM' && minimum.remainingDays > 0) {
    const years = original.years.map((y, i) => {
      let pay = y.baseSalary;
      if (i === 0) pay = Math.round(pay * minimum.remainingDays / minimum.totalDays);
      else {
        const future = nextSeasonFinancials(save, y.season);
        if (!future) blockers.push({ code: 'MINIMUM_SCALE_UNAVAILABLE', detail: `No saved ${y.season} financial authority for the later minimum salary.` });
        else pay = minSalary(yos + i, future.lf);
      }
      const priced = { ...y, baseSalary: pay, guarantee: { ...y.guarantee, amount: y.guarantee.type === 'FULL' ? pay : Math.min(pay, y.guarantee.amount) } };
      if (i === 0 && original.years.length === 1 && yos >= 3 && pay === minimum.salary) return { ...priced, reimbursedCapHit: minimum.capHit };
      return priced;
    });
    contract = { ...original, years };
  }
  const annualizedSalaries = contract.years.map((y, i) => i !== 0 || original.type === 'TWO_WAY' ? y.baseSalary
    : original.mechanism === 'MINIMUM' ? original.years[0]!.baseSalary
      : minimum.remainingDays > 0 ? y.baseSalary * minimum.totalDays / minimum.remainingDays : y.baseSalary);
  return { contract, minimum, blockers, annualizedSalaries };
}

/** Standard deals use actual pay; two-way terms keep their separate allowance
 * and service-limit rules through the existing shared wrapper. */
export function checkDatedSigning(k: Contract, player: SigningPlayer, state: SigningTeamState, nsf: NextSeasonFinancials, avgSalary: number, date: string, priorTwoWaySeasons = 0) {
  if (k.type === 'TWO_WAY') return checkSigning(k, player, state, nsf, avgSalary, date, priorTwoWaySeasons);
  return validateSigning(k, player, state, { date, season: k.years[0]!.season, lf: nsf.lf, calendar: buildLeagueCalendar(k.years[0]!.season), avgSalary, minimumSalaryBasis: 'REMAINING_SEASON' });
}
