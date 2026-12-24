import type { Dollars } from '@nba/core';

/**
 * End-of-regular-season money movements (docs/research/02 §1.3 "Floor", §1.7).
 *
 * Sourced [V]: luxury-tax proceeds are payable to the league; up to 50% is distributed
 * equally to non-taxpaying teams, and a team below the Minimum Team Salary is excluded.
 * Sourced: a team below the floor at season end pays the shortfall to its roster players.
 *
 * GAME approximations (not sourced, labelled wherever they surface):
 * - the distributed share is the full 50% "up to" maximum;
 * - each recipient gets the same whole-dollar share; the indivisible remainder stays
 *   with the league (it is reported, never lost);
 * - the shortfall is split pro rata by regular-season days on the end-of-season roster,
 *   using largest remainders with a player-id tie-break so the parts sum exactly.
 */

/** GAME approximation: the research pins "up to 50%", the game distributes the maximum. */
export const TAX_DISTRIBUTION_SHARE = 0.5;

export interface TaxDistributionTeam {
  teamId: string;
  taxBill: Dollars;
  /** Team Salary is below the Minimum Team Salary at season end. */
  belowFloor: boolean;
}

export interface TaxDistribution {
  totalProceeds: Dollars;
  /** floor(totalProceeds × share): the amount declared for distribution. */
  declaredPool: Dollars;
  recipients: string[];
  perTeam: Dollars;
  /** perTeam × recipients.length. */
  distributed: Dollars;
  /** declaredPool − distributed: rounding left with the league (or the whole pool when nobody qualifies). */
  roundingRetained: Dollars;
  /** totalProceeds − distributed: everything the league keeps. */
  leagueRetained: Dollars;
  shares: Record<string, Dollars>;
}

export function distributeTaxProceeds(teams: readonly TaxDistributionTeam[], share = TAX_DISTRIBUTION_SHARE): TaxDistribution {
  if (!(share >= 0 && share <= 0.5)) throw new RangeError(`Tax distribution share must be within the sourced 0–50%; got ${share}.`);
  for (const t of teams) {
    if (!Number.isSafeInteger(t.taxBill) || t.taxBill < 0) throw new RangeError(`Invalid tax bill for ${t.teamId}: ${t.taxBill}.`);
  }
  const totalProceeds = teams.reduce((n, t) => n + t.taxBill, 0);
  const declaredPool = Math.floor(totalProceeds * share);
  const recipients = teams.filter((t) => t.taxBill === 0 && !t.belowFloor).map((t) => t.teamId).sort();
  const perTeam = recipients.length ? Math.floor(declaredPool / recipients.length) : 0;
  const distributed = perTeam * recipients.length;
  return {
    totalProceeds,
    declaredPool,
    recipients,
    perTeam,
    distributed,
    roundingRetained: declaredPool - distributed,
    leagueRetained: totalProceeds - distributed,
    shares: Object.fromEntries(recipients.map((id) => [id, perTeam])),
  };
}

export interface ShortfallRecipient {
  playerId: string;
  /** Regular-season days on the end-of-season roster (≥ 0, whole days). */
  days: number;
}

/**
 * GAME approximation: pro rata by days on the roster, exact to the dollar.
 * With no eligible days (an empty or zero-day roster) nobody can be paid and the result is empty;
 * callers must treat that as unpaid evidence rather than silently dropping the shortfall.
 */
export function splitFloorShortfall(shortfall: Dollars, players: readonly ShortfallRecipient[]): Record<string, Dollars> {
  if (!Number.isSafeInteger(shortfall) || shortfall < 0) throw new RangeError(`Invalid floor shortfall: ${shortfall}.`);
  for (const p of players) if (!Number.isSafeInteger(p.days) || p.days < 0) throw new RangeError(`Invalid roster days for ${p.playerId}: ${p.days}.`);
  const eligible = [...players].filter((p) => p.days > 0).sort((a, b) => a.playerId.localeCompare(b.playerId));
  const totalDays = eligible.reduce((n, p) => n + p.days, 0);
  if (shortfall === 0 || totalDays === 0) return {};
  const parts = eligible.map((p) => {
    const exact = (shortfall * p.days) / totalDays;
    return { playerId: p.playerId, amount: Math.floor(exact), rest: exact - Math.floor(exact) };
  });
  let left = shortfall - parts.reduce((n, p) => n + p.amount, 0);
  for (const p of [...parts].sort((a, b) => b.rest - a.rest || a.playerId.localeCompare(b.playerId))) {
    if (left <= 0) break;
    p.amount++;
    left--;
  }
  return Object.fromEntries(parts.map((p) => [p.playerId, p.amount]));
}
