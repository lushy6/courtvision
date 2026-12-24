import type { Violation } from './types.js';
import { isCanonicalInstant } from './extensionDates.js';

/** Evidence references identify persisted authoritative inputs, never client assertions. */
export type Evidence<T> = { status: 'KNOWN'; value: T; ref: string } | { status: 'UNKNOWN'; reason: string };
export type UtcInstant = string;
export type ETDate = string;
export interface AwardGame {
  gameId: string;
  season: number;
  completedAt: UtcInstant;
  seasonType: 'REGULAR_SEASON';
  playerMinutesDs: number;
}
export interface AwardEligibilityInput {
  playerId: string;
  season: number;
  asOf: UtcInstant;
  participation: Evidence<{
    completeThrough: UtcInstant;
    regularSeasonComplete: boolean;
    games: readonly AwardGame[];
  }>;
  seasonEndingInjury: Evidence<null | {
    occurredAt: UtcInstant;
    jointlySelectedPhysicianConfirmedUnableThroughMay31: boolean;
    qualifyingGamesBeforeInjury: number;
    teamGamesBeforeInjury: number;
  }>;
  adjudication: Evidence<null | {
    kind: 'GRIEVANCE' | 'EXTRAORDINARY';
    status: 'PENDING' | 'UPHELD' | 'DENIED';
    decidedAt: UtcInstant | null;
    decisionRef: string;
  }>;
}
export type AwardRoute = 'STANDARD_65' | 'SEASON_ENDING_62' | 'GRIEVANCE_UPHELD' | 'EXTRAORDINARY_UPHELD';
export interface AwardViolation extends Violation {
  kind: 'INVALID' | 'INELIGIBLE' | 'UNAVAILABLE';
  field?: string;
}
export interface AwardEligibilityResult {
  eligible: boolean;
  status: 'ELIGIBLE' | 'INELIGIBLE' | 'INSUFFICIENT_EVIDENCE' | 'NOT_FINAL';
  route: AwardRoute | null;
  qualifyingGames: number | null;
  fullMinutesGames: number | null;
  nearMissGamesUsed: number | null;
  violations: readonly AwardViolation[];
}
export type MaxAward = 'MVP' | 'DPOY' | 'ALL_NBA_1' | 'ALL_NBA_2' | 'ALL_NBA_3';
export interface RecognizedAward {
  id: string;
  playerId: string;
  season: number;
  type: MaxAward;
  awardedAt: UtcInstant;
  recognition: 'OFFICIAL_FINAL' | 'SIMULATED_FINAL' | 'PENDING' | 'REVOKED';
  sourceRef: string;
  eligibility:
    | { kind: 'LEGACY_PRE_2023' | 'OFFICIAL_FINAL_AWARD' }
    | { kind: 'EVALUATED'; result: AwardEligibilityResult };
}
export interface AwardHistory {
  completeSeasons: readonly number[];
  awards: readonly RecognizedAward[];
}

/** Article XXIX 6 participation only: eligibility never selects or grants an award. */
export function evaluateAwardEligibility(input: AwardEligibilityInput): AwardEligibilityResult {
  let full: number | null = null,
    near: number | null = null;
  const result = (
    status: AwardEligibilityResult['status'],
    route: AwardRoute | null = null,
    violations: readonly AwardViolation[] = [],
  ): AwardEligibilityResult => ({
    eligible: status === 'ELIGIBLE',
    status,
    route,
    qualifyingGames: full === null || near === null ? null : full + near,
    fullMinutesGames: full,
    nearMissGamesUsed: near,
    violations,
  });
  const invalid = (detail: string) =>
    result('INSUFFICIENT_EVIDENCE', null, [{ code: 'AWARD_INVALID_EVIDENCE', kind: 'INVALID', detail }]);
  if (!input.playerId || !Number.isSafeInteger(input.season) || !isCanonicalInstant(input.asOf))
    return invalid('Player, season and canonical as-of instant are required');
  const adjudication = input.adjudication;
  let adjudicationUnavailable = false;
  if (adjudication.status === 'KNOWN' && adjudication.value !== null) {
    const a = adjudication.value;
    adjudicationUnavailable =
      !adjudication.ref.trim() ||
      !a.decisionRef.trim() ||
      !['GRIEVANCE', 'EXTRAORDINARY'].includes(a.kind) ||
      !['PENDING', 'UPHELD', 'DENIED'].includes(a.status) ||
      (a.status !== 'PENDING' &&
        (!a.decidedAt || !isCanonicalInstant(a.decidedAt) || a.decidedAt > input.asOf));
    if (!adjudicationUnavailable && a.status === 'UPHELD')
      return result('ELIGIBLE', a.kind === 'GRIEVANCE' ? 'GRIEVANCE_UPHELD' : 'EXTRAORDINARY_UPHELD');
  }
  const participation = input.participation;
  if (participation.status === 'UNKNOWN')
    return result('INSUFFICIENT_EVIDENCE', null, [
      {
        code: 'AWARD_PARTICIPATION_EVIDENCE_REQUIRED',
        kind: 'UNAVAILABLE',
        detail: participation.reason,
      },
    ]);
  const p = participation.value;
  if (
    !participation.ref.trim() ||
    !isCanonicalInstant(p.completeThrough) ||
    p.completeThrough > input.asOf ||
    typeof p.regularSeasonComplete !== 'boolean'
  )
    return invalid('Participation completeness must be sourced and cannot be in the future');
  const ids = new Set<string>();
  full = 0;
  near = 0;
  for (const game of p.games) {
    if (
      !game.gameId ||
      ids.has(game.gameId) ||
      game.season !== input.season ||
      game.seasonType !== 'REGULAR_SEASON' ||
      !isCanonicalInstant(game.completedAt) ||
      game.completedAt > p.completeThrough ||
      !Number.isSafeInteger(game.playerMinutesDs) ||
      game.playerMinutesDs < 0
    )
      return invalid(
        'Game identity, regular-season dates and nonnegative integer deciseconds must be coherent and unique',
      );
    ids.add(game.gameId);
    if (game.playerMinutesDs >= 12000) full++;
    else if (game.playerMinutesDs >= 9000) near++;
  }
  near = Math.min(near, 2);
  if (full + near >= 65) return result('ELIGIBLE', 'STANDARD_65');
  const injury = input.seasonEndingInjury;
  if (injury.status === 'KNOWN' && injury.value !== null) {
    const i = injury.value;
    if (
      !injury.ref.trim() ||
      !isCanonicalInstant(i.occurredAt) ||
      i.occurredAt > input.asOf ||
      !Number.isSafeInteger(i.qualifyingGamesBeforeInjury) ||
      !Number.isSafeInteger(i.teamGamesBeforeInjury) ||
      i.teamGamesBeforeInjury <= 0 ||
      i.qualifyingGamesBeforeInjury < 0 ||
      i.qualifyingGamesBeforeInjury > i.teamGamesBeforeInjury ||
      i.qualifyingGamesBeforeInjury > full + near
    )
      return invalid('Injury exception requires sourced coherent preinjury counts and timing');
    if (
      full + near >= 62 &&
      i.jointlySelectedPhysicianConfirmedUnableThroughMay31 &&
      BigInt(i.qualifyingGamesBeforeInjury) * 100n >= BigInt(i.teamGamesBeforeInjury) * 85n
    )
      return result('ELIGIBLE', 'SEASON_ENDING_62');
  }
  if (!p.regularSeasonComplete) return result('NOT_FINAL');
  if (
    injury.status === 'UNKNOWN' ||
    adjudication.status === 'UNKNOWN' ||
    (injury.status === 'KNOWN' && !injury.ref.trim()) ||
    (adjudication.status === 'KNOWN' && !adjudication.ref.trim()) ||
    adjudicationUnavailable ||
    (adjudication.status === 'KNOWN' && adjudication.value?.status === 'PENDING')
  ) {
    return result('INSUFFICIENT_EVIDENCE', null, [
      {
        code: 'AWARD_EXCEPTION_EVIDENCE_REQUIRED',
        kind: 'UNAVAILABLE',
        detail: 'Final physician or adjudication evidence is unavailable or pending',
      },
    ]);
  }
  return result('INELIGIBLE', null, [
    {
      code: 'AWARD_PARTICIPATION_NOT_MET',
      kind: 'INELIGIBLE',
      detail: 'No proven participation or adjudicated exception route',
    },
  ]);
}
