import { describe, expect, it } from 'vitest';
import { LEAGUE_FINANCIALS_2026 as LF } from './financials.js';
import { makeContract } from './contracts.js';
import { teamSalary, type TeamBooks } from './teamSalary.js';

const contract = (id: string, salary: number, type: 'STANDARD' | 'TWO_WAY' = 'STANDARD') =>
  makeContract({
    id,
    playerId: `p-${id}`,
    teamId: 'NYK',
    mechanism: type === 'TWO_WAY' ? 'TWO_WAY_SLOT' : 'CAP_ROOM',
    type,
    startSeason: 2026,
    salaries: [salary],
  });

describe('teamSalary (docs/research/02 §1.3)', () => {
  const books: TeamBooks = {
    contracts: [contract('a', 40_000_000), contract('b', 20_000_000), contract('tw', 678_882, 'TWO_WAY')],
    capHolds: [
      { playerId: 'fa1', amount: 9_000_000, renounced: false },
      { playerId: 'fa2', amount: 5_000_000, renounced: true },
    ],
    deadMoney: [{ season: 2026, amount: 3_000_000 }, { season: 2027, amount: 3_000_000 }],
  };

  it('sums standard cap hits, active holds and current-season dead money; excludes two-way deals', () => {
    expect(teamSalary(books, 2026, LF, { offseason: false })).toBe(40e6 + 20e6 + 3e6);
  });

  it('adds unrenounced cap holds only in the offseason', () => {
    expect(teamSalary(books, 2026, LF, { offseason: true }) - teamSalary(books, 2026, LF, { offseason: false })).toBe(
      9_000_000 + 9 * 1_357_763, // hold + incomplete roster charge (2 standard + 1 hold → 9 empty slots below 12)
    );
  });
});
