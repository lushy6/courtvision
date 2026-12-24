import type { MoraleBand, MoraleComponentType, PromiseStatus, PromiseType, TradeRequestStage } from '@nba/schema/enums';
import type { IsoDate } from '@nba/core';
import { MENTEE_FRUSTRATION_FACTOR } from '@nba/dev';
import type {
  ContractEvidence,
  MoraleReductionResult,
  PlayerPersonalityTraits,
  PlayingTimeEvidence,
  PromiseConflict,
  PromiseRecord,
  TradeRequestRecord,
} from './types.js';

export const COMPONENT_HALF_LIVES: Record<MoraleComponentType, number> = {
  PLAYING_TIME: 10,
  CONTRACT: 60,
  MANAGEMENT_TRUST: 120,
  TEAM_SUCCESS: 20,
  ROLE_USAGE: 14,
  COACH_RELATIONSHIP: 30,
  TEAMMATES: 30,
  MARKET_MEDIA: 20,
  PERSONAL_LIFE: 15,
  HEALTH: 15,
};

export const COMPONENT_WEIGHTS: Record<MoraleComponentType, number> = {
  PLAYING_TIME: 0.25,
  CONTRACT: 0.12,
  MANAGEMENT_TRUST: 0.10,
  TEAM_SUCCESS: 0.15,
  ROLE_USAGE: 0.08,
  COACH_RELATIONSHIP: 0.10,
  TEAMMATES: 0.08,
  MARKET_MEDIA: 0.04,
  PERSONAL_LIFE: 0.03,
  HEALTH: 0.05,
};

export function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

/**
 * Evaluates playing-time satisfaction signal (-1.0 to +1.0) and human explanation.
 * Per G1 requirement: Missing minutes/history must mean insufficient evidence, NOT invented events or penalties.
 */
export function evaluatePlayingTimeSignal(evidence: PlayingTimeEvidence): {
  signal: number;
  explanation: string;
  sufficientEvidence: boolean;
} {
  const { actualMpg, expectedMpg, role, gamesSampled, starterExpected, startsCount, ego } = evidence;

  // Minimum 3 games required for meaningful evaluation
  if (gamesSampled < 3) {
    return {
      signal: 0,
      sufficientEvidence: false,
      explanation: `Insufficient playing time evidence (${gamesSampled} game${gamesSampled === 1 ? '' : 's'} recorded, minimum 3 required for assessment).`,
    };
  }

  const expMpg = Math.max(0, expectedMpg);
  if (expMpg === 0) {
    return {
      signal: actualMpg > 0 ? 0.3 : 0.0,
      sufficientEvidence: true,
      explanation: actualMpg > 0 ? `Receiving playing time (${actualMpg.toFixed(1)} MPG) without formal rotation expectation.` : `No active role assigned.`,
    };
  }

  const rawDiff = actualMpg - expMpg;
  let signal = clamp(rawDiff / expMpg, -1.0, 1.0);

  // Starter expectations penalty if designated starter sits
  if (starterExpected) {
    const startsPct = startsCount / gamesSampled;
    if (startsPct < 0.5) {
      signal = clamp(signal - 0.2, -1.0, 1.0);
    } else if (startsPct >= 0.9) {
      signal = clamp(signal + 0.1, -1.0, 1.0);
    }
  }

  // Ego modifier: high ego players are more sensitive to minutes deficits
  const egoFactor = ego > 50 ? 1.0 + ((ego - 50) / 50) * 0.5 : 1.0 - ((50 - ego) / 50) * 0.4;
  if (signal < 0) {
    signal = clamp(signal * egoFactor, -1.0, 1.0);
  }
  // P10-2: a veteran mentor softens minutes frustration (negative side only).
  const dampened = evidence.mentored === true && signal < 0;
  if (dampened) signal *= MENTEE_FRUSTRATION_FACTOR;

  const roundedActual = actualMpg.toFixed(1);
  const roundedExp = expMpg.toFixed(1);

  let explanation: string;
  if (signal >= 0.2) {
    explanation = `Very pleased with playing time: averaging ${roundedActual} MPG (expected ${roundedExp} MPG as ${role}).`;
  } else if (signal >= -0.1) {
    explanation = `Content with playing time: averaging ${roundedActual} MPG (expected ${roundedExp} MPG as ${role}).`;
  } else if (signal >= -0.4) {
    explanation = `Mildly concerned about minutes: averaging ${roundedActual} MPG vs ${roundedExp} MPG expected as ${role}.`;
  } else {
    explanation = `Frustrated by lack of playing time: averaging ${roundedActual} MPG vs ${roundedExp} MPG expected as ${role}${starterExpected && startsCount < gamesSampled / 2 ? ' (not starting regularly)' : ''}.`;
  }

  if (dampened) explanation += ' Mentorship is easing the frustration.';
  return { signal, explanation, sufficientEvidence: true };
}

/**
 * Evaluates contract satisfaction signal (-1.0 to +1.0) and human explanation.
 */
export function evaluateContractSignal(evidence: ContractEvidence): {
  signal: number;
  explanation: string;
  sufficientEvidence: boolean;
} {
  const { hasContract, annualSalary, perceivedWorth, yearsRemaining, greed } = evidence;

  if (!hasContract) {
    return {
      signal: 0,
      sufficientEvidence: false,
      explanation: 'No active contract.',
    };
  }

  const safeWorth = Math.max(1_000_000, perceivedWorth);
  const ratio = annualSalary / safeWorth;

  let signal: number;
  if (ratio >= 0.95) {
    signal = clamp((ratio - 1.0) * 1.5, 0.0, 1.0);
  } else {
    signal = clamp((ratio - 1.0) * 2.0, -1.0, 0.0);
  }

  // Greed modifier
  const greedFactor = greed > 50 ? 1.0 + ((greed - 50) / 50) * 0.5 : 1.0 - ((50 - greed) / 50) * 0.3;
  if (signal < 0) {
    signal = clamp(signal * greedFactor, -1.0, 1.0);
  }

  // Contract length factor: approaching final year with high greed causes mild insecurity
  if (yearsRemaining <= 1 && greed >= 65 && signal < 0.2) {
    signal = clamp(signal - 0.15, -1.0, 1.0);
  }

  const salaryMillions = (annualSalary / 1_000_000).toFixed(2);
  const worthMillions = (safeWorth / 1_000_000).toFixed(2);

  let explanation: string;
  if (signal >= 0.2) {
    explanation = `Well compensated: earns $${salaryMillions}M/yr (exceeds market valuation of $${worthMillions}M).`;
  } else if (signal >= -0.15) {
    explanation = `Satisfied with current contract: earns $${salaryMillions}M/yr.`;
  } else if (signal >= -0.45) {
    explanation = `Feels underpaid: earns $${salaryMillions}M/yr vs estimated market value of $${worthMillions}M.`;
  } else {
    explanation = `Strongly dissatisfied with contract: earning $${salaryMillions}M/yr compared to market rate of $${worthMillions}M.`;
  }

  return { signal, explanation, sufficientEvidence: true };
}

/**
 * Calculates overall morale (0–100) and MoraleBand from component signals and personality.
 */
export function calculateMorale(
  previousComponents: Partial<Record<MoraleComponentType, number>>,
  signals: Partial<Record<MoraleComponentType, { signal: number; sufficientEvidence: boolean }>>,
  traits: PlayerPersonalityTraits,
  deltaDays: number,
  reasons: string[],
): MoraleReductionResult {
  const nextComponents: Partial<Record<MoraleComponentType, number>> = { ...previousComponents };

  const componentsToEvaluate: MoraleComponentType[] = ['PLAYING_TIME', 'CONTRACT', 'MANAGEMENT_TRUST', 'TEAM_SUCCESS'];

  for (const comp of componentsToEvaluate) {
    const s = signals[comp];
    if (s && s.sufficientEvidence) {
      const prev = previousComponents[comp] ?? s.signal;
      if (deltaDays > 0) {
        const halfLife = COMPONENT_HALF_LIVES[comp] ?? 20;
        const decay = Math.pow(2, -deltaDays / halfLife);
        nextComponents[comp] = clamp(prev * decay + (1 - decay) * s.signal, -1.0, 1.0);
      } else {
        nextComponents[comp] = clamp(s.signal, -1.0, 1.0);
      }
    }
  }

  // Weighted composite morale
  let totalWeight = 0;
  let weightedSum = 0;

  for (const comp of componentsToEvaluate) {
    const val = nextComponents[comp];
    if (val !== undefined) {
      let weight = COMPONENT_WEIGHTS[comp] ?? 0.1;
      // Personality adjustments to weights
      if (comp === 'PLAYING_TIME') {
        weight *= clamp((traits.ego ?? 50) * 1.5 / 50, 0.5, 2.0);
      } else if (comp === 'CONTRACT') {
        weight *= clamp((traits.greed ?? 50) * 1.5 / 50, 0.5, 2.0);
      } else if (comp === 'TEAM_SUCCESS') {
        weight *= clamp((traits.competitiveness ?? 50) * 1.5 / 50, 0.5, 2.0);
      } else if (comp === 'MANAGEMENT_TRUST') {
        weight *= clamp((traits.loyalty ?? 50) * 1.5 / 50, 0.5, 2.0);
      }
      totalWeight += weight;
      weightedSum += weight * val;
    }
  }

  const composite = totalWeight > 0 ? weightedSum / totalWeight : 0;
  // Baseline 60 is neutral CONTENT (0% sim modifier per R4 §2.2: (morale - 60)/40)
  const rawMorale = 60 + 40 * composite;
  const morale = Math.round(clamp(rawMorale, 0, 100));

  let band: MoraleBand;
  if (morale >= 85) band = 'ECSTATIC';
  else if (morale >= 70) band = 'HAPPY';
  else if (morale >= 55) band = 'CONTENT';
  else if (morale >= 40) band = 'UNSETTLED';
  else if (morale >= 25) band = 'UNHAPPY';
  else band = 'FURIOUS';

  return {
    morale,
    band,
    components: nextComponents,
    reasons,
  };
}

/**
 * Detects conflicts when creating an explicit user promise (Slice 2).
 */
export function detectPromiseConflicts(
  activePromises: PromiseRecord[],
  candidate: {
    playerId: string;
    teamId: string;
    type: PromiseType;
    params: Record<string, unknown>;
  },
  existingStartersCount = 0,
): PromiseConflict {
  // 1. Duplicate active promise of the same type for the same player
  const existingForPlayer = activePromises.filter((p) => p.playerId === candidate.playerId && p.status === 'ACTIVE');
  if (existingForPlayer.some((p) => p.type === candidate.type)) {
    return {
      conflicts: true,
      reason: `Player already has an active promise of type ${candidate.type}.`,
    };
  }

  // 2. Starting spots budget: team can only start 5 players
  if (candidate.type === 'STARTING_SPOT') {
    const activeStarterPromises = activePromises.filter((p) => p.teamId === candidate.teamId && p.type === 'STARTING_SPOT' && p.status === 'ACTIVE');
    if (activeStarterPromises.length >= 5) {
      return {
        conflicts: true,
        reason: 'Starting spots limit reached: team already has 5 active starting spot promises.',
      };
    }
  }

  // 3. Minutes budget: maximum 240 non-overtime minutes per team game
  if (candidate.type === 'PLAYING_TIME') {
    const candidateMpg = Number(candidate.params.targetMpg ?? 0);
    if (candidateMpg > 40) {
      return {
        conflicts: true,
        reason: `Promised MPG (${candidateMpg}) exceeds realistic individual maximum (40 MPG).`,
      };
    }
    const currentPromisedMpg = activePromises
      .filter((p) => p.teamId === candidate.teamId && p.type === 'PLAYING_TIME' && p.status === 'ACTIVE')
      .reduce((acc, p) => acc + Number(p.params.targetMpg ?? 0), 0);
    if (currentPromisedMpg + candidateMpg > 240) {
      return {
        conflicts: true,
        reason: `Team minutes budget exceeded: active promised minutes (${currentPromisedMpg.toFixed(1)}) plus candidate (${candidateMpg.toFixed(1)}) would exceed 240 total regulation minutes.`,
      };
    }
  }

  return { conflicts: false };
}

/**
 * Evaluates whether an active promise has been kept, broken, or expired (Slice 2).
 */
export function evaluatePromise(
  promise: PromiseRecord,
  evidence: {
    gamesElapsed: number;
    actualMpg: number;
    startsCount: number;
    wasTraded: boolean;
  },
  currentDate: IsoDate,
): {
  status: PromiseStatus;
  resolved: boolean;
  reason: string;
  trustDelta: number;
  moraleDelta: number;
} {
  if (promise.status !== 'ACTIVE') {
    return {
      status: promise.status,
      resolved: true,
      reason: `Promise already ${promise.status.toLowerCase()}.`,
      trustDelta: 0,
      moraleDelta: 0,
    };
  }

  const { gamesElapsed, actualMpg, startsCount, wasTraded } = evidence;
  const targetGames = Number(promise.params.gamesCount ?? 20);

  if (promise.type === 'PLAYING_TIME') {
    const targetMpg = Number(promise.params.targetMpg ?? 20);
    if (gamesElapsed >= targetGames || (promise.deadline && currentDate >= promise.deadline)) {
      if (actualMpg >= targetMpg * 0.95) {
        return {
          status: 'KEPT',
          resolved: true,
          reason: `Promise fulfilled: averaged ${actualMpg.toFixed(1)} MPG over ${gamesElapsed} games (promised ${targetMpg.toFixed(1)} MPG).`,
          trustDelta: 0.2,
          moraleDelta: 10,
        };
      } else {
        return {
          status: 'BROKEN',
          resolved: true,
          reason: `Promise broken: averaged only ${actualMpg.toFixed(1)} MPG over ${gamesElapsed} games (promised ${targetMpg.toFixed(1)} MPG).`,
          trustDelta: -0.4,
          moraleDelta: -15,
        };
      }
    }
  } else if (promise.type === 'STARTING_SPOT') {
    if (gamesElapsed >= targetGames || (promise.deadline && currentDate >= promise.deadline)) {
      const startsPct = startsCount / Math.max(1, gamesElapsed);
      if (startsPct >= 0.8) {
        return {
          status: 'KEPT',
          resolved: true,
          reason: `Promise fulfilled: started ${startsCount} of ${gamesElapsed} games (${Math.round(startsPct * 100)}%).`,
          trustDelta: 0.15,
          moraleDelta: 8,
        };
      } else {
        return {
          status: 'BROKEN',
          resolved: true,
          reason: `Promise broken: started only ${startsCount} of ${gamesElapsed} games (${Math.round(startsPct * 100)}%, required 80%).`,
          trustDelta: -0.4,
          moraleDelta: -15,
        };
      }
    }
  } else if (promise.type === 'NOT_TRADE') {
    if (wasTraded) {
      return {
        status: 'BROKEN',
        resolved: true,
        reason: 'Promise broken: player was traded.',
        trustDelta: -0.6,
        moraleDelta: -20,
      };
    } else if (promise.deadline && currentDate >= promise.deadline) {
      return {
        status: 'KEPT',
        resolved: true,
        reason: 'Promise fulfilled: player was retained through deadline.',
        trustDelta: 0.1,
        moraleDelta: 5,
      };
    }
  }

  // Check deadline expiration for generic promises
  if (promise.deadline && currentDate >= promise.deadline) {
    return {
      status: 'EXPIRED',
      resolved: true,
      reason: 'Promise expired without resolution.',
      trustDelta: -0.1,
      moraleDelta: -5,
    };
  }

  return {
    status: 'ACTIVE',
    resolved: false,
    reason: `In progress (${gamesElapsed} of ${targetGames} games completed).`,
    trustDelta: 0,
    moraleDelta: 0,
  };
}

/**
 * Pure evaluator for trade-request escalation & de-escalation (Slice 3).
 * Follows R4 §2.6:
 * - Escalates only on sustained deficits.
 * - Enforces minimum 7-day cooldown between stage transitions.
 * - Non-coercive (does not force a trade or bypass consent/CBA).
 */
export function evaluateTradeRequestStage(
  current: TradeRequestRecord | null,
  morale: number,
  daysInCurrentStage: number,
  consecutiveLowMoraleDays: number,
  hasBrokenPromise: boolean,
  traits: PlayerPersonalityTraits,
  currentDate: IsoDate,
): {
  newStage: TradeRequestStage;
  changed: boolean;
  reasons: string[];
} {
  const currentStage: TradeRequestStage = current ? current.stage : 'NONE';
  const cooldownDays = 7;

  // Cannot transition if under cooldown
  if (current && daysInCurrentStage < cooldownDays) {
    return {
      newStage: currentStage,
      changed: false,
      reasons: current.reasons,
    };
  }

  const reasons: string[] = [];

  // Escalation flow
  if (currentStage === 'NONE') {
    if (hasBrokenPromise || consecutiveLowMoraleDays >= 14) {
      if (hasBrokenPromise) reasons.push('Frustration from broken front office promise.');
      if (consecutiveLowMoraleDays >= 14) reasons.push(`Sustained low morale (< 40) for ${consecutiveLowMoraleDays} consecutive days.`);
      return {
        newStage: 'PRIVATE_GRUMBLING',
        changed: true,
        reasons,
      };
    }
  } else if (currentStage === 'PRIVATE_GRUMBLING') {
    // Escalate to PRIVATE_REQUEST if morale < 30 or grumbling persisted 21+ days
    if (morale < 30 || daysInCurrentStage >= 21) {
      reasons.push(morale < 30 ? 'Severe morale collapse (below 30).' : 'Unresolved grumbling persisted over 21 days.');
      return {
        newStage: 'PRIVATE_REQUEST',
        changed: true,
        reasons,
      };
    }
    // De-escalate to NONE if morale recovered >= 55 for 14+ days
    if (morale >= 55 && daysInCurrentStage >= 14) {
      return {
        newStage: 'NONE',
        changed: true,
        reasons: ['Player contentment restored; grumbling ceased.'],
      };
    }
  } else if (currentStage === 'PRIVATE_REQUEST') {
    // Escalate to LEAKED if unresolved for 14+ days and morale remains low (< 30)
    if (morale < 30 && daysInCurrentStage >= 14) {
      reasons.push('Private trade request remained unresolved; leaked by agency.');
      return {
        newStage: 'LEAKED',
        changed: true,
        reasons,
      };
    }
    // De-escalate to PRIVATE_GRUMBLING if morale recovered >= 55
    if (morale >= 55 && daysInCurrentStage >= 14) {
      return {
        newStage: 'PRIVATE_GRUMBLING',
        changed: true,
        reasons: ['Player withdrew formal trade request following improved morale.'],
      };
    }
  } else if (currentStage === 'LEAKED') {
    // Escalate to PUBLIC_DEMAND if leaked for 21+ days without progress
    if (daysInCurrentStage >= 21 && morale < 35) {
      reasons.push('Stalled trade market led to formal public trade demand.');
      return {
        newStage: 'PUBLIC_DEMAND',
        changed: true,
        reasons,
      };
    }
    // Rule: Once leaked (stage >= 3), cannot fall below stage 2 (damaged relationship)
    // No de-escalation below stage 2 for the rest of season.
  }

  return {
    newStage: currentStage,
    changed: false,
    reasons: current?.reasons ?? [],
  };
}
