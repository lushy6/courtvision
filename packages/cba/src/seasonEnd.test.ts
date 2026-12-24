import { describe, expect, it } from 'vitest';
import { LEAGUE_FINANCIALS_2026 as LF } from './financials.js';
import { endOfRegularSeason, frozenPickDraftYear, isPickFrozen, type FrozenPick, type SeasonEndInput } from './seasonEnd.js';
import { luxuryTax } from './tax.js';

const base = (over: Partial<SeasonEndInput> = {}): SeasonEndInput => ({
  teamId: 'TM',
  season: 2026,
  salary: 180_000_000,
  lf: LF,
  taxHistory: {},
  apron2History: {},
  frozenPicks: [],
  ...over,
});

describe('endOfRegularSeason', () => {
  it('a team below the tax pays nothing', () => {
    const r = endOfRegularSeason(base());
    expect(r.snapshot).toMatchObject({ taxBill: 0, paidTax: false, aboveApron2: false, floorShortfall: 0 });
    expect(r.frozenPicks).toEqual([]);
  });

  it('repeater rates apply after 3 of the previous 4 tax seasons', () => {
    const salary = LF.tax + 10_000_000;
    const r = endOfRegularSeason(base({ salary, taxHistory: { 2022: true, 2023: true, 2025: true } }));
    expect(r.snapshot.isRepeater).toBe(true);
    expect(r.snapshot.taxBill).toBe(luxuryTax(salary, LF, true));
  });

  it('a team under the floor owes the shortfall', () => {
    expect(endOfRegularSeason(base({ salary: LF.floor - 2_000_000 })).snapshot.floorShortfall).toBe(2_000_000);
  });

  it('finishing above the 2nd apron freezes the 1st-round pick 7 drafts out', () => {
    const r = endOfRegularSeason(base({ season: 2025, salary: LF.apron2 + 1 }));
    expect(r.frozenPicks).toEqual([{ teamId: 'TM', draftYear: 2033, triggerSeason: 2025, status: 'FROZEN' }]);
    expect(isPickFrozen(r.frozenPicks, 'TM', 2033)).toBe(true);
  });

  it('exactly at the 2nd apron is not above it', () => {
    expect(endOfRegularSeason(base({ salary: LF.apron2 })).snapshot.aboveApron2).toBe(false);
  });

  const frozen: FrozenPick = { teamId: 'TM', draftYear: 2033, triggerSeason: 2025, status: 'FROZEN' };

  it('unfreezes after finishing below in 3 of the next 4 seasons', () => {
    const r = endOfRegularSeason(
      base({ season: 2028, salary: 190_000_000, apron2History: { 2025: true, 2026: false, 2027: false }, frozenPicks: [frozen] }),
    );
    expect(r.frozenPicks[0]!.status).toBe('UNFROZEN');
    expect(isPickFrozen(r.frozenPicks, 'TM', 2033)).toBe(false);
  });

  it('unfreezes at the end of the 4-year window when 2-of-4 was not reached', () => {
    // Trigger 2025, window 2026..2029. Only 2026 above; 2027 and 2028 have no saved answer, so the
    // "3 below" count never reaches 3. The window still ends at 2029 without 2-of-4: unfreeze.
    const r = endOfRegularSeason(
      base({ season: 2029, salary: 190_000_000, apron2History: { 2025: true, 2026: true }, frozenPicks: [frozen] }),
    );
    expect(r.frozenPicks[0]!.status).toBe('UNFROZEN');
    expect(isPickFrozen(r.frozenPicks, 'TM', 2033)).toBe(false);
  });

  it('maps a START-year season to the Y + 8 draft (PROVISIONAL: 2024-25 freezes 2032)', () => {
    expect(frozenPickDraftYear(2024)).toBe(2032);
    expect(frozenPickDraftYear(2026)).toBe(2034);
  });

  it('moves the pick to #30 after finishing above in 2 of the next 4', () => {
    const r = endOfRegularSeason(
      base({ season: 2027, salary: LF.apron2 + 5_000_000, apron2History: { 2025: true, 2026: true }, frozenPicks: [frozen] }),
    );
    expect(r.frozenPicks.find((f) => f.draftYear === 2033)!.status).toBe('MOVED_TO_END');
    // 2027 above the apron also freezes 2035.
    expect(r.frozenPicks.find((f) => f.draftYear === 2035)).toMatchObject({ status: 'FROZEN', triggerSeason: 2027 });
  });

  it('stays frozen while undecided', () => {
    const r = endOfRegularSeason(base({ season: 2026, salary: 190_000_000, apron2History: { 2025: true }, frozenPicks: [frozen] }));
    expect(r.frozenPicks[0]!.status).toBe('FROZEN');
  });
});
