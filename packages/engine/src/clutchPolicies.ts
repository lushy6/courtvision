/** A missing policy follows the coach; locked values take precedence, including false. */
export type HybridPolicy<T> =
  | { mode: 'AUTO_COACH' }
  | { mode: 'USER_LOCKED'; value: T };

export type FoulUpThreePolicy = 'ALWAYS' | 'NEVER' | 'UNDER_7_SEC_NO_TIMEOUTS';
export type AtoPrimaryTarget = string | 'BEST_CLUTCH_SCORER';

export interface ClutchGamePlanConfig {
  twoForOnePolicy?: HybridPolicy<boolean>;
  foulUpThreePolicy?: HybridPolicy<FoulUpThreePolicy>;
  atoPrimaryTargetPlayerId?: HybridPolicy<AtoPrimaryTarget>;
}

export interface CoachClutchTendencies {
  twoForOne?: boolean;
  foulUpThree?: FoulUpThreePolicy;
  atoPrimaryTargetPlayerId?: AtoPrimaryTarget;
}

export interface ResolvedClutchGamePlan {
  twoForOne: boolean;
  foulUpThree: FoulUpThreePolicy;
  atoPrimaryTargetPlayerId: AtoPrimaryTarget;
}

export interface FoulUpThreeContext {
  period: number;
  clockDs: number;
  lead: number;
  inboundTouched: boolean;
  opponentTimeouts: number;
}

function resolvePolicy<T>(policy: HybridPolicy<T> | undefined, coachValue: T): T {
  return policy?.mode === 'USER_LOCKED' ? policy.value : coachValue;
}

/** Pure policy resolution. Absent coach tendencies default to no clock/foul intervention. */
export function resolveClutchGamePlan(
  config: ClutchGamePlanConfig = {},
  coach: CoachClutchTendencies = {},
): ResolvedClutchGamePlan {
  return {
    twoForOne: resolvePolicy(config.twoForOnePolicy, coach.twoForOne ?? false),
    foulUpThree: resolvePolicy(config.foulUpThreePolicy, coach.foulUpThree ?? 'NEVER'),
    atoPrimaryTargetPlayerId: resolvePolicy(config.atoPrimaryTargetPlayerId, coach.atoPrimaryTargetPlayerId ?? 'BEST_CLUTCH_SCORER'),
  };
}

/** Clock values are deciseconds; both ends of the 29.0–37.0 second window are eligible. */
export function shouldAttemptTwoForOne(enabled: boolean, clockDs: number): boolean {
  return enabled && clockDs >= 290 && clockDs <= 370;
}

/**
 * Evaluates eligibility only; callers must supply a real post-inbound touch and timeout count.
 * This does not create an inbound, a timeout, or an intentional-foul engine event.
 */
export function shouldFoulUpThree(policy: FoulUpThreePolicy, context: FoulUpThreeContext): boolean {
  return policy !== 'NEVER'
    && context.period >= 4
    && context.lead === 3
    && context.clockDs > 0
    && context.clockDs < 70
    && context.inboundTouched
    && (policy === 'ALWAYS' || context.opponentTimeouts === 0);
}
