import { describe, expect, it } from 'vitest';
import {
  resolveClutchGamePlan,
  shouldAttemptTwoForOne,
  shouldFoulUpThree,
  type ClutchGamePlanConfig,
  type CoachClutchTendencies,
  type FoulUpThreeContext,
  type FoulUpThreePolicy,
} from './clutchPolicies.js';

describe('hybrid clutch game plan resolution', () => {
  it('uses neutral decisions when neither a user nor coach supplies a policy', () => {
    expect(resolveClutchGamePlan()).toEqual({
      twoForOne: false,
      foulUpThree: 'NEVER',
      atoPrimaryTargetPlayerId: 'BEST_CLUTCH_SCORER',
    });
  });

  it('uses coach tendencies for omitted policies and explicit auto mode', () => {
    const coach: CoachClutchTendencies = {
      twoForOne: true,
      foulUpThree: 'UNDER_7_SEC_NO_TIMEOUTS',
      atoPrimaryTargetPlayerId: 'coach-target',
    };
    const expected = {
      twoForOne: true,
      foulUpThree: 'UNDER_7_SEC_NO_TIMEOUTS',
      atoPrimaryTargetPlayerId: 'coach-target',
    };
    expect(resolveClutchGamePlan({}, coach)).toEqual(expected);
    expect(resolveClutchGamePlan({
      twoForOnePolicy: { mode: 'AUTO_COACH' },
      foulUpThreePolicy: { mode: 'AUTO_COACH' },
      atoPrimaryTargetPlayerId: { mode: 'AUTO_COACH' },
    }, coach)).toEqual(expected);
  });

  it('lets every locked user decision override the coach, including false', () => {
    expect(resolveClutchGamePlan({
      twoForOnePolicy: { mode: 'USER_LOCKED', value: false },
      foulUpThreePolicy: { mode: 'USER_LOCKED', value: 'NEVER' },
      atoPrimaryTargetPlayerId: { mode: 'USER_LOCKED', value: 'user-target' },
    }, {
      twoForOne: true,
      foulUpThree: 'ALWAYS',
      atoPrimaryTargetPlayerId: 'coach-target',
    })).toEqual({ twoForOne: false, foulUpThree: 'NEVER', atoPrimaryTargetPlayerId: 'user-target' });
  });

  it('resolves mixed modes independently without changing either input', () => {
    const config: ClutchGamePlanConfig = Object.freeze({
      twoForOnePolicy: Object.freeze({ mode: 'USER_LOCKED', value: true }),
      foulUpThreePolicy: Object.freeze({ mode: 'AUTO_COACH' }),
      atoPrimaryTargetPlayerId: Object.freeze({ mode: 'USER_LOCKED', value: 'BEST_CLUTCH_SCORER' }),
    });
    const coach: CoachClutchTendencies = Object.freeze({ foulUpThree: 'ALWAYS', atoPrimaryTargetPlayerId: 'star' });
    const expected = { twoForOne: true, foulUpThree: 'ALWAYS', atoPrimaryTargetPlayerId: 'BEST_CLUTCH_SCORER' };
    expect(resolveClutchGamePlan(config, coach)).toEqual(expected);
    expect(resolveClutchGamePlan(config, coach)).toEqual(expected);
  });
});

describe('two-for-one timing', () => {
  it.each([
    [289, false],
    [290, true],
    [330, true],
    [370, true],
    [371, false],
  ])('evaluates the inclusive 29-to-37-second window at %i deciseconds', (clockDs, expected) => {
    expect(shouldAttemptTwoForOne(true, clockDs)).toBe(expected);
  });

  it('respects a disabled policy inside the timing window', () => {
    expect(shouldAttemptTwoForOne(false, 330)).toBe(false);
  });
});

describe('foul-up-three eligibility', () => {
  const eligible: FoulUpThreeContext = {
    period: 4,
    clockDs: 69,
    lead: 3,
    inboundTouched: true,
    opponentTimeouts: 0,
  };

  it.each<[FoulUpThreePolicy, boolean]>([
    ['ALWAYS', true],
    ['NEVER', false],
    ['UNDER_7_SEC_NO_TIMEOUTS', true],
  ])('evaluates %s after an eligible inbound touch', (policy, expected) => {
    expect(shouldFoulUpThree(policy, eligible)).toBe(expected);
  });

  it.each<Partial<FoulUpThreeContext>>([
    { period: 3 },
    { clockDs: 70 },
    { clockDs: 71 },
    { clockDs: 0 },
    { clockDs: -1 },
    { lead: 2 },
    { lead: 4 },
    { lead: -3 },
    { inboundTouched: false },
  ])('rejects ineligible context %j even for ALWAYS', (override) => {
    expect(shouldFoulUpThree('ALWAYS', { ...eligible, ...override })).toBe(false);
    expect(shouldFoulUpThree('UNDER_7_SEC_NO_TIMEOUTS', { ...eligible, ...override })).toBe(false);
  });

  it('allows overtime and the final positive clock tick', () => {
    expect(shouldFoulUpThree('ALWAYS', { ...eligible, period: 5, clockDs: 1 })).toBe(true);
  });

  it('requires exhausted opponent timeouts only for the conditional policy', () => {
    const context = { ...eligible, opponentTimeouts: 1 };
    expect(shouldFoulUpThree('ALWAYS', context)).toBe(true);
    expect(shouldFoulUpThree('UNDER_7_SEC_NO_TIMEOUTS', context)).toBe(false);
  });
});
