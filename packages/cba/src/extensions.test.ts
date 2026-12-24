import { describe, expect, it } from 'vitest';
import { makeContract } from './contracts.js';
import { deriveLeagueFinancials } from './financials.js';
import type { Evidence, RecognizedAward } from './awards.js';
import {
  validateVeteranExtension,
  validateDesignatedVeteranExtension,
  validateRookieScaleExtension,
  type ExtensionContext,
  type ExtensionPlayerEvidence,
  type ExtensionProposal,
} from './extensions.js';

const known = <T>(value: T): Extract<Evidence<T>, { status: 'KNOWN' }> => ({
  status: 'KNOWN',
  value,
  ref: 'recorded-test-fixture',
});
function fixture() {
  const current = makeContract({
    id: 'c',
    playerId: 'p',
    teamId: 't',
    mechanism: 'FULL_BIRD',
    startSeason: 2023,
    salaries: [10_000_000, 11_000_000, 12_000_001, 12_000_001],
  });
  const player: ExtensionPlayerEvidence = {
    playerId: 'p',
    teamId: 't',
    yosAtSigning: 7,
    yosAtExtensionStart: known(8),
    awardHistory: known({ completeSeasons: [2023, 2024, 2025], awards: [] }),
    contractHistory: known({
      originalExecutedOn: '2023-07-06',
      originalTermSeasons: [2023, 2024, 2025, 2026],
      latestExtension: null,
      latestRenegotiation: null,
      etoExercised: false,
      optionResolution: { kind: 'NO_OPTION' },
      firstContractTeamId: 't',
      firstContractSeason: 2019,
      movements: [],
      completionBird: 'FULL_BIRD',
      isCurrentUnterminatedContract: true,
      priorSeasonOpeners: [],
    }),
  };
  const ctx: ExtensionContext = {
    executedAt: '2026-07-06T16:01:00Z',
    executedOnET: '2026-07-06',
    signingCapYear: 2026,
    sourceRuleVersion: 'NBA_CBA_2023',
    signingFinancials: known(deriveLeagueFinancials(2026, 160_000_000, { isProjection: false })),
    applicableMinimumSalary: applicableMinimum(2_750_000),
    estimatedAveragePlayerSalary: known({ season: 2026, amount: 13_000_001 }),
    windows: known({
      offseasonStartAt: '2026-04-20T00:00:00Z',
      regularSeasonStartAt: '2026-10-20T23:00:00Z',
      rookieExtensionOpenAt: '2026-07-06T16:01:00Z',
      rookieExtensionCloseAt: '2026-10-19T22:00:00Z',
      lastCompletedRegularSeason: 2025,
    }),
  };
  const proposal: ExtensionProposal = {
    playerId: 'p',
    teamId: 't',
    currentContractId: 'c',
    firstSeason: 2027,
    firstYearTerms: { kind: 'FIXED', amount: 18_000_000 },
    years: makeContract({
      id: 'new',
      playerId: 'p',
      teamId: 't',
      mechanism: 'FULL_BIRD',
      startSeason: 2027,
      salaries: [18_000_000, 19_440_000, 20_880_000, 22_320_000],
    }).years,
  };
  return { current, player, ctx, proposal: proposal as ExtensionProposal };
}
function fixed(proposal: ExtensionProposal) {
  if (!('years' in proposal)) throw new Error('Expected a fixed proposal fixture');
  return proposal;
}
function applicableMinimum(amount: number, yos = 8) {
  return known({
    contractFirstSeason: 2023,
    payableSeason: 2027,
    contractYear: 5,
    yos,
    amount,
    scaleRef: 'trusted-contract-2023-scale-contract-year-5',
  });
}
function award(season: number, type: RecognizedAward['type'] = 'MVP'): RecognizedAward {
  return {
    id: `${type}-${season}`,
    playerId: 'p',
    season,
    type,
    awardedAt: '2026-06-01T00:00:00Z',
    recognition: 'OFFICIAL_FINAL',
    sourceRef: 'official-award-record',
    eligibility: { kind: 'OFFICIAL_FINAL_AWARD' },
  };
}
function codes(result: ReturnType<typeof validateVeteranExtension>) {
  return result.violations.map((v) => v.code);
}
describe('ordinary veteran extensions', () => {
  it('uses complete original history over a remaining-only raw startSeason for minimum authority', () => {
    const f = fixture();
    // The persistence adapter may receive imported remaining-only metadata alongside trusted history.
    const rawImportedContract = Object.assign(f.current, { startSeason: 2026 });
    rawImportedContract.years = rawImportedContract.years.filter((year) => year.season === 2026);
    f.proposal = {
      ...f.proposal,
      firstYearTerms: { kind: 'FIXED', amount: 1 },
      years: makeContract({
        id: 'n',
        playerId: 'p',
        teamId: 't',
        mechanism: 'FULL_BIRD',
        startSeason: 2027,
        salaries: [1],
      }).years,
    };
    f.ctx.startYearFinancials = known(deriveLeagueFinancials(2027, 180_000_000, { isProjection: false }));
    f.ctx.applicableMinimumSalary = applicableMinimum(2_750_000);
    expect(rawImportedContract.startSeason).toBe(2026);
    expect(validateVeteranExtension(rawImportedContract, f.proposal, f.player, f.ctx)).toMatchObject({
      legal: true,
      derived: {
        startYearResolution: {
          state: 'RESOLVED',
          applicableMinimumSalary: 2_750_000,
          firstYearSalary: 2_750_000,
        },
      },
    });
    f.ctx.applicableMinimumSalary = known({
      ...applicableMinimum(3_000_000).value,
      contractFirstSeason: 2026,
      contractYear: 2,
      scaleRef: 'incorrect-raw-import-2026-scale',
    });
    const falseImportScale = validateVeteranExtension(rawImportedContract, f.proposal, f.player, f.ctx);
    expect(falseImportScale.legal).toBe(false);
    expect(falseImportScale.violations).toContainEqual(
      expect.objectContaining({ code: 'EXTENSION_START_YEAR_EVIDENCE_REQUIRED', kind: 'UNAVAILABLE' }),
    );
    expect(falseImportScale.derived!.startYearResolution.state).toBe('PENDING_OFFICIAL_START_YEAR');
    expect(falseImportScale.derived!.startYearResolution).not.toHaveProperty('firstYearSalary');
    expect(rawImportedContract.years.map((year) => year.season)).toEqual([2026]);
  });
  it('uses independently evidenced contract-scale pay instead of the later extension-start annual table', () => {
    const f = fixture();
    f.proposal = {
      ...f.proposal,
      firstYearTerms: { kind: 'FIXED', amount: 1 },
      years: makeContract({
        id: 'n',
        playerId: 'p',
        teamId: 't',
        mechanism: 'FULL_BIRD',
        startSeason: 2027,
        salaries: [1],
      }).years,
    };
    const official = deriveLeagueFinancials(2027, 180_000_000, { isProjection: false });
    f.ctx.startYearFinancials = known(official);
    f.ctx.applicableMinimumSalary = applicableMinimum(2_750_000);
    f.current.years = f.current.years.filter((year) => year.season === 2026);
    expect(official.minSalaryByYOS[8]).not.toBe(2_750_000);
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx)).toMatchObject({
      legal: true,
      derived: {
        startYearResolution: {
          state: 'RESOLVED',
          applicableMinimumSalary: 2_750_000,
          firstYearSalary: 2_750_000,
        },
      },
    });
    f.ctx.startYearFinancials = known({ ...official, minSalaryByYOS: [] });
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx).legal).toBe(true);
  });
  it.each(['MISSING', 'UNKNOWN'] as const)(
    'cannot substitute annual financial minimum tables for %s applicable-scale evidence',
    (status) => {
      const f = fixture();
      f.ctx.startYearFinancials = known(deriveLeagueFinancials(2027, 180_000_000, { isProjection: false }));
      delete f.ctx.applicableMinimumSalary;
      if (status === 'UNKNOWN')
        f.ctx.applicableMinimumSalary = {
          status: 'UNKNOWN',
          reason: 'applicable original-contract scale is not imported',
        };
      const result = validateVeteranExtension(f.current, f.proposal, f.player, f.ctx);
      expect(result.legal).toBe(false);
      expect(result.violations).toContainEqual(
        expect.objectContaining({ code: 'EXTENSION_START_YEAR_EVIDENCE_REQUIRED', kind: 'UNAVAILABLE' }),
      );
      expect(result.derived!.startYearResolution.state).toBe('PENDING_OFFICIAL_START_YEAR');
      expect(result.derived!.startYearResolution).not.toHaveProperty('firstYearSalary');
    },
  );
  it.each([
    { contractFirstSeason: 2027 },
    { payableSeason: 2028 },
    { contractYear: 1 },
    { yos: 7 },
    { scaleRef: '' },
  ])('rejects mismatched applicable-scale identity %#', (change) => {
    const f = fixture();
    f.ctx.startYearFinancials = known(deriveLeagueFinancials(2027, 180_000_000, { isProjection: false }));
    const evidence = applicableMinimum(2_750_000);
    Object.assign(evidence.value, change);
    f.ctx.applicableMinimumSalary = evidence;
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx).legal).toBe(false);
  });
  it('requires provenance for an otherwise valid applicable minimum cell', () => {
    const f = fixture();
    f.ctx.startYearFinancials = known(deriveLeagueFinancials(2027, 180_000_000, { isProjection: false }));
    f.ctx.applicableMinimumSalary = { ...applicableMinimum(2_750_000), ref: '' };
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx).legal).toBe(false);
  });
  it('counts the final original season on June30 but rejects its expired term after July1', () => {
    const f = fixture();
    if (f.ctx.windows.status === 'KNOWN')
      Object.assign(f.ctx.windows.value, {
        offseasonStartAt: '2027-04-20T00:00:00Z',
        regularSeasonStartAt: '2027-10-20T23:00:00Z',
        rookieExtensionOpenAt: '2027-07-06T16:01:00Z',
        rookieExtensionCloseAt: '2027-10-19T22:00:00Z',
        lastCompletedRegularSeason: 2026,
      });
    f.ctx.executedAt = '2027-06-30T16:01:00Z';
    f.ctx.executedOnET = '2027-06-30';
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx)).toMatchObject({
      legal: true,
      derived: { countedExistingSeasons: [2026], totalSeasons: 5 },
    });
    f.ctx.executedAt = '2027-07-06T16:01:00Z';
    f.ctx.executedOnET = '2027-07-06';
    f.ctx.signingCapYear = 2027;
    f.ctx.signingFinancials = known(deriveLeagueFinancials(2027, 180_000_000, { isProjection: false }));
    f.ctx.estimatedAveragePlayerSalary = known({ season: 2027, amount: 14_000_000 });
    const expired = validateVeteranExtension(f.current, f.proposal, f.player, f.ctx);
    expect(expired.legal).toBe(false);
    expect(expired.violations).toContainEqual(
      expect.objectContaining({
        code: 'EXTENSION_TERM',
        detail: expect.stringMatching(/expired|no.*binding/i),
      }),
    );
  });
  function minimumFixture(amount = 1) {
    const f = fixture();
    f.proposal = {
      ...f.proposal,
      firstYearTerms: { kind: 'FIXED', amount },
      years: makeContract({
        id: 'n',
        playerId: 'p',
        teamId: 't',
        mechanism: 'FULL_BIRD',
        startSeason: 2027,
        salaries: [amount],
      }).years,
    };
    return f;
  }
  it.each([8, 10, 14])(
    'amends a fixed dollar to the evidenced applicable contract minimum for %i YOS',
    (yos) => {
      const f = minimumFixture();
      const official = deriveLeagueFinancials(2027, 180_000_000, { isProjection: false });
      f.ctx.startYearFinancials = known(official);
      f.player.yosAtExtensionStart = known(yos);
      const expectedMinimum = yos >= 10 ? 3_000_000 : 2_750_000;
      f.ctx.applicableMinimumSalary = applicableMinimum(expectedMinimum, yos);
      expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx)).toMatchObject({
        legal: true,
        derived: {
          startYearResolution: {
            state: 'RESOLVED',
            applicableMinimumSalary: expectedMinimum,
            firstYearSalary: expectedMinimum,
          },
        },
      });
      expect(fixed(f.proposal).years[0]!.baseSalary).toBe(1);
    },
  );
  it.each([-1, 0, 1])('preserves the exact minimum boundary plus %i dollars', (offset) => {
    const official = deriveLeagueFinancials(2027, 180_000_000, { isProjection: false });
    const minimum = 2_750_000;
    const f = minimumFixture(minimum + offset);
    f.ctx.startYearFinancials = known(official);
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx)).toMatchObject({
      legal: true,
      derived: {
        startYearResolution: {
          state: 'RESOLVED',
          applicableMinimumSalary: minimum,
          firstYearSalary: minimum + Math.max(0, offset),
        },
      },
    });
  });
  it.each(['UNKNOWN', 'PROJECTED'] as const)(
    'keeps the minimum pending with %s start financials',
    (source) => {
      const f = minimumFixture();
      f.ctx.applicableMinimumSalary = {
        status: 'UNKNOWN',
        reason: 'applicable scale awaits trusted importer',
      };
      f.ctx.startYearFinancials =
        source === 'UNKNOWN'
          ? { status: 'UNKNOWN', reason: 'not published' }
          : known(deriveLeagueFinancials(2027, 180_000_000, { isProjection: true }));
      const result = validateVeteranExtension(f.current, f.proposal, f.player, f.ctx);
      expect(result).toMatchObject({
        legal: true,
        derived: { startYearResolution: { state: 'PENDING_OFFICIAL_START_YEAR' } },
      });
      expect(result.derived!.startYearResolution).not.toHaveProperty('firstYearSalary');
      expect(result.derived!.startYearResolution).not.toHaveProperty('applicableMinimumSalary');
    },
  );
  it.each([undefined, null, 0, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1])(
    'rejects a malformed applicable minimum amount %#',
    (amount) => {
      const f = minimumFixture();
      f.ctx.startYearFinancials = known({
        ...deriveLeagueFinancials(2027, 160_000_000, { isProjection: false }),
      });
      f.ctx.applicableMinimumSalary = applicableMinimum(amount as number);
      const result = validateVeteranExtension(f.current, f.proposal, f.player, f.ctx);
      expect(result.legal).toBe(false);
      expect(result.violations).toContainEqual(
        expect.objectContaining({ code: 'EXTENSION_START_YEAR_EVIDENCE_REQUIRED', kind: 'UNAVAILABLE' }),
      );
      expect(result.derived!.startYearResolution.state).toBe('PENDING_OFFICIAL_START_YEAR');
      expect(result.derived!.startYearResolution).not.toHaveProperty('firstYearSalary');
    },
  );
  it('requires a coherent minimum no greater than the applicable official maximum', () => {
    const f = minimumFixture();
    f.ctx.startYearFinancials = known({
      ...deriveLeagueFinancials(2027, 160_000_000, { isProjection: false }),
    });
    f.ctx.applicableMinimumSalary = applicableMinimum(50_000_000);
    const result = validateVeteranExtension(f.current, f.proposal, f.player, f.ctx);
    expect(result.legal).toBe(false);
    expect(result.violations).toContainEqual(
      expect.objectContaining({ code: 'EXTENSION_START_YEAR_EVIDENCE_REQUIRED', kind: 'UNAVAILABLE' }),
    );
    expect(result.derived!.startYearResolution.state).toBe('PENDING_OFFICIAL_START_YEAR');
    expect(result.derived!.startYearResolution).not.toHaveProperty('firstYearSalary');
  });
  it('cannot resolve the floor from missing YOS or a different official season', () => {
    const f = minimumFixture();
    f.ctx.startYearFinancials = known(deriveLeagueFinancials(2027, 180_000_000, { isProjection: false }));
    f.player.yosAtExtensionStart = { status: 'UNKNOWN', reason: 'start service not sourced' };
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx).legal).toBe(false);
    f.player.yosAtExtensionStart = known(8);
    f.ctx.startYearFinancials = known(deriveLeagueFinancials(2028, 180_000_000, { isProjection: false }));
    const result = validateVeteranExtension(f.current, f.proposal, f.player, f.ctx);
    expect(result.legal).toBe(false);
    expect(result.derived!.startYearResolution.state).toBe('PENDING_OFFICIAL_START_YEAR');
  });
  it('does not use the floor amendment to excuse an illegal contractual annual increase or first-year ceiling', () => {
    const f = minimumFixture();
    f.ctx.startYearFinancials = known(deriveLeagueFinancials(2027, 180_000_000, { isProjection: false }));
    f.proposal = {
      ...f.proposal,
      years: makeContract({
        id: 'n',
        playerId: 'p',
        teamId: 't',
        mechanism: 'FULL_BIRD',
        startSeason: 2027,
        salaries: [1, 2],
      }).years,
    };
    expect(codes(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_ANNUAL_CHANGE',
    );
    f.proposal = {
      ...f.proposal,
      firstYearTerms: { kind: 'FIXED', amount: 18_200_002 },
      years: makeContract({
        id: 'n',
        playerId: 'p',
        teamId: 't',
        mechanism: 'FULL_BIRD',
        startSeason: 2027,
        salaries: [18_200_002],
      }).years,
    };
    expect(codes(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_FIRST_YEAR_LIMIT',
    );
  });
  it('preserves both salary-safe and term-restricted trade envelopes when statutory minimum pay resolves', () => {
    const f = minimumFixture();
    const official = deriveLeagueFinancials(2027, 180_000_000, { isProjection: false });
    f.ctx.startYearFinancials = known(official);
    if (f.player.contractHistory.status === 'KNOWN')
      f.player.contractHistory.value.movements = [
        { at: '2026-07-01T16:00:00Z', season: 2026, fromTeamId: 'old', toTeamId: 't', kind: 'TRADE' },
      ];
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx)).toMatchObject({
      legal: true,
      derived: {
        tradeBlockedUntil: null,
        startYearResolution: { firstYearSalary: 2_750_000 },
      },
    });
    f.proposal = {
      ...f.proposal,
      years: makeContract({
        id: 'n',
        playerId: 'p',
        teamId: 't',
        mechanism: 'FULL_BIRD',
        startSeason: 2027,
        salaries: [1, 1, 1, 1],
      }).years,
    };
    expect(codes(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_RECENT_TRADE',
    );
    if (f.player.contractHistory.status === 'KNOWN') f.player.contractHistory.value.movements = [];
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx)).toMatchObject({
      legal: true,
      derived: { tradeBlockedUntil: '2027-01-06' },
    });
  });
  it('requires every binding original year instead of counting a truncated current salary view', () => {
    const f = fixture();
    f.ctx.executedAt = '2025-07-06T16:01:00Z';
    f.ctx.executedOnET = '2025-07-06';
    f.ctx.signingCapYear = 2025;
    f.ctx.signingFinancials = known(deriveLeagueFinancials(2025, 150_000_000, { isProjection: false }));
    f.ctx.estimatedAveragePlayerSalary = known({ season: 2025, amount: 13_000_001 });
    if (f.ctx.windows.status === 'KNOWN') {
      Object.assign(f.ctx.windows.value, {
        offseasonStartAt: '2025-04-20T00:00:00Z',
        regularSeasonStartAt: '2025-10-20T23:00:00Z',
        rookieExtensionOpenAt: '2025-07-06T16:01:00Z',
        rookieExtensionCloseAt: '2025-10-19T22:00:00Z',
        lastCompletedRegularSeason: 2024,
      });
    }
    const bindingYears = f.current.years.filter((y) => y.season >= 2025);
    f.current.years = bindingYears.filter((y) => y.season === 2026);
    const incomplete = validateVeteranExtension(f.current, f.proposal, f.player, f.ctx);
    expect(incomplete.legal).toBe(false);
    expect(incomplete.violations).toContainEqual(
      expect.objectContaining({ code: 'EXTENSION_HISTORY_EVIDENCE_REQUIRED', kind: 'UNAVAILABLE' }),
    );
    f.current.years = bindingYears;
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx)).toMatchObject({
      legal: false,
      derived: { countedExistingSeasons: [2025, 2026], totalSeasons: 6 },
    });
    f.proposal = { ...f.proposal, years: fixed(f.proposal).years.slice(0, 3) };
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx).legal).toBe(true);
  });
  it('accepts five total years with eight-percent noncompound annual changes', () => {
    const f = fixture();
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx)).toMatchObject({
      legal: true,
      derived: {
        totalSeasons: 5,
        originalLastSeason: 2026,
        standardFirstYearLimitExact: 18_200_001.4,
        startYearResolution: { state: 'PENDING_OFFICIAL_START_YEAR' },
      },
    });
  });
  it('does not demand award evidence on the ordinary path', () => {
    const f = fixture();
    f.player.awardHistory = { status: 'UNKNOWN', reason: 'not imported' };
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx).legal).toBe(true);
  });
  it('floors the exact 140-percent ceiling without a one-dollar tolerance', () => {
    const f = fixture();
    f.proposal = {
      ...f.proposal,
      firstYearTerms: { kind: 'FIXED', amount: 18_200_001 },
      years: [
        {
          ...fixed(f.proposal).years[0]!,
          baseSalary: 18_200_001,
          guarantee: { type: 'FULL', amount: 18_200_001 },
        },
      ],
    };
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx).legal).toBe(true);
    f.proposal = {
      ...f.proposal,
      firstYearTerms: { kind: 'FIXED', amount: 18_200_002 },
      years: [
        {
          ...fixed(f.proposal).years[0]!,
          baseSalary: 18_200_002,
          guarantee: { type: 'FULL', amount: 18_200_002 },
        },
      ],
    };
    expect(codes(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_FIRST_YEAR_LIMIT',
    );
  });
  it('rejects a one-dollar excessive annual step', () => {
    const f = fixture();
    fixed(f.proposal).years[1]!.baseSalary++;
    fixed(f.proposal).years[1]!.guarantee.amount++;
    expect(codes(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_ANNUAL_CHANGE',
    );
  });
  it('checks the exact second signing anniversary', () => {
    const f = fixture();
    if (f.player.contractHistory.status === 'KNOWN')
      f.player.contractHistory.value.originalExecutedOn = '2024-07-07';
    expect(codes(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_ANNIVERSARY',
    );
    f.ctx.executedAt = '2026-07-07T16:01:00Z';
    f.ctx.executedOnET = '2026-07-07';
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx).legal).toBe(true);
  });
  it('rejects foreign identities, missing completion Bird and mismatched execution date', () => {
    const f = fixture();
    f.proposal.teamId = 'foreign';
    expect(codes(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_IDENTITY',
    );
    f.proposal.teamId = 't';
    f.ctx.executedOnET = '2026-07-07';
    expect(codes(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_DATE',
    );
    f.ctx.executedOnET = '2026-07-06';
    if (f.player.contractHistory.status === 'KNOWN')
      f.player.contractHistory.value.completionBird = 'NOT_FULL_BIRD';
    expect(codes(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_BIRD',
    );
  });
  it('uses the signing-year estimated average and final original salary', () => {
    const f = fixture();
    f.ctx.estimatedAveragePlayerSalary = known({
      season: 2025,
      amount: 50_000_000,
    });
    expect(codes(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_AVERAGE_EVIDENCE_REQUIRED',
    );
  });
  it('requires complete history and rejects unsupported compensation instead of using cap hit', () => {
    const f = fixture();
    f.current.years[3]!.likelyBonus = 1;
    expect(codes(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_COMPENSATION_UNSUPPORTED',
    );
    f.current.years[3]!.likelyBonus = 0;
    f.player.contractHistory = {
      status: 'UNKNOWN',
      reason: 'missing execution history',
    };
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx).legal).toBe(false);
  });
  it('rejects shortened ETO terms and unproved final-option decisions', () => {
    const f = fixture();
    if (f.player.contractHistory.status === 'KNOWN') f.player.contractHistory.value.etoExercised = true;
    expect(codes(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_ETO',
    );
    if (f.player.contractHistory.status === 'KNOWN') f.player.contractHistory.value.etoExercised = false;
    f.current.years[3]!.option = 'PLAYER';
    expect(codes(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_OPTION_EVIDENCE_REQUIRED',
    );
  });
  it('removes a simultaneously declined final option and requires two new nonoption seasons', () => {
    const f = fixture();
    f.ctx.applicableMinimumSalary = known({
      ...applicableMinimum(2_750_000).value,
      payableSeason: 2026,
      contractYear: 4,
    });
    f.current.years[3]!.option = 'PLAYER';
    if (f.player.contractHistory.status === 'KNOWN')
      f.player.contractHistory.value.optionResolution = {
        kind: 'DECLINED_WITH_EXTENSION',
        season: 2026,
        decidedAt: f.ctx.executedAt,
        ref: 'executed-contract',
      };
    f.proposal = {
      ...f.proposal,
      firstSeason: 2026,
      years: makeContract({
        id: 'n',
        playerId: 'p',
        teamId: 't',
        mechanism: 'FULL_BIRD',
        startSeason: 2026,
        salaries: [15_000_000, 16_000_000],
      }).years,
      firstYearTerms: { kind: 'FIXED', amount: 15_000_000 },
    };
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx)).toMatchObject({
      legal: true,
      derived: { originalLastSeason: 2025 },
    });
    f.proposal = { ...f.proposal, years: fixed(f.proposal).years.slice(0, 1) };
    expect(codes(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_DECLINED_OPTION_TERM',
    );
  });
  it('requires a historical opener to deem a prior October extension date', () => {
    const f = fixture();
    if (f.player.contractHistory.status === 'KNOWN')
      f.player.contractHistory.value.latestExtension = {
        executedOn: '2023-10-10',
        termSeasons: [2023, 2024, 2025, 2026],
      };
    expect(codes(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_OPENER_EVIDENCE_REQUIRED',
    );
  });
  it('blocks post-trade five-total-season extensions until six calendar months', () => {
    const f = fixture();
    if (f.player.contractHistory.status === 'KNOWN')
      f.player.contractHistory.value.movements = [
        {
          at: '2026-01-07T17:00:00Z',
          season: 2025,
          fromTeamId: 'old',
          toTeamId: 't',
          kind: 'TRADE',
        },
      ];
    expect(codes(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_RECENT_TRADE',
    );
    f.ctx.executedOnET = '2026-07-07';
    f.ctx.executedAt = '2026-07-07T16:01:00Z';
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx).legal).toBe(true);
  });
  it('permits the post-2024 safe envelope and derives the reverse trade lock', () => {
    const f = fixture();
    f.proposal = {
      ...f.proposal,
      firstYearTerms: { kind: 'FIXED', amount: 15_600_001 },
      years: makeContract({
        id: 'n',
        playerId: 'p',
        teamId: 't',
        mechanism: 'FULL_BIRD',
        startSeason: 2027,
        salaries: [15_600_001, 16_380_001, 17_160_001],
      }).years,
    };
    if (f.player.contractHistory.status === 'KNOWN')
      f.player.contractHistory.value.movements = [
        {
          at: '2026-06-01T16:00:00Z',
          season: 2025,
          fromTeamId: 'old',
          toTeamId: 't',
          kind: 'TRADE',
        },
      ];
    expect(codes(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_AVERAGE_EVIDENCE_REQUIRED',
    );
    if (f.player.contractHistory.status === 'KNOWN') {
      f.player.contractHistory.value.movements[0]!.estimatedAveragePlayerSalary = known({
        season: 2025,
        amount: 13_000_001,
      });
    }
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx)).toMatchObject({
      legal: true,
      derived: { tradeBlockedUntil: null },
    });
    if (f.player.contractHistory.status === 'KNOWN') f.player.contractHistory.value.movements = [];
    const long = fixture();
    expect(validateVeteranExtension(long.current, long.proposal, long.player, long.ctx)).toMatchObject({
      derived: { tradeBlockedUntil: '2027-01-06' },
    });
  });
  it('requires evidence for an unavailable calendar target day', () => {
    const f = fixture();
    f.ctx.executedOnET = '2026-08-31';
    f.ctx.executedAt = '2026-08-31T16:00:00Z';
    expect(codes(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_CALENDAR_EVIDENCE_REQUIRED',
    );
    f.ctx.boundaryOverrides = [
      {
        kind: 'TRADE_SIX_MONTHS',
        basedOn: '2026-08-31',
        eligibleOn: '2027-03-01',
        sourceRef: 'verified-administrative-date',
      },
    ];
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx)).toMatchObject({
      legal: true,
      derived: { tradeBlockedUntil: '2027-03-01' },
    });
  });
  it('uses the acquisition-era safe envelope when the six-month wait crosses July 2024', () => {
    const f = fixture();
    f.current.years = f.current.years.map((y) => ({ ...y, season: y.season - 2 }));
    if (f.player.contractHistory.status === 'KNOWN') {
      Object.assign(f.player.contractHistory.value, {
        originalExecutedOn: '2021-07-06',
        originalTermSeasons: [2021, 2022, 2023, 2024],
        movements: [
          { at: '2024-06-01T16:00:00Z', season: 2023, fromTeamId: 'old', toTeamId: 't', kind: 'TRADE' },
        ],
      });
    }
    Object.assign(f.ctx, {
      executedAt: '2024-08-06T16:00:00Z',
      executedOnET: '2024-08-06',
      signingCapYear: 2024,
      signingFinancials: known(deriveLeagueFinancials(2024, 140_000_000, { isProjection: false })),
      estimatedAveragePlayerSalary: known({ season: 2024, amount: 13_000_001 }),
      windows: known({
        offseasonStartAt: '2024-04-20T00:00:00Z',
        regularSeasonStartAt: '2024-10-20T23:00:00Z',
        rookieExtensionOpenAt: '2024-07-06T16:01:00Z',
        rookieExtensionCloseAt: '2024-10-19T22:00:00Z',
        lastCompletedRegularSeason: 2023,
      }),
    });
    f.proposal = {
      ...f.proposal,
      firstSeason: 2025,
      firstYearTerms: { kind: 'FIXED', amount: 15_000_000 },
      years: makeContract({
        id: 'n',
        playerId: 'p',
        teamId: 't',
        mechanism: 'FULL_BIRD',
        startSeason: 2025,
        salaries: [15_000_000, 15_750_000],
      }).years,
    };
    expect(codes(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_RECENT_TRADE',
    );
  });
  it('applies a third anniversary to five-year original terms', () => {
    const f = fixture();
    if (f.player.contractHistory.status === 'KNOWN') {
      f.player.contractHistory.value.originalTermSeasons = [2022, 2023, 2024, 2025, 2026];
      f.player.contractHistory.value.originalExecutedOn = '2023-07-07';
    }
    expect(codes(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_ANNIVERSARY',
    );
    f.ctx.executedAt = '2026-07-07T16:00:00Z';
    f.ctx.executedOnET = '2026-07-07';
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx).legal).toBe(true);
  });
  it('does not apply October deeming to the original signing date', () => {
    const f = fixture();
    if (f.player.contractHistory.status === 'KNOWN')
      f.player.contractHistory.value.originalExecutedOn = '2024-10-10';
    f.ctx.executedAt = '2026-10-09T16:00:00Z';
    f.ctx.executedOnET = '2026-10-09';
    expect(codes(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_ANNIVERSARY',
    );
  });
  it('counts the just-completed season before June 30', () => {
    const f = fixture();
    f.ctx.executedAt = '2026-06-30T16:00:00Z';
    f.ctx.executedOnET = '2026-06-30';
    f.ctx.signingCapYear = 2025;
    f.ctx.signingFinancials = known(deriveLeagueFinancials(2025, 150_000_000, { isProjection: false }));
    f.ctx.estimatedAveragePlayerSalary = known({
      season: 2025,
      amount: 13_000_001,
    });
    expect(codes(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_TERM',
    );
  });
  it('resolves the official start-year maximum using the 105-percent prior alternative', () => {
    const f = fixture();
    f.current.years[3]!.baseSalary = 40_000_000;
    f.current.years[3]!.guarantee.amount = 40_000_000;
    f.player.yosAtExtensionStart = known(6);
    f.ctx.applicableMinimumSalary = applicableMinimum(2_750_000, 6);
    f.ctx.startYearFinancials = known(deriveLeagueFinancials(2027, 100_000_000, { isProjection: false }));
    f.proposal = {
      ...f.proposal,
      firstYearTerms: { kind: 'FIXED', amount: 42_000_000 },
      years: makeContract({
        id: 'n',
        playerId: 'p',
        teamId: 't',
        mechanism: 'FULL_BIRD',
        startSeason: 2027,
        salaries: [42_000_000],
      }).years,
    };
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx)).toMatchObject({
      legal: true,
      derived: {
        startYearResolution: {
          state: 'RESOLVED',
          applicableMaximumSalary: 42_000_000,
          firstYearSalary: 42_000_000,
        },
      },
    });
  });
  it('preserves fixed pay when the cap rises and automatically limits it when the official start max falls', () => {
    const f = fixture();
    f.ctx.startYearFinancials = known(deriveLeagueFinancials(2027, 200_000_000, { isProjection: false }));
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx)).toMatchObject({
      legal: true,
      derived: { startYearResolution: { firstYearSalary: 18_000_000 } },
    });
    f.ctx.startYearFinancials = known(deriveLeagueFinancials(2027, 40_000_000, { isProjection: false }));
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx)).toMatchObject({
      legal: true,
      derived: { startYearResolution: { firstYearSalary: 12_600_001 } },
    });
  });
  it('keeps projected start caps pending and rejects an official cap for the wrong year', () => {
    const f = fixture();
    f.ctx.startYearFinancials = known(deriveLeagueFinancials(2027, 200_000_000, { isProjection: true }));
    expect(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx)).toMatchObject({
      legal: true,
      derived: {
        startYearResolution: { state: 'PENDING_OFFICIAL_START_YEAR' },
      },
    });
    f.ctx.startYearFinancials = known(deriveLeagueFinancials(2028, 200_000_000, { isProjection: false }));
    expect(codes(validateVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_START_YEAR_EVIDENCE_REQUIRED',
    );
  });
});
describe('designated veteran extensions', () => {
  function designated() {
    const f = fixture();
    f.proposal = {
      playerId: 'p',
      teamId: 't',
      currentContractId: 'c',
      firstSeason: 2027,
      firstYearTerms: { kind: 'DV_PERCENT', basisPoints: 3200 },
      percentageYears: Array.from({ length: 5 }, (_, i) => ({
        season: 2027 + i,
        relativeToFirstYearBasisPoints: 10000 + 800 * i,
        option: 'NONE',
        guarantee: 'FULL',
      })),
    };
    f.player.awardHistory = known({
      completeSeasons: [],
      awards: [award(2023)],
    });
    return f;
  }
  it.each([3000, 3200, 3500])('permits %i basis points without obsolete designated quotas', (bp) => {
    const f = designated();
    if (f.proposal.firstYearTerms.kind === 'DV_PERCENT') f.proposal.firstYearTerms.basisPoints = bp;
    f.ctx.estimatedAveragePlayerSalary = {
      status: 'UNKNOWN',
      reason: 'irrelevant',
    };
    expect(validateDesignatedVeteranExtension(f.current, f.proposal, f.player, f.ctx)).toMatchObject({
      legal: true,
      derived: { totalSeasons: 6, tradeBlockedUntil: '2027-07-06' },
    });
  });
  it('requires service, third anniversary, original-team continuity and actual awards', () => {
    const f = designated();
    f.player.yosAtSigning = 9;
    expect(codes(validateDesignatedVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_DV_SERVICE',
    );
    f.player.yosAtSigning = 7;
    f.player.awardHistory = known({
      completeSeasons: [2023, 2024, 2025],
      awards: [],
    });
    expect(codes(validateDesignatedVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_HIGHER_MAX_AWARDS',
    );
    f.player.awardHistory = known({
      completeSeasons: [],
      awards: [award(2025)],
    });
    if (f.player.contractHistory.status === 'KNOWN')
      f.player.contractHistory.value.movements = [
        {
          at: '2021-07-01T16:00:00Z',
          season: 2021,
          fromTeamId: 'old',
          toTeamId: 't',
          kind: 'FREE_AGENT',
        },
      ];
    expect(codes(validateDesignatedVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_DV_TEAM_HISTORY',
    );
  });
  it('does not use the simulator offseason in June as the legal July-to-opener offseason', () => {
    const f = designated();
    f.ctx.executedAt = '2026-06-30T16:00:00Z';
    f.ctx.executedOnET = '2026-06-30';
    f.ctx.signingCapYear = 2025;
    f.ctx.signingFinancials = known(deriveLeagueFinancials(2025, 150_000_000, { isProjection: false }));
    expect(codes(validateDesignatedVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_OFFSEASON',
    );
  });
  it('counts All-League and DPOY by distinct seasons, and respects incomplete negative history', () => {
    const f = designated();
    f.player.awardHistory = known({
      completeSeasons: [2023, 2024, 2025],
      awards: [award(2023, 'ALL_NBA_1'), award(2023, 'DPOY')],
    });
    expect(validateDesignatedVeteranExtension(f.current, f.proposal, f.player, f.ctx).legal).toBe(false);
    f.player.awardHistory = known({
      completeSeasons: [],
      awards: [award(2023, 'ALL_NBA_1'), award(2024, 'DPOY')],
    });
    expect(validateDesignatedVeteranExtension(f.current, f.proposal, f.player, f.ctx).legal).toBe(true);
    f.player.awardHistory = known({ completeSeasons: [], awards: [] });
    expect(codes(validateDesignatedVeteranExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_AWARD_EVIDENCE_REQUIRED',
    );
  });
  it('honors final official awards without reconstructing exceptions but rejects ineligible simulated awards', () => {
    const f = designated();
    const a = award(2025);
    f.player.awardHistory = known({ completeSeasons: [], awards: [a] });
    expect(validateDesignatedVeteranExtension(f.current, f.proposal, f.player, f.ctx).legal).toBe(true);
    a.eligibility = {
      kind: 'EVALUATED',
      result: {
        eligible: false,
        status: 'INSUFFICIENT_EVIDENCE',
        route: null,
        qualifyingGames: null,
        fullMinutesGames: null,
        nearMissGamesUsed: null,
        violations: [],
      },
    };
    expect(validateDesignatedVeteranExtension(f.current, f.proposal, f.player, f.ctx).legal).toBe(true);
    a.recognition = 'SIMULATED_FINAL';
    expect(validateDesignatedVeteranExtension(f.current, f.proposal, f.player, f.ctx).legal).toBe(false);
  });
});
describe('rookie-scale extensions', () => {
  function rookie() {
    const f = fixture();
    f.current.type = 'ROOKIE_SCALE';
    f.current.years[3]!.option = 'ROOKIE_TEAM_OPTION';
    f.player.yosAtSigning = 3;
    f.player.yosAtExtensionStart = known(4);
    f.ctx.applicableMinimumSalary = applicableMinimum(2_250_000, 4);
    if (f.player.contractHistory.status === 'KNOWN')
      f.player.contractHistory.value.optionResolution = {
        kind: 'EXERCISED',
        season: 2026,
        decidedAt: '2025-10-01T00:00:00Z',
        ref: 'option-exercise',
      };
    f.proposal = {
      ...f.proposal,
      years: makeContract({
        id: 'n',
        playerId: 'p',
        teamId: 't',
        mechanism: 'FULL_BIRD',
        startSeason: 2027,
        salaries: [18_000_000, 19_440_000, 20_880_000, 22_320_000, 23_760_000],
      }).years,
    };
    return f;
  }
  it('allows five new years below max without a designated-rookie quota', () => {
    const f = rookie();
    f.player.awardHistory = { status: 'UNKNOWN', reason: 'irrelevant' };
    expect(validateRookieScaleExtension(f.current, f.proposal, f.player, f.ctx)).toMatchObject({
      legal: true,
      derived: {
        totalSeasons: 6,
        poisonPill: {
          originalLastSeason: 2026,
          signedOn: '2026-07-06',
          requiresStartYearResolution: false,
        },
      },
    });
  });
  it('keeps an ordinary one-year fixed rookie extension lawful when the official cap requires a reduction', () => {
    const f = rookie();
    f.proposal = { ...f.proposal, years: fixed(f.proposal).years.slice(0, 1) };
    f.player.awardHistory = { status: 'UNKNOWN', reason: 'irrelevant to ordinary fixed pay' };
    expect(validateRookieScaleExtension(f.current, f.proposal, f.player, f.ctx).legal).toBe(true);
    f.ctx.startYearFinancials = known(deriveLeagueFinancials(2027, 40_000_000, { isProjection: false }));
    expect(validateRookieScaleExtension(f.current, f.proposal, f.player, f.ctx)).toMatchObject({
      legal: true,
      violations: [],
      derived: {
        higherMaxAwardIds: [],
        startYearResolution: {
          state: 'RESOLVED',
          firstYearSalary: 12_600_001,
          applicableMaximumSalary: 12_600_001,
        },
      },
    });
  });
  it.each([2025, 2026])(
    'resolves identical 25-percent rookie branches with completed season %i and unknown awards',
    (lastCompletedRegularSeason) => {
      const f = rookie();
      f.proposal = {
        playerId: 'p',
        teamId: 't',
        currentContractId: 'c',
        firstSeason: 2027,
        firstYearTerms: {
          kind: 'ROOKIE_PERCENT',
          baseBasisPoints: 2500,
          higherBasisPoints: 2500,
          qualification: 'ANY_HIGHER_MAX_CRITERION',
        },
        percentageYears: [
          { season: 2027, relativeToFirstYearBasisPoints: 10000, option: 'NONE', guarantee: 'FULL' },
        ],
      };
      f.player.awardHistory = { status: 'UNKNOWN', reason: 'no higher branch exists' };
      if (f.ctx.windows.status === 'KNOWN')
        f.ctx.windows.value.lastCompletedRegularSeason = lastCompletedRegularSeason;
      f.ctx.startYearFinancials = known(deriveLeagueFinancials(2027, 160_000_000, { isProjection: false }));
      expect(validateRookieScaleExtension(f.current, f.proposal, f.player, f.ctx)).toMatchObject({
        legal: true,
        violations: [],
        derived: {
          higherMaxAwardIds: [],
          startYearResolution: {
            state: 'RESOLVED',
            firstYearSalary: 40_000_000,
            applicableMaximumSalary: 40_000_000,
          },
        },
      });
    },
  );
  it('enforces opening and closing instants including the closing second', () => {
    const f = rookie();
    f.ctx.executedAt = '2026-07-06T16:00:59Z';
    expect(codes(validateRookieScaleExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_ROOKIE_WINDOW',
    );
    f.ctx.executedAt = '2026-10-19T22:00:00Z';
    f.ctx.executedOnET = '2026-10-19';
    expect(validateRookieScaleExtension(f.current, f.proposal, f.player, f.ctx).legal).toBe(true);
    f.ctx.executedAt = '2026-10-19T22:00:01Z';
    expect(codes(validateRookieScaleExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_ROOKIE_WINDOW',
    );
  });
  it('preserves future higher-max percentage clauses without fabricating an award', () => {
    const f = rookie();
    f.proposal = {
      playerId: 'p',
      teamId: 't',
      currentContractId: 'c',
      firstSeason: 2027,
      firstYearTerms: {
        kind: 'ROOKIE_PERCENT',
        baseBasisPoints: 2500,
        higherBasisPoints: 3000,
        qualification: 'ANY_HIGHER_MAX_CRITERION',
      },
      percentageYears: Array.from({ length: 5 }, (_, i) => ({
        season: 2027 + i,
        relativeToFirstYearBasisPoints: 10000 + 800 * i,
        option: 'NONE',
        guarantee: 'FULL',
      })),
    };
    f.player.awardHistory = {
      status: 'UNKNOWN',
      reason: 'future awards not yet held',
    };
    expect(validateRookieScaleExtension(f.current, f.proposal, f.player, f.ctx)).toMatchObject({
      legal: true,
      derived: {
        higherMaxAwardIds: [],
        startYearResolution: { state: 'PENDING_OFFICIAL_START_YEAR' },
        poisonPill: { requiresStartYearResolution: true },
      },
    });
    f.proposal.percentageYears[3]!.option = 'PLAYER';
    f.proposal.percentageYears = f.proposal.percentageYears.slice(0, 4);
    expect(codes(validateRookieScaleExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_ROOKIE_HIGHER_TERM',
    );
  });
});

describe('rookie higher-max start-year award resolution (1C4 additive field)', () => {
  // Uneven official start cap so floor mutants are visible.
  const START_CAP = 171_234_567;
  const RATIOS = [10000, 10800, 11550, 12300, 13050];
  function higher(years = 5, higherBasisPoints = 3000) {
    const f = fixture();
    f.current.type = 'ROOKIE_SCALE';
    f.current.years[3]!.option = 'ROOKIE_TEAM_OPTION';
    f.player.yosAtSigning = 3;
    f.player.yosAtExtensionStart = known(4);
    f.ctx.applicableMinimumSalary = applicableMinimum(2_250_000, 4);
    if (f.player.contractHistory.status === 'KNOWN')
      f.player.contractHistory.value.optionResolution = {
        kind: 'EXERCISED',
        season: 2026,
        decidedAt: '2025-10-01T00:00:00Z',
        ref: 'option-exercise',
      };
    f.proposal = {
      playerId: 'p',
      teamId: 't',
      currentContractId: 'c',
      firstSeason: 2027,
      firstYearTerms: {
        kind: 'ROOKIE_PERCENT',
        baseBasisPoints: 2500,
        higherBasisPoints,
        qualification: 'ANY_HIGHER_MAX_CRITERION',
      },
      percentageYears: RATIOS.slice(0, years).map((r, i) => ({
        season: 2027 + i,
        relativeToFirstYearBasisPoints: r,
        option: 'NONE' as const,
        guarantee: 'FULL' as const,
      })),
    };
    f.ctx.startYearFinancials = known(deriveLeagueFinancials(2027, START_CAP, { isProjection: false }));
    // The fourth-season DPOY is awarded months after the July 2026 execution.
    const dpoy: RecognizedAward = {
      id: 'DPOY-2026',
      playerId: 'p',
      season: 2026,
      type: 'DPOY',
      awardedAt: '2027-04-13T16:01:00Z',
      recognition: 'SIMULATED_FINAL',
      sourceRef: 'award-run:v1:2026',
      eligibility: {
        kind: 'EVALUATED',
        result: {
          eligible: true,
          status: 'ELIGIBLE',
          route: 'STANDARD_65',
          qualifyingGames: 70,
          fullMinutesGames: 70,
          nearMissGamesUsed: 0,
          violations: [],
        },
      },
    };
    f.player.awardHistory = known({ completeSeasons: [2024, 2025, 2026], awards: [dpoy] });
    return f;
  }
  const atRollover = known({ lastCompletedRegularSeason: 2026, asOf: '2027-10-04T16:01:00Z' });

  it('resolves the higher branch from an award granted after execution when the start-year field is supplied', () => {
    const f = higher();
    f.ctx.startYearAwardResolution = atRollover;
    expect(validateRookieScaleExtension(f.current, f.proposal, f.player, f.ctx)).toMatchObject({
      legal: true,
      violations: [],
      derived: {
        higherMaxAwardIds: ['DPOY-2026'],
        startYearResolution: {
          state: 'RESOLVED',
          firstYearSalary: 51_370_370,
          applicableMaximumSalary: 51_370_370,
          applicableMinimumSalary: 2_250_000,
        },
      },
    });
  });

  it('keeps the identical input PENDING without the field (execution window and instant cannot see the award)', () => {
    const f = higher();
    expect(validateRookieScaleExtension(f.current, f.proposal, f.player, f.ctx)).toMatchObject({
      legal: true,
      derived: { higherMaxAwardIds: [], startYearResolution: { state: 'PENDING_OFFICIAL_START_YEAR' } },
    });
    // Even a start-season window placed in the execution context still filters by execution time.
    if (f.ctx.windows.status === 'KNOWN') f.ctx.windows.value.lastCompletedRegularSeason = 2026;
    const replay = validateRookieScaleExtension(f.current, f.proposal, f.player, f.ctx);
    expect(replay.derived!.higherMaxAwardIds).toEqual([]);
    expect(replay.derived!.startYearResolution.firstYearSalary).toBe(42_808_641);
  });

  it('settles an eligible non-winner at 25 percent and an unavailable coverage window stays pending', () => {
    const f = higher();
    f.ctx.startYearAwardResolution = atRollover;
    if (f.player.awardHistory.status === 'KNOWN') f.player.awardHistory.value.awards = [];
    expect(validateRookieScaleExtension(f.current, f.proposal, f.player, f.ctx)).toMatchObject({
      legal: true,
      derived: {
        higherMaxAwardIds: [],
        startYearResolution: { state: 'RESOLVED', firstYearSalary: 42_808_641, applicableMaximumSalary: 42_808_641 },
      },
    });
    if (f.player.awardHistory.status === 'KNOWN') f.player.awardHistory.value.completeSeasons = [2024, 2025];
    const gap = validateRookieScaleExtension(f.current, f.proposal, f.player, f.ctx);
    expect(gap.derived!.startYearResolution.state).toBe('PENDING_OFFICIAL_START_YEAR');
    expect(gap.violations).toContainEqual(
      expect.objectContaining({ code: 'EXTENSION_AWARD_EVIDENCE_REQUIRED', kind: 'UNAVAILABLE' }),
    );
  });

  it('filters awards by the resolution asOf and refuses malformed resolution evidence', () => {
    const f = higher();
    f.ctx.startYearAwardResolution = known({ lastCompletedRegularSeason: 2026, asOf: '2027-04-13T16:00:59Z' });
    expect(validateRookieScaleExtension(f.current, f.proposal, f.player, f.ctx).derived!.startYearResolution).toMatchObject({
      state: 'RESOLVED',
      firstYearSalary: 42_808_641,
    });
    for (const bad of [
      known({ lastCompletedRegularSeason: 2026, asOf: '2026-07-06T16:00:59Z' }),
      known({ lastCompletedRegularSeason: 2026, asOf: 'not-an-instant' }),
      { ...atRollover, ref: ' ' },
      { status: 'UNKNOWN' as const, reason: 'rollover award gather unavailable' },
    ]) {
      f.ctx.startYearAwardResolution = bad;
      const r = validateRookieScaleExtension(f.current, f.proposal, f.player, f.ctx);
      expect(r.derived!.startYearResolution.state).toBe('PENDING_OFFICIAL_START_YEAR');
      expect(codes(r)).toContain('EXTENSION_AWARD_EVIDENCE_REQUIRED');
    }
    // A resolution window for a different season leaves the contingency pending.
    f.ctx.startYearAwardResolution = known({ lastCompletedRegularSeason: 2025, asOf: '2027-10-04T16:01:00Z' });
    expect(validateRookieScaleExtension(f.current, f.proposal, f.player, f.ctx).derived!.startYearResolution.state).toBe(
      'PENDING_OFFICIAL_START_YEAR',
    );
  });

  it('resolves 2500/2500 without award lookup even when the field is supplied', () => {
    const f = higher(1, 2500);
    f.player.awardHistory = { status: 'UNKNOWN', reason: 'no higher branch exists' };
    f.ctx.startYearAwardResolution = { status: 'UNKNOWN', reason: 'not load-bearing' };
    expect(validateRookieScaleExtension(f.current, f.proposal, f.player, f.ctx)).toMatchObject({
      legal: true,
      violations: [],
      derived: { higherMaxAwardIds: [], startYearResolution: { state: 'RESOLVED', firstYearSalary: 42_808_641 } },
    });
  });

  it('requires at least four new nonoption seasons for a higher clause', () => {
    const f = higher(3);
    f.ctx.startYearAwardResolution = atRollover;
    expect(codes(validateRookieScaleExtension(f.current, f.proposal, f.player, f.ctx))).toContain(
      'EXTENSION_ROOKIE_HIGHER_TERM',
    );
    expect(codes(validateRookieScaleExtension(f.current, higher(4).proposal, f.player, f.ctx))).not.toContain(
      'EXTENSION_ROOKIE_HIGHER_TERM',
    );
  });

  it('does not change designated-veteran execution legality (execution instant still filters awards)', () => {
    const f = fixture();
    f.proposal = {
      playerId: 'p',
      teamId: 't',
      currentContractId: 'c',
      firstSeason: 2027,
      firstYearTerms: { kind: 'DV_PERCENT', basisPoints: 3000 },
      percentageYears: Array.from({ length: 5 }, (_, i) => ({
        season: 2027 + i,
        relativeToFirstYearBasisPoints: 10000 + 800 * i,
        option: 'NONE' as const,
        guarantee: 'FULL' as const,
      })),
    };
    const late = { ...award(2025, 'MVP'), awardedAt: '2026-07-07T00:00:00Z' };
    f.player.awardHistory = known({ completeSeasons: [2023, 2024, 2025], awards: [late] });
    const without = validateDesignatedVeteranExtension(f.current, f.proposal, f.player, f.ctx);
    f.ctx.startYearAwardResolution = known({ lastCompletedRegularSeason: 2025, asOf: '2027-10-04T16:01:00Z' });
    expect(validateDesignatedVeteranExtension(f.current, f.proposal, f.player, f.ctx)).toEqual(without);
    expect(codes(without)).toContain('EXTENSION_HIGHER_MAX_AWARDS');
  });
});
