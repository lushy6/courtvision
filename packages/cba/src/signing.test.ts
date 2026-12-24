import { describe, expect, it } from 'vitest';
import { buildLeagueCalendar } from './calendar.js';
import { makeContract } from './contracts.js';
import { LEAGUE_FINANCIALS_2026 as LF } from './financials.js';
import { minSalary, datedMinimumSalary } from './minimums.js';
import {
  validateSigning,
  type SigningContext,
  type SigningPlayer,
  type SigningTeamState,
  validateOfferSheetMatch,
  offerSheetMatchDeadlineEastern,
} from './signing.js';
import type { CapHoldEntry } from './teamSalary.js';
import type { Contract, HardCapLevel, SigningMechanism } from './types.js';

const CAL = buildLeagueCalendar(2026);
const IN_SEASON = '2026-11-15';
const OFFSEASON = '2026-08-01';

function filler(payroll: number, n: number, teamId = 'TM'): Contract[] {
  const each = Math.floor(payroll / n);
  return Array.from({ length: n }, (_, i) =>
    makeContract({
      id: `f${i}`,
      playerId: `fp${i}`,
      teamId,
      mechanism: 'CAP_ROOM',
      startSeason: 2026,
      salaries: [i === 0 ? payroll - each * (n - 1) : each],
    }),
  );
}

function team(
  payroll: number,
  opts: {
    n?: number;
    twoWays?: number;
    hardCap?: HardCapLevel;
    usedCapRoom?: boolean;
    exceptionUsed?: SigningTeamState['exceptionUsed'];
    holds?: CapHoldEntry[];
  } = {},
): SigningTeamState {
  const twoWays = Array.from({ length: opts.twoWays ?? 0 }, (_, i) =>
    makeContract({
      id: `tw${i}`,
      playerId: `twp${i}`,
      teamId: 'TM',
      mechanism: 'TWO_WAY_SLOT',
      startSeason: 2026,
      salaries: [LF.twoWaySalary],
    }),
  );
  return {
    teamId: 'TM',
    books: { contracts: [...filler(payroll, opts.n ?? 13), ...twoWays], capHolds: opts.holds ?? [], deadMoney: [] },
    hardCap: opts.hardCap ?? 'NONE',
    usedCapRoom: opts.usedCapRoom ?? false,
    baeUsedLastSeason: false,
    exceptionUsed: opts.exceptionUsed ?? {},
  };
}

function offer(mechanism: SigningMechanism, salaries: number[], startSeason = 2026): Contract {
  return makeContract({ id: 'new', playerId: 'P', teamId: 'TM', mechanism, startSeason, salaries });
}

const player = (over: Partial<SigningPlayer> = {}): SigningPlayer => ({
  playerId: 'P',
  yos: 5,
  birdRights: 'NONE',
  ...over,
});

const ctx = (date = IN_SEASON): SigningContext => ({ date, season: 2026, lf: LF, calendar: CAL, avgSalary: 12_000_000 });

const codes = (r: { violations: { code: string }[] }) => r.violations.map((v) => v.code);

it('validates dated minimum pay without changing legacy full-season callers or bypassing hard caps', () => {
  const date = '2027-01-15';
  const q = datedMinimumSalary(5, LF, CAL, date);
  const k = offer('MINIMUM', [q.salary]);
  const dated = { ...ctx(date), minimumSalaryBasis: 'REMAINING_SEASON' as const };
  expect(validateSigning(k, player(), team(LF.cap), dated).legal).toBe(true);
  expect(codes(validateSigning(k, player(), team(LF.cap), ctx(date)))).toContain('BELOW_MINIMUM');
  expect(codes(validateSigning(offer('MINIMUM', [q.salary - 1]), player(), team(LF.cap), dated))).toContain('BELOW_MINIMUM');
  expect(codes(validateSigning(offer('MINIMUM', [q.salary + 1]), player(), team(LF.cap), dated))).toContain('EXCEEDS_EXCEPTION');
  expect(codes(validateSigning(k, player(), team(LF.apron1, { hardCap: 'APRON1' }), dated))).toContain('HARD_CAP_EXCEEDED');
  expect(codes(validateSigning(offer('MINIMUM', [0]), player(), team(LF.cap), { ...dated, date: '2027-06-01' }))).toContain('SIGNING_WINDOW_CLOSED');
});

it('fails closed on unknown waiver salary only when above the first apron', () => {
  const k = offer('MINIMUM', [minSalary(5, LF)]);
  const sp = player({ waivedThisSeasonSalary: null });
  expect(codes(validateSigning(k, sp, team(LF.apron1), ctx()))).toContain('WAIVED_SALARY_EVIDENCE_MISSING');
  expect(codes(validateSigning(k, sp, team(LF.cap), ctx()))).not.toContain('WAIVED_SALARY_EVIDENCE_MISSING');
});

it.each([-1, 0, 1])('uses post-signing first-apron boundary (%i dollars)', delta => {
  const k = offer('MINIMUM', [minSalary(5, LF)]);
  const sp = player({ waivedThisSeasonSalary: LF.ntMLE + 1 });
  const added = validateSigning(k, sp, team(LF.apron1), ctx()).postSalary - LF.apron1;
  const v = validateSigning(k, sp, team(LF.apron1 - added + delta), ctx());
  expect(v.postSalary).toBe(LF.apron1 + delta);
  expect(codes(v).includes('APRON1_BUYOUT_RESTRICTION')).toBe(delta > 0);
});

describe('binding cap-room offer-sheet reservation', () => {
  it.each(['MINIMUM', 'NT_MLE', 'FULL_BIRD'] as const)('keeps reserved room fundable even through %s', mechanism => {
    const st = team(LF.cap - 4_000_000, { n: 12, holds: [{ playerId: 'sheet', amount: 3_000_000, renounced: false }] });
    const k = offer(mechanism, [mechanism === 'MINIMUM' ? minSalary(5, LF) : 5_000_000]);
    const sp = player({ birdRights: 'FULL_BIRD', priorSalary: 5_000_000 });
    expect(validateSigning(k, sp, st, ctx(OFFSEASON)).legal).toBe(true);
    const r = validateSigning(k, sp, { ...st, capRoomOfferSheetPending: true }, ctx(OFFSEASON));
    expect(r.legal).toBe(false);
    expect(r.preSalary).toBeLessThan(LF.cap);
    expect(codes(r)).toContain('NO_CAP_ROOM');
    expect(r.postSalary).toBeGreaterThan(LF.cap);
  });
});

describe('calendar gate', () => {
  it('moratorium blocks cap-room signings but not minimum deals', () => {
    expect(codes(validateSigning(offer('CAP_ROOM', [10_000_000]), player(), team(120_000_000), ctx('2026-07-02')))).toContain(
      'SIGNING_WINDOW_CLOSED',
    );
    const min = minSalary(5, LF);
    expect(validateSigning(offer('MINIMUM', [min]), player(), team(120_000_000), ctx('2026-07-02')).legal).toBe(true);
  });

  it('ten-day contracts only from Jan 5', () => {
    const c = { ...offer('MINIMUM', [minSalary(5, LF)]), type: 'TEN_DAY' as const };
    expect(codes(validateSigning(c, player(), team(150_000_000), ctx('2027-01-04')))).toContain('SIGNING_WINDOW_CLOSED');
    expect(validateSigning(c, player(), team(150_000_000), ctx('2027-01-05')).legal).toBe(true);
  });
});

describe('cap room', () => {
  it('fits under the cap', () => {
    const r = validateSigning(offer('CAP_ROOM', [20_000_000, 21_000_000]), player(), team(140_000_000), ctx());
    expect(r.legal).toBe(true);
    expect(r.postSalary).toBe(160_000_000);
    expect(r.usesCapRoom).toBe(true);
  });

  it('rejects a signing that would exceed the cap', () => {
    expect(codes(validateSigning(offer('CAP_ROOM', [30_000_000]), player(), team(140_000_000), ctx()))).toEqual([
      'NO_CAP_ROOM',
    ]);
  });
});

describe('exceptions', () => {
  it('NT-MLE in full hard-caps at the 1st apron', () => {
    const r = validateSigning(offer('NT_MLE', [LF.ntMLE, LF.ntMLE]), player(), team(190_000_000), ctx());
    expect(r.legal).toBe(true);
    expect(r.hardCapAfter).toBe('APRON1');
    expect(r.exceptionUsed).toEqual({ type: 'NT_MLE', amount: LF.ntMLE });
  });

  it('NT-MLE is limited by room under the 1st apron', () => {
    expect(codes(validateSigning(offer('NT_MLE', [LF.ntMLE]), player(), team(200_000_000), ctx()))).toContain(
      'EXCEEDS_EXCEPTION',
    );
    expect(validateSigning(offer('NT_MLE', [9_000_000]), player(), team(200_000_000), ctx()).legal).toBe(true);
  });

  it('a partly used NT-MLE only has its remainder', () => {
    const t = team(180_000_000, { exceptionUsed: { NT_MLE: 10_000_000 } });
    expect(codes(validateSigning(offer('NT_MLE', [6_000_000]), player(), t, ctx()))).toContain('EXCEEDS_EXCEPTION');
    expect(validateSigning(offer('NT_MLE', [5_000_000]), player(), t, ctx()).legal).toBe(true);
  });

  it('over the 1st apron only the TP-MLE remains, and it hard-caps at the 2nd apron', () => {
    expect(codes(validateSigning(offer('NT_MLE', [5_000_000]), player(), team(210_000_000), ctx()))).toContain(
      'EXCEPTION_UNAVAILABLE',
    );
    const r = validateSigning(offer('TP_MLE', [LF.tpMLE, LF.tpMLE]), player(), team(210_000_000), ctx());
    expect(r.legal).toBe(true);
    expect(r.hardCapAfter).toBe('APRON2');
    expect(codes(validateSigning(offer('TP_MLE', [LF.tpMLE]), player(), team(220_000_000), ctx()))).toContain(
      'EXCEEDS_EXCEPTION',
    );
  });

  it('a room team gets only the Room MLE', () => {
    const t = team(160_000_000, { usedCapRoom: true });
    expect(codes(validateSigning(offer('NT_MLE', [5_000_000]), player(), t, ctx()))).toContain('EXCEPTION_UNAVAILABLE');
    expect(validateSigning(offer('ROOM_MLE', [LF.roomMLE]), player(), t, ctx()).legal).toBe(true);
  });

  it('the minimum exception pays exactly the minimum', () => {
    expect(codes(validateSigning(offer('MINIMUM', [minSalary(5, LF) + 1]), player(), team(250_000_000), ctx()))).toContain(
      'EXCEEDS_EXCEPTION',
    );
    expect(validateSigning(offer('MINIMUM', [minSalary(5, LF)]), player(), team(250_000_000), ctx()).legal).toBe(true);
  });
});

describe('hard caps', () => {
  const min10 = minSalary(10, LF);
  const vet = player({ yos: 10 });

  it('a team hard-capped at the 1st apron cannot cross it, even with a minimum', () => {
    expect(validateSigning(offer('MINIMUM', [min10, min10]), vet, team(205_000_000, { hardCap: 'APRON1' }), ctx()).legal).toBe(
      true,
    );
    expect(
      codes(validateSigning(offer('MINIMUM', [min10, min10]), vet, team(207_000_000, { hardCap: 'APRON1' }), ctx())),
    ).toEqual(['HARD_CAP_EXCEEDED']);
  });

  it('without a hard cap the minimum is always available', () => {
    expect(validateSigning(offer('MINIMUM', [min10, min10]), vet, team(230_000_000), ctx()).legal).toBe(true);
  });
});

describe('Bird rights', () => {
  it('Full Bird allows the max even far over the cap', () => {
    const max = LF.maxSalary.yos0to6;
    const r = validateSigning(
      offer('FULL_BIRD', [max, Math.round(max * 1.08)]),
      player({ birdRights: 'FULL_BIRD', priorSalary: 30_000_000 }),
      team(220_000_000),
      ctx(),
    );
    expect(r.legal).toBe(true);
  });

  it('requires the rights', () => {
    expect(codes(validateSigning(offer('FULL_BIRD', [20_000_000]), player({ priorSalary: 10_000_000 }), team(200_000_000), ctx()))).toContain(
      'NO_BIRD_RIGHTS',
    );
  });

  it('Early Bird is capped at max(175% prior, 105% average)', () => {
    const p = player({ birdRights: 'EARLY_BIRD', priorSalary: 10_000_000 });
    expect(validateSigning(offer('EARLY_BIRD', [17_500_000, 17_500_000]), p, team(200_000_000), ctx()).legal).toBe(true);
    expect(codes(validateSigning(offer('EARLY_BIRD', [18_000_000, 18_000_000]), p, team(200_000_000), ctx()))).toContain(
      'ABOVE_BIRD_LIMIT',
    );
  });

  it('a higher Bird level covers the lower mechanisms', () => {
    const p = player({ birdRights: 'FULL_BIRD', priorSalary: 10_000_000 });
    expect(validateSigning(offer('NON_BIRD', [12_000_000]), p, team(200_000_000), ctx()).legal).toBe(true);
  });

  it("signing replaces the player's own cap hold in the offseason", () => {
    const t = team(150_000_000, { holds: [{ playerId: 'P', amount: 30_000_000, renounced: false }] });
    const r = validateSigning(
      offer('FULL_BIRD', [25_000_000, 26_000_000]),
      player({ birdRights: 'FULL_BIRD', priorSalary: 20_000_000 }),
      t,
      ctx(OFFSEASON),
    );
    expect(r.preSalary).toBe(180_000_000);
    expect(r.postSalary).toBe(175_000_000);
    expect(r.legal).toBe(true);
  });
});

describe('other restrictions', () => {
  it('uses 21 TOTAL offseason slots, counts two-ways in that total, and opens them before July 1', () => {
    const min = minSalary(5, LF);
    expect(validateSigning(offer('MINIMUM', [min]), player(), team(150_000_000, { n: 15 }), ctx('2027-06-30')).legal).toBe(true);
    expect(codes(validateSigning(offer('MINIMUM', [min]), player(), team(150_000_000, { n: 18, twoWays: 3 }), ctx(OFFSEASON)))).toContain('ROSTER_OVER_MAX');
    expect(codes(validateSigning(offer('TWO_WAY_SLOT', [LF.twoWaySalary]), player({ yos: 1 }), team(150_000_000, { n: 19, twoWays: 2 }), ctx(OFFSEASON)))).toContain('ROSTER_OVER_MAX');
    expect(validateSigning(offer('MINIMUM', [min]), player(), team(150_000_000, { n: 17, twoWays: 3 }), ctx(OFFSEASON)).legal).toBe(true);
  });
  it('1st-apron buyout restriction for players waived in-season above the NT-MLE', () => {
    const bought = player({ yos: 10, waivedThisSeasonSalary: 20_000_000 });
    const min = minSalary(10, LF);
    expect(codes(validateSigning(offer('MINIMUM', [min, min]), bought, team(207_000_000), ctx('2027-01-20')))).toContain(
      'APRON1_BUYOUT_RESTRICTION',
    );
    expect(validateSigning(offer('MINIMUM', [min, min]), bought, team(180_000_000), ctx('2027-01-20')).legal).toBe(true);
  });

  it('roster limits: 15 in season, 21 in the offseason, 3 two-way slots', () => {
    const min = minSalary(5, LF);
    expect(codes(validateSigning(offer('MINIMUM', [min]), player(), team(150_000_000, { n: 15 }), ctx()))).toContain(
      'ROSTER_OVER_MAX',
    );
    expect(validateSigning(offer('MINIMUM', [min]), player(), team(150_000_000, { n: 15 }), ctx(OFFSEASON)).legal).toBe(true);
    const tw = offer('TWO_WAY_SLOT', [LF.twoWaySalary]);
    expect(codes(validateSigning(tw, player({ yos: 1 }), team(150_000_000, { twoWays: 3 }), ctx()))).toContain(
      'TWO_WAY_SLOTS_FULL',
    );
    expect(validateSigning(tw, player({ yos: 1 }), team(150_000_000, { twoWays: 2 }), ctx()).legal).toBe(true);
  });

  it('two-way salary does not count toward team salary', () => {
    const r = validateSigning(offer('TWO_WAY_SLOT', [LF.twoWaySalary]), player({ yos: 1 }), team(150_000_000), ctx());
    expect(r.postSalary).toBe(r.preSalary);
  });

  it('structural violations propagate', () => {
    const s = LF.ntMLE;
    expect(codes(validateSigning(offer('NT_MLE', [s, s, s, s, s]), player(), team(180_000_000), ctx()))).toContain('TOO_LONG');
  });

  it('salary below the YOS minimum', () => {
    expect(codes(validateSigning(offer('CAP_ROOM', [1_000_000]), player(), team(100_000_000), ctx()))).toContain(
      'BELOW_MINIMUM',
    );
  });

  it('contract must start in the current season', () => {
    expect(codes(validateSigning(offer('CAP_ROOM', [10_000_000], 2027), player(), team(100_000_000), ctx()))).toContain(
      'WRONG_START_SEASON',
    );
  });

  it('mechanisms not modelled yet are reported, never silently allowed', () => {
    expect(codes(validateSigning(offer('DPE', [5_000_000]), player(), team(180_000_000), ctx()))).toContain(
      'UNSUPPORTED_MECHANISM',
    );
  });

  it('prorates MLE/BAE only after the deadline and fails closed without January 10 balances', () => {
    const t = team(180_000_000);
    const c = offer('NT_MLE', [LF.ntMLE]);
    expect(validateSigning(c, player(), t, ctx('2027-01-10')).legal).toBe(true);
    expect(codes(validateSigning(c, player(), t, ctx('2027-02-10')))).toContain('EXCEPTION_UNAVAILABLE');
    expect(codes(validateSigning(c, player(), { ...t, exceptionUnusedOnJan10: { NT_MLE: LF.ntMLE } }, ctx('2027-02-10')))).toContain('EXCEEDS_EXCEPTION');
    expect(validateSigning(offer('NT_MLE', [5_000_000]), player(), { ...t, exceptionUnusedOnJan10: { NT_MLE: LF.ntMLE } }, ctx('2027-02-10')).legal).toBe(true);
    expect(codes(validateSigning(offer('BAE', [LF.bae]), player(), { ...t, exceptionUnusedOnJan10: { BAE: LF.bae } }, ctx('2027-02-10')))).toContain('EXCEEDS_EXCEPTION');
  });
  it('validates the original offer and matching team independently, using their own room and Bird rights', () => {
    const c = { ...offer('CAP_ROOM', [15_000_000, 15_000_000]), type: 'OFFER_SHEET' as const };
    const input = { offer: c, player: player({ birdRights: 'FULL_BIRD', priorSalary: 10_000_000 }), offeringTeam: team(100_000_000), matchingTeam: { ...team(180_000_000), teamId: 'OLD' }, matchingMechanism: 'FULL_BIRD' as const,
      receivedAtEastern: '2026-08-01T11:59:00', exerciseAtEastern: '2026-08-02T23:59:00', rofrAvailable: true, roomReservedThroughout: true, maximumQOTendered: false };
    const r = validateOfferSheetMatch(input, ctx('2026-08-02'));
    expect(r.legal).toBe(true);
    expect(r.offeringTeam.postSalary).toBe(130_000_000 - 15_000_000);
    expect(r.matchingTeam.postSalary).toBe(195_000_000);
    expect(validateOfferSheetMatch({ ...input, offeringTeam: team(LF.cap) }, ctx('2026-08-02')).legal).toBe(false);
    expect(validateOfferSheetMatch({ ...input, player: player() }, ctx('2026-08-02')).legal).toBe(false);
    expect(validateOfferSheetMatch({ ...input, exerciseAtEastern: '2026-08-03T00:00:00' }, ctx('2026-08-02')).legal).toBe(false);
    expect(validateOfferSheetMatch({ ...input, roomReservedThroughout: false }, ctx('2026-08-02')).legal).toBe(false);
    expect(validateOfferSheetMatch({ ...input, maximumQOTendered: true }, ctx('2026-08-02')).legal).toBe(false);
    // An NT-MLE-funded sheet (user-approved 2026-11-07) within the exception is legal and hard-caps the offering team.
    const ntmle = validateOfferSheetMatch({ ...input, offer: { ...c, mechanism: 'NT_MLE' } }, ctx('2026-08-02'));
    expect(ntmle.legal).toBe(true);
    expect(ntmle.offeringTeam.hardCapAfter).toBe('APRON1');
    expect(validateOfferSheetMatch({ ...input, offer: { ...c, mechanism: 'BAE' } }, ctx('2026-08-02')).legal).toBe(false);
    expect(validateOfferSheetMatch({ ...input, matchingTeam: { ...input.matchingTeam, hardCap: 'APRON1', books: team(LF.apron1).books } }, ctx('2026-08-02')).legal).toBe(false);
    expect(validateOfferSheetMatch({ ...input, offer: { ...c, years: c.years.map(y => ({ ...y, unlikelyBonus: 1 })) } }, ctx('2026-08-02')).legal).toBe(false);
    for (const exerciseAtEastern of ['2026-08-02T12:99:99', '2026-08-02T24:00:00', '2026-08-02T23:60:00']) {
      expect(validateOfferSheetMatch({ ...input, exerciseAtEastern }, ctx('2026-08-02')).legal).toBe(false);
    }
  });
});

describe('low-service offer-sheet accounting and deadlines', () => {
  it('allows ordinary two-YOS Early Bird matching under Article XI 5(d) without backloading', () => {
    const input = { offer: { ...offer('CAP_ROOM', [14e6,14e6]), type: 'OFFER_SHEET' as const }, player: player({ yos: 2, birdRights: 'EARLY_BIRD', priorSalary: 3e6 }), offeringTeam: team(100e6), matchingTeam: { ...team(180e6), teamId: 'OLD' }, matchingMechanism: 'EARLY_BIRD' as const, receivedAtEastern: '2026-08-01T11:59:00', exerciseAtEastern: '2026-08-02T12:00:00', rofrAvailable: true, roomReservedThroughout: true, maximumQOTendered: false };
    expect(validateOfferSheetMatch(input, { ...ctx('2026-08-02'), avgSalary: 12e6 }).legal).toBe(true);
  });
  it('uses the received time noon boundary and moratorium July 7 rule', () => {
    expect(offerSheetMatchDeadlineEastern('2026-08-01T11:59:59', 2026)).toBe('2026-08-02T23:59:59');
    expect(offerSheetMatchDeadlineEastern('2026-08-01T12:00:00', 2026)).toBe('2026-08-03T23:59:59');
    expect(offerSheetMatchDeadlineEastern('2026-07-04T12:00:00', 2026)).toBe('2026-07-07T23:59:59');
    for (const receipt of ['2026-08-01T12:99:00','2026-08-01T24:00:00','2026-09-31T11:00:00','2026-08-01T11:00:60']) {
      expect(offerSheetMatchDeadlineEastern(receipt,2026)).toBeNull();
    }
  });
  it('averages Arenas salary for offering team, uses actual years for matching, permits eligible room election', () => {
    const salaries = [LF.ntMLE, Math.round(LF.ntMLE * 1.05), 35_000_000, 35_000_000];
    const c = { ...offer('CAP_ROOM', salaries), type: 'OFFER_SHEET' as const };
    const input = { offer: c, player: player({ yos: 2, birdRights: 'EARLY_BIRD', priorSalary: 3_000_000 }), offeringTeam: team(100_000_000), matchingTeam: { ...team(180_000_000), teamId: 'OLD' }, matchingMechanism: 'EARLY_BIRD' as const,
      receivedAtEastern: '2026-08-01T13:00:00', exerciseAtEastern: '2026-08-02T12:00:00', rofrAvailable: true, roomReservedThroughout: true, maximumQOTendered: false, arenasThirdYearMax: 35_000_000 };
    const avg = salaries.reduce((a,b) => a+b, 0) / 4;
    const r = validateOfferSheetMatch(input, ctx('2026-08-02'));
    expect(r.legal).toBe(true);
    expect(r.offeringSalaryBySeason).toEqual([avg,avg,avg,avg]);
    expect(r.matchingSalaryBySeason).toEqual(salaries);
    expect(r.offeringTeam.postSalary).toBe(100_000_000 + avg);
    expect(r.matchingTeam.postSalary).toBe(180_000_000 + LF.ntMLE);
    expect(validateOfferSheetMatch({ ...input, arenasThirdYearMax: undefined }, ctx('2026-08-02')).legal).toBe(false);
    expect(validateOfferSheetMatch({ ...input, electMatchingAverage: true }, ctx('2026-08-02')).legal).toBe(false);
    const elected = validateOfferSheetMatch({ ...input, matchingTeam: { ...team(100_000_000), teamId: 'OLD' }, electMatchingAverage: true }, ctx('2026-08-02'));
    expect(elected.legal).toBe(true);
    expect(elected.matchingSalaryBySeason).toEqual([avg,avg,avg,avg]);
    for (const offered of [
      { ...c, years: c.years.map((y, i) => ({ ...y, baseSalary: y.baseSalary + (i === 0 ? 1 : 0) })) },
      { ...c, years: c.years.map((y, i) => ({ ...y, baseSalary: y.baseSalary + (i === 3 ? 2_000_000 : 0) })) },
      { ...c, years: c.years.map(y => ({ ...y, guarantee: { type: 'NONE' as const, amount: 0 } })) },
    ]) expect(validateOfferSheetMatch({ ...input, offer: offered }, ctx('2026-08-02')).legal).toBe(false);
  });
});

it('accepts an actual QO under the restricted Non-Bird exception even above the ordinary 120% limit', () => {
  const c = { ...offer('NON_BIRD', [13_500_000]), type: 'QUALIFYING_OFFER_ACCEPTED' as const };
  const qualifyingOffer = { playerId: 'P', teamId: 'TM', season: 2026, tenderedOn: '2026-06-29', withdrawn: false, accepted: false, terms: { baseSalary: 13_500_000, likelyBonus: 0, unlikelyBonus: 0 }, knownDisability: false, teamConsentsToDisability: false };
  const t = { ...team(180_000_000), qualifyingOffer };
  expect(validateSigning(c, player({ priorSalary: 10_000_000 }), t, ctx(OFFSEASON)).legal).toBe(true);
  expect(validateSigning(c, player(), team(180_000_000), ctx(OFFSEASON)).legal).toBe(false);
  expect(validateSigning(c, player(), { ...t, hardCap: 'APRON1', books: team(LF.apron1).books }, ctx(OFFSEASON)).legal).toBe(false);
});

describe('explicit second-round and disabled-player authority', () => {
  const rookie = player({ yos: 0 });
  const schedule = [minSalary(0, LF), 1_500_000, 1_600_000];
  const second = () => ({ ...offer('SECOND_ROUND_EXCEPTION', schedule), years: offer('SECOND_ROUND_EXCEPTION', schedule).years.map((y, i) => ({ ...y, option: i === 2 ? 'TEAM' as const : 'NONE' as const })) });
  const rights = { playerId: 'P', teamId: 'TM', season: 2026, minimums: schedule, firstYearCeiling: minSalary(1, LF), secondYearCeiling: 1_500_000 };
  it('requires rights and the signing-year multi-year minimum scale; enforces exact later minima and final team option', () => {
    const t = { ...team(180_000_000), secondRound: rights };
    expect(validateSigning(second(), rookie, t, ctx()).legal).toBe(true);
    expect(validateSigning(second(), rookie, team(180_000_000), ctx()).legal).toBe(false);
    expect(validateSigning({ ...second(), years: second().years.map(y => ({ ...y, option: 'NONE' as const })) }, rookie, t, ctx()).legal).toBe(false);
    expect(validateSigning({ ...second(), years: second().years.map((y, i) => ({ ...y, baseSalary: y.baseSalary + (i === 1 ? 1 : 0) })) }, rookie, t, ctx()).legal).toBe(false);
    expect(validateSigning(second(), rookie, { ...t, secondRound: { ...rights, teamId: 'OTHER' } }, ctx()).legal).toBe(false);
  });
  it('excludes a newly signed second-round salary through July 30 and includes it July 31', () => {
    const t = { ...team(180_000_000), secondRound: rights };
    expect(validateSigning(second(), rookie, t, ctx('2026-07-30')).postSalary).toBe(180_000_000);
    expect(validateSigning(second(), rookie, t, ctx('2026-07-31')).postSalary).toBe(180_000_000 + schedule[0]!);
  });
  it('rejects a two-year total term even with a final team option', () => {
    const twoYearSchedule = [minSalary(0, LF), minSalary(1, LF)];
    const twoYearContract = makeContract({ id: 'sr2', playerId: 'P', teamId: 'TM', mechanism: 'SECOND_ROUND_EXCEPTION', startSeason: 2026, salaries: twoYearSchedule, options: ['NONE', 'TEAM'] });
    const twoYearRights = { playerId: 'P', teamId: 'TM', season: 2026, minimums: twoYearSchedule, firstYearCeiling: minSalary(0, LF), secondYearCeiling: minSalary(1, LF) };
    const t = { ...team(180_000_000), secondRound: twoYearRights };
    expect(validateSigning(twoYearContract, rookie, t, ctx()).legal).toBe(false);
  });
  it('allows the four-year scale with a capped second year and exact final minima', () => {
    const salaries = [minSalary(2, LF), Math.round(minSalary(2, LF) * 1.05), 2_400_000, 2_500_000];
    const c = makeContract({ id: 'sr4', playerId: 'P', teamId: 'TM', mechanism: 'SECOND_ROUND_EXCEPTION', startSeason: 2026, salaries, options: ['NONE', 'NONE', 'NONE', 'TEAM'] });
    const t = { ...team(180_000_000), secondRound: { ...rights, minimums: [minSalary(0, LF), 1_500_000, 2_400_000, 2_500_000], firstYearCeiling: minSalary(2, LF), secondYearCeiling: salaries[1]! } };
    expect(validateSigning(c, rookie, t, ctx()).legal).toBe(true);
    expect(validateSigning({ ...c, years: c.years.map((y, i) => ({ ...y, unlikelyBonus: i === 1 ? 1 : 0 })) }, rookie, t, ctx()).legal).toBe(false);
    const bonusContract = { ...c, years: c.years.map((y, i) => ({ ...y, unlikelyBonus: i === 0 ? 100_000 : i === 1 ? 110_000 : 0 })) };
    const bonusTeam = { ...t, secondRound: { ...t.secondRound, firstYearCeiling: minSalary(2, LF), secondYearCeiling: salaries[1]! + 500_000 } };
    // Keep base plus bonuses below each ceiling so only individual bonus growth fails.
    const lowerBase = { ...bonusContract, years: bonusContract.years.map((y, i) => ({ ...y, baseSalary: i <= 1 ? salaries[0]! - 200_000 : y.baseSalary })) };
    expect(validateSigning(lowerBase, rookie, bonusTeam, ctx()).legal).toBe(false);
    const validBonus = { ...lowerBase, years: lowerBase.years.map((y, i) => ({ ...y, unlikelyBonus: i === 1 ? 105_000 : y.unlikelyBonus })) };
    expect(validateSigning(validBonus, rookie, bonusTeam, ctx()).legal).toBe(true);
    expect(validateSigning({ ...lowerBase, years: lowerBase.years.map(y => ({ ...y, likelyBonus: y.unlikelyBonus, unlikelyBonus: 0 })) }, rookie, bonusTeam, ctx()).legal).toBe(false);
  });
  const grant = { id: 'grant', teamId: 'TM', season: 2026, grantedOn: '2026-11-01', disabledSalary: 10_000_000, used: false, extinguished: false };
  it('uses one granted DPE through March 10, capped at half salary or NT-MLE including all bonuses', () => {
    const t = { ...team(180_000_000), dpe: grant };
    expect(validateSigning(offer('DPE', [5_000_000]), player(), t, ctx('2027-03-10')).legal).toBe(true);
    expect(validateSigning(offer('DPE', [5_000_001]), player(), t, ctx()).legal).toBe(false);
    expect(validateSigning(offer('DPE', [5_000_000, 5_000_000]), player(), t, ctx()).legal).toBe(false);
    expect(validateSigning(offer('DPE', [5_000_000]), player(), t, ctx('2027-03-11')).legal).toBe(false);
    for (const dpe of [{ ...grant, used: true }, { ...grant, extinguished: true }, { ...grant, teamId: 'OTHER' }]) {
      expect(validateSigning(offer('DPE', [5_000_000]), player(), { ...t, dpe }, ctx()).legal).toBe(false);
    }
    const c = offer('DPE', [5_000_000]);
    expect(validateSigning({ ...c, years: c.years.map(y => ({ ...y, unlikelyBonus: 1 })) }, player(), t, ctx()).legal).toBe(false);
    expect(validateSigning(c, player(), { ...t, dpe: { ...grant, grantedOn: '2026-11-99' } }, ctx('2027-01-15')).legal).toBe(false);
    expect(validateSigning(c, player(), t, ctx('2026-10-31')).legal).toBe(false);
  });
});

describe('NT-MLE offer sheets and the Arenas provision (user rulings 2026-11-07)', () => {
  const base = (salaries: number[], mechanism: SigningMechanism = 'NT_MLE') => ({ ...offer(mechanism, salaries), type: 'OFFER_SHEET' as const });
  const sheet = (over: Partial<Parameters<typeof validateOfferSheetMatch>[0]> = {}) => validateOfferSheetMatch({
    offer: base([10_000_000, 10_500_000]), player: player({ birdRights: 'FULL_BIRD', priorSalary: 8_000_000 }), offeringTeam: team(180_000_000),
    matchingTeam: { ...team(150_000_000), teamId: 'OLD' }, matchingMechanism: 'FULL_BIRD', receivedAtEastern: '2026-08-01T11:59:00',
    exerciseAtEastern: '2026-08-02T12:00:00', rofrAvailable: true, roomReservedThroughout: true, maximumQOTendered: false, ...over }, ctx('2026-08-02'));

  it('lets an over-cap team fund a sheet with its NT-MLE, which triggers the First Apron hard cap and reports the exception use', () => {
    const r = sheet();
    expect(r.violations).toEqual([]);
    expect(r.offeringTeam.hardCapAfter).toBe('APRON1');
    expect(r.offeringTeam.exceptionUsed).toEqual({ type: 'NT_MLE', amount: 10_000_000 });
    expect(r.offeringTeam.postSalary).toBe(190_000_000);
  });

  it.each([
    ['year one above the NT-MLE', { offer: base([LF.ntMLE + 1, LF.ntMLE + 1]) }, /NT_MLE has/],
    ['the exception already used', { offeringTeam: team(180_000_000, { exceptionUsed: { NT_MLE: LF.ntMLE } }) }, /NT_MLE has 0 usable/],
    ['salary above the First Apron with the sheet', { offeringTeam: team(LF.apron1 - 5_000_000) }, /APRON1 hard cap/],
    ['five seasons', { offer: base([5e6, 5.25e6, 5.5e6, 5.75e6, 6e6]) }, /at most 4 years|term invalid/],
    ['a raise above 5%', { offer: base([10_000_000, 10_600_000]) }, /limit is 5%/],
    ['another exception', { offer: base([5_000_000, 5_000_000], 'BAE') }, /identity or term invalid/],
  ] as const)('rejects an NT-MLE sheet with %s', (_label, over, detail) => {
    const r = sheet(over as Partial<Parameters<typeof validateOfferSheetMatch>[0]>);
    expect(r.legal).toBe(false);
    expect(r.violations.map(v => v.detail).join(' | ')).toMatch(detail);
  });

  it('lets a one-YOS Non-Bird prior team match a low-service sheet above its Bird limit without room, subject to its hard cap', () => {
    const input = { offer: base([LF.ntMLE, Math.round(LF.ntMLE * 1.05)], 'CAP_ROOM'), player: player({ yos: 1, birdRights: 'NON_BIRD', priorSalary: 2_000_000 }),
      offeringTeam: team(100_000_000), matchingMechanism: 'NON_BIRD' as const, matchingTeam: { ...team(180_000_000), teamId: 'OLD' } };
    const ok = sheet(input);
    expect(ok.violations).toEqual([]);
    expect(ok.matchingTeam.postSalary).toBe(180_000_000 + LF.ntMLE);
    const capped = sheet({ ...input, matchingTeam: { ...team(LF.apron1 - 1_000_000, { hardCap: 'APRON1' }), teamId: 'OLD' } });
    expect(capped.violations.map(v => v.detail).join(' ')).toMatch(/Matching team: .*APRON1 hard cap/);
    // Not a low-service player: the ordinary Non-Bird limit still applies.
    expect(sheet({ ...input, player: player({ yos: 4, birdRights: 'NON_BIRD', priorSalary: 2_000_000 }) }).violations.map(v => v.code)).toContain('ABOVE_BIRD_LIMIT');
  });

  describe('Arenas schedules', () => {
    const third = 35_000_000;
    const salaries = [LF.ntMLE, Math.round(LF.ntMLE * 1.05), third, third];
    const average = salaries.reduce((a, b) => a + b, 0) / salaries.length;
    const arenas = (over: Partial<Parameters<typeof validateOfferSheetMatch>[0]> = {}) => sheet({ offer: base(salaries, 'CAP_ROOM'),
      player: player({ yos: 1, birdRights: 'NON_BIRD', priorSalary: 2_000_000 }), offeringTeam: team(100_000_000),
      matchingMechanism: 'NON_BIRD', matchingTeam: { ...team(180_000_000), teamId: 'OLD' }, arenasThirdYearMax: third, ...over });

    it('is legal for a one-YOS player and matchable by the Non-Bird prior team without room', () => {
      const r = arenas();
      expect(r.violations).toEqual([]);
      expect(r.offeringSalaryBySeason).toEqual(salaries.map(() => average));
      expect(r.matchingSalaryBySeason).toEqual(salaries);
    });
    it.each([
      ['year three above the third-year maximum', { offer: base([salaries[0]!, salaries[1]!, third + 1, third + 1], 'CAP_ROOM') }, /Arenas schedule/],
      ['offering room below the average salary', { offeringTeam: team(LF.cap - Math.floor(average) + 1_000_000) }, /Offering team: .*NO_CAP_ROOM|above the cap/],
      ['a wrong year-two raise', { offer: base([salaries[0]!, Math.round(LF.ntMLE * 1.04), third, third], 'CAP_ROOM') }, /Arenas schedule/],
      ['NT-MLE funding', { offer: base(salaries, 'NT_MLE') }, /needs offering-team cap room for its average/],
    ] as const)('is illegal with %s', (_label, over, detail) => {
      const r = arenas(over as Partial<Parameters<typeof validateOfferSheetMatch>[0]>);
      expect(r.legal).toBe(false);
      expect(r.violations.map(v => `${v.code} ${v.detail}`).join(' | ')).toMatch(detail);
    });
  });
});
