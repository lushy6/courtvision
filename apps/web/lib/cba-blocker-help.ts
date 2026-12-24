import { dollars } from './format';

/** Use the figures from the failed check. No estimate when the validator lacks usable evidence. */
export function cbaBlockerHelp({ code, detail }: { code: string; detail: string }): string | null {
  const difference = (pattern: RegExp, message: (amount: string) => string, reverse = false) => {
    const match = pattern.exec(detail);
    if (!match) return null;
    const amount = (Number(match[1]) - Number(match[2])) * (reverse ? -1 : 1);
    return Number.isSafeInteger(amount) && amount > 0 ? message(dollars(amount)) : null;
  };
  const reduceIncoming = (n: string) => `Reduce incoming matching salary by at least ${n} under this trade’s current limit.`;
  switch (code) {
    case 'SALARY_MATCH_FAIL':
      return difference(/^Incoming (\d+) exceeds the allowed (\d+) for outgoing \d+$/, reduceIncoming);
    case 'APRON1_OVER_100_PCT':
      return difference(/^Above the 1st apron after the trade: may take back at most (\d+) \(taking (\d+)\)$/,
        reduceIncoming, true);
    case 'NO_CAP_ROOM':
      return difference(/^Team salary would be (\d+), above the cap of (\d+)$/,
        n => `Lower the offer or clear at least ${n} in cap room for these terms.`);
    case 'HARD_CAP_EXCEEDED':
      return difference(/^Team salary (\d+) would exceed its APRON[12] hard cap \((\d+)\)$/,
        n => `Reduce projected team salary by at least ${n} to meet this hard cap.`);
    case 'BELOW_MINIMUM':
      return difference(/^Year-1 salary (\d+) is below the \d+-YOS minimum (\d+)$/,
        n => `Raise the first-year salary by at least ${n} to reach the minimum.`, true);
    case 'ABOVE_BIRD_LIMIT':
    case 'EXCEEDS_EXCEPTION':
      return difference(/(?:allows at most |has |pays )(\d+)(?: in year 1| usable now)? \(offered (\d+)\)$/,
        n => `Lower the first-year salary by at least ${n} to fit this signing mechanism.`, true);
    case 'ROSTER_OVER_MAX':
      return /standard/.test(detail) ? 'Free enough standard roster spots to fit the deal.' : 'Free enough roster spots to fit the deal.';
    case 'TWO_WAY_SLOTS_FULL':
    case 'TWO_WAY_OVER_MAX':
      return 'Free a two-way slot or remove a two-way player from the incoming package.';
    default:
      return null;
  }
}
