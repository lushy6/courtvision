import { capHit } from './contracts.js';
import type { Contract } from './types.js';

export interface TradeBonusInputs {
  /** Actual base compensation still to be earned at trade time (not annual salary). */
  remainingBase: number;
  waivedAmount: number;
  earned: boolean;
  /** Explicit applicable term: omit unexercised options, ETO/extension-excluded years per source contract. */
  eligibleSeasons: readonly number[];
  /** Article II 7(f) limit, including applicable YOS/higher-max/prior-salary rule. */
  currentMaxSalary: number;
}
export interface PoisonPillInputs {
  signedOn: string;
  originalLastSeason: number;
  /** Sourced fixed amounts or amounts determined under Article VII 8(g)(i)-(ii). */
  extensionSalaries: readonly { season: number; salary: number }[];
}
export interface TradeSalaryPlayer {
  contract: Contract;
  tradeBonus?: TradeBonusInputs;
  poisonPill?: PoisonPillInputs;
  initialSignAndTrade?: boolean;
}
export interface TradeSalaryFigures {
  outgoing: number;
  incoming: number;
  salaryOutgoing: number;
  salaryIncoming: number;
  bonusPayable: number;
  bonusAllocationBySeason: Record<number, number>;
}
const amount = (v: number) => Number.isFinite(v) && v >= 0;
const civilDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

/** Article VII 3(b),8(g); II 7(f); XXIV 2(a). Does not mutate the contract or round allocations. */
export function tradeSalaryFigures(player: TradeSalaryPlayer, season: number, date: string): TradeSalaryFigures | { unavailable: string } {
  if (!civilDate(date)) return { unavailable: 'Invalid trade civil date' };
  const { contract: c } = player;
  const current = c.years.find(y => y.season === season);
  if (!current) return { unavailable: 'Missing current contract year' };
  const salary = capHit(c, season);
  const allocations: Record<number, number> = {};
  let payable = 0;
  const pct = c.tradeKickerPct ?? 0;
  if (!amount(pct) || pct > .15) return { unavailable: 'Invalid trade bonus percentage' };
  if (pct > 0 && !player.initialSignAndTrade) {
    const b = player.tradeBonus;
    if (!b) return { unavailable: 'Trade bonus needs explicit remaining pay, waiver, applicable term and maximum inputs' };
    if (!b.earned) {
      const eligible = b.eligibleSeasons.map(s => c.years.find(y => y.season === s));
      if (!amount(b.remainingBase) || !amount(b.waivedAmount) || !amount(b.currentMaxSalary) ||
        !b.eligibleSeasons.includes(season) || new Set(b.eligibleSeasons).size !== eligible.length ||
        eligible.some(y => !y || y.season < season || y.baseSalary <= 0 || !amount(y.guarantee.amount) || y.guarantee.amount > y.baseSalary) ||
        b.remainingBase > eligible.reduce((s, y) => s + y!.baseSalary, 0) || b.waivedAmount > b.remainingBase * pct) return { unavailable: 'Invalid trade bonus term, amounts or waiver' };
      const weights = eligible.map(y => y!.guarantee.amount / y!.baseSalary);
      const total = weights.reduce((a, b) => a + b, 0);
      const currentWeight = total > 0 ? weights[b.eligibleSeasons.indexOf(season)]! / total : 1;
      payable = b.remainingBase * pct - b.waivedAmount;
      if (currentWeight > 0) payable = Math.min(payable, Math.max(0, b.currentMaxSalary - salary - current.unlikelyBonus) / currentWeight);
      eligible.forEach((y, i) => { allocations[y!.season] = payable * (total > 0 ? weights[i]! / total : y!.season === season ? 1 : 0); });
    }
  }
  const increment = allocations[season] ?? 0;
  const postAssignment = salary + increment;
  let incoming = postAssignment;
  const pp = player.poisonPill;
  if (c.type === 'ROOKIE_EXTENSION' && !pp) return { unavailable: 'Rookie extension requires explicit original/extended term inputs' };
  if (pp) {
    if (!civilDate(pp.signedOn) || !Number.isSafeInteger(pp.originalLastSeason) || pp.extensionSalaries.length < 1 || pp.extensionSalaries.length > 5 ||
      pp.extensionSalaries.some((y, i) => y.season !== pp.originalLastSeason + i + 1 || !amount(y.salary)) ||
      pp.signedOn >= `${pp.originalLastSeason + 1}-07-01`) return { unavailable: 'Invalid poison-pill original/extension terms' };
    if (date >= pp.signedOn && date < `${pp.originalLastSeason + 1}-07-01`) {
      if (season !== pp.originalLastSeason) return { unavailable: 'Poison-pill season mismatch' };
      incoming = (postAssignment + pp.extensionSalaries.reduce((s, y) => s + y.salary + (allocations[y.season] ?? 0), 0)) / (pp.extensionSalaries.length + 1);
    }
  }
  return { outgoing: salary, incoming, salaryOutgoing: c.type === 'TWO_WAY' ? 0 : salary,
    salaryIncoming: c.type === 'TWO_WAY' ? 0 : postAssignment, bonusPayable: payable, bonusAllocationBySeason: allocations };
}
