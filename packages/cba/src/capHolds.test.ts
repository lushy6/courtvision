import { describe, expect, it } from 'vitest';
import { LEAGUE_FINANCIALS_2026 as LF } from './financials.js';
import { capHoldAmount, incompleteRosterCharge } from './capHolds.js';

const avgSalary = 12_000_000;
const ctx = { lf: LF, avgSalary };

describe('capHoldAmount (docs/research/02 §1.4)', () => {
  it('Full Bird below average salary: 190%', () => {
    expect(capHoldAmount({ kind: 'FULL_BIRD', priorSalary: 5_000_000, yos: 6 }, ctx)).toBe(9_500_000);
  });

  it('Full Bird at or above average salary: 150%', () => {
    expect(capHoldAmount({ kind: 'FULL_BIRD', priorSalary: 20_000_000, yos: 9 }, ctx)).toBe(30_000_000);
  });

  it('rookie-scale FA: 300% below average, 250% at or above', () => {
    expect(capHoldAmount({ kind: 'ROOKIE_SCALE_FA', priorSalary: 3_000_000, yos: 4 }, ctx)).toBe(9_000_000);
    expect(capHoldAmount({ kind: 'ROOKIE_SCALE_FA', priorSalary: 12_000_000, yos: 4 }, ctx)).toBe(30_000_000);
  });

  it('Early Bird 130%, Non-Bird 120%', () => {
    expect(capHoldAmount({ kind: 'EARLY_BIRD', priorSalary: 10_000_000, yos: 4 }, ctx)).toBe(13_000_000);
    expect(capHoldAmount({ kind: 'NON_BIRD', priorSalary: 10_000_000, yos: 4 }, ctx)).toBe(12_000_000);
  });

  it('is capped at the max salary for the player tier', () => {
    expect(capHoldAmount({ kind: 'FULL_BIRD', priorSalary: 40_000_000, yos: 6 }, ctx)).toBe(41_240_250);
  });

  it('is floored at the player minimum', () => {
    expect(capHoldAmount({ kind: 'NON_BIRD', priorSalary: 1_000_000, yos: 10 }, ctx)).toBe(3_876_529);
  });

  it('prior minimum contract (2+ YOS): hold equals the YOS minimum', () => {
    expect(capHoldAmount({ kind: 'FULL_BIRD', priorSalary: 2_449_421, yos: 5, priorWasMinimum: true }, ctx)).toBe(
      2_845_883,
    );
  });

  it('RFA with a qualifying offer: the greater of the hold and the QO', () => {
    expect(
      capHoldAmount({ kind: 'ROOKIE_SCALE_FA', priorSalary: 3_000_000, yos: 4, qualifyingOffer: 10_000_000 }, ctx),
    ).toBe(10_000_000);
  });

  it('unsigned 1st-round pick: 100% of the scale amount; 2nd-rounders carry none', () => {
    expect(capHoldAmount({ kind: 'FIRST_ROUND_PICK', scaleAmount: 5_000_000 }, ctx)).toBe(5_000_000);
  });
});

describe('incompleteRosterCharge', () => {
  it('charges the 0-YOS minimum for every slot below 12 (offseason)', () => {
    expect(incompleteRosterCharge(9, LF)).toBe(3 * 1_357_763);
    expect(incompleteRosterCharge(12, LF)).toBe(0);
    expect(incompleteRosterCharge(14, LF)).toBe(0);
  });
});
