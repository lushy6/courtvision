import { describe, expect, it } from 'vitest';
import { evaluateAwardEligibility, type AwardEligibilityInput, type Evidence } from './awards.js';

const known = <T>(value: T): Extract<Evidence<T>, { status: 'KNOWN' }> => ({
  status: 'KNOWN',
  value,
  ref: 'recorded-test-fixture',
});
function input(full = 65, near = 0): AwardEligibilityInput {
  return {
    playerId: 'p',
    season: 2026,
    asOf: '2027-06-01T12:00:00Z',
    participation: known({
      completeThrough: '2027-05-31T23:00:00Z',
      regularSeasonComplete: true,
      games: Array.from({ length: full + near }, (_, i) => ({
        gameId: `g${i}`,
        season: 2026,
        completedAt: '2027-04-01T23:00:00Z',
        seasonType: 'REGULAR_SEASON' as const,
        playerMinutesDs: i < full ? 12000 : 9000,
      })),
    }),
    seasonEndingInjury: known(null),
    adjudication: known(null),
  };
}
describe('source-backed award participation (Article XXIX 6)', () => {
  it('counts 65 games at exactly 20 minutes without needing irrelevant exception evidence', () => {
    const value = input();
    value.seasonEndingInjury = { status: 'UNKNOWN', reason: 'not imported' };
    value.adjudication = { status: 'UNKNOWN', reason: 'not imported' };
    expect(evaluateAwardEligibility(value)).toMatchObject({
      eligible: true,
      status: 'ELIGIBLE',
      route: 'STANDARD_65',
      qualifyingGames: 65,
    });
  });
  it.each([
    [63, 2, true],
    [62, 3, false],
    [64, 0, false],
  ] as const)('counts %i full and %i near misses exactly once', (full, near, eligible) => {
    expect(evaluateAwardEligibility(input(full, near))).toMatchObject({
      eligible,
      qualifyingGames: full + Math.min(near, 2),
    });
  });
  it('treats 19:59.9 as a near miss and 14:59.9 as no qualifying game', () => {
    const value = input(63, 3);
    if (value.participation.status === 'KNOWN') {
      value.participation.value.games[63]!.playerMinutesDs = 11999;
      value.participation.value.games[64]!.playerMinutesDs = 8999;
      value.participation.value.games[65]!.playerMinutesDs = 9000;
    }
    expect(evaluateAwardEligibility(value)).toMatchObject({
      qualifyingGames: 65,
      fullMinutesGames: 63,
      nearMissGamesUsed: 2,
    });
  });
  it('rejects duplicate game identities rather than inflating appearances', () => {
    const value = input();
    if (value.participation.status === 'KNOWN') value.participation.value.games[1]!.gameId = 'g0';
    expect(evaluateAwardEligibility(value)).toMatchObject({
      eligible: false,
      status: 'INSUFFICIENT_EVIDENCE',
    });
  });
  it('rejects future or foreign-season games', () => {
    for (const change of [{ completedAt: '2027-06-02T00:00:00Z' }, { season: 2025 }]) {
      const value = input();
      if (value.participation.status === 'KNOWN') Object.assign(value.participation.value.games[0]!, change);
      expect(evaluateAwardEligibility(value).eligible).toBe(false);
    }
  });
  it('requires coherent participation completeness and canonical instants', () => {
    for (const date of ['2027-02-30T00:00:00Z', '2027-06-01T12:00:00+00:00']) {
      const value = input();
      value.asOf = date;
      expect(evaluateAwardEligibility(value).status).toBe('INSUFFICIENT_EVIDENCE');
    }
  });
  it('accepts 62 games at exactly 85 percent with the joint physician determination', () => {
    const value = input(62);
    value.seasonEndingInjury = known({
      occurredAt: '2027-04-02T00:00:00Z',
      jointlySelectedPhysicianConfirmedUnableThroughMay31: true,
      qualifyingGamesBeforeInjury: 51,
      teamGamesBeforeInjury: 60,
    });
    expect(evaluateAwardEligibility(value)).toMatchObject({
      eligible: true,
      route: 'SEASON_ENDING_62',
    });
    value.seasonEndingInjury.value!.qualifyingGamesBeforeInjury = 50;
    expect(evaluateAwardEligibility(value).eligible).toBe(false);
    value.seasonEndingInjury.value!.qualifyingGamesBeforeInjury = 51;
    value.seasonEndingInjury.value!.jointlySelectedPhysicianConfirmedUnableThroughMay31 = false;
    expect(evaluateAwardEligibility(value).eligible).toBe(false);
  });
  it.each(['GRIEVANCE', 'EXTRAORDINARY'] as const)(
    'accepts an upheld %s even when minutes are unavailable',
    (kind) => {
      const value = input(0);
      value.participation = { status: 'UNKNOWN', reason: 'missing minutes' };
      value.adjudication = known({
        kind,
        status: 'UPHELD',
        decidedAt: '2027-05-30T00:00:00Z',
        decisionRef: 'joint-final-decision',
      });
      expect(evaluateAwardEligibility(value)).toMatchObject({
        eligible: true,
        route: `${kind}_UPHELD`,
      });
      value.adjudication.value!.status = 'PENDING';
      value.adjudication.value!.decidedAt = null;
      expect(evaluateAwardEligibility(value).eligible).toBe(false);
    },
  );
  it('does not apply a future exception decision', () => {
    const value = input(60);
    value.adjudication = known({
      kind: 'GRIEVANCE',
      status: 'UPHELD',
      decidedAt: '2027-06-02T00:00:00Z',
      decisionRef: 'future',
    });
    expect(evaluateAwardEligibility(value).eligible).toBe(false);
  });
  it.each(['UPHELD', 'DENIED'] as const)(
    'does not treat a future %s decision as final evidence',
    (status) => {
      const value = input(60);
      value.adjudication = known({
        kind: 'GRIEVANCE',
        status,
        decidedAt: '2027-06-02T00:00:00Z',
        decisionRef: 'future',
      });
      expect(evaluateAwardEligibility(value)).toMatchObject({
        eligible: false,
        status: 'INSUFFICIENT_EVIDENCE',
      });
      const qualified = input(65);
      qualified.adjudication = value.adjudication;
      expect(evaluateAwardEligibility(qualified)).toMatchObject({
        eligible: true,
        route: 'STANDARD_65',
      });
    },
  );
  it('distinguishes incomplete season, missing evidence and known final ineligibility', () => {
    const value = input(60);
    expect(evaluateAwardEligibility(value).status).toBe('INELIGIBLE');
    value.seasonEndingInjury = {
      status: 'UNKNOWN',
      reason: 'injury history absent',
    };
    expect(evaluateAwardEligibility(value).status).toBe('INSUFFICIENT_EVIDENCE');
    if (value.participation.status === 'KNOWN') value.participation.value.regularSeasonComplete = false;
    expect(evaluateAwardEligibility(value).status).toBe('NOT_FINAL');
  });
  it('requires provenance even for known absence of exception records', () => {
    const value = input(60);
    value.seasonEndingInjury = { status: 'KNOWN', value: null, ref: '' };
    expect(evaluateAwardEligibility(value).status).toBe('INSUFFICIENT_EVIDENCE');
  });
});
