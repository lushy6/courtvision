import { describe, expect, it } from 'vitest';
import {
  calculateMorale,
  detectPromiseConflicts,
  evaluateContractSignal,
  evaluatePlayingTimeSignal,
  evaluatePromise,
  evaluateTradeRequestStage,
} from './reducer.js';
import type { PromiseRecord } from './types.js';

describe('pure living-world reducer', () => {
  const neutralTraits = {
    ego: 50,
    greed: 50,
    competitiveness: 50,
    loyalty: 50,
    temperament: 50,
    professionalism: 50,
  };

  describe('playing-time satisfaction', () => {
    it('treats insufficient history (< 3 games) as insufficient evidence with no penalty', () => {
      const res0 = evaluatePlayingTimeSignal({
        actualMpg: 0,
        expectedMpg: 30,
        role: 'STARTER',
        gamesSampled: 0,
        starterExpected: true,
        startsCount: 0,
        ego: 80,
      });
      expect(res0.sufficientEvidence).toBe(false);
      expect(res0.signal).toBe(0);
      expect(res0.explanation).toContain('Insufficient playing time evidence');

      const res2 = evaluatePlayingTimeSignal({
        actualMpg: 5,
        expectedMpg: 32,
        role: 'STARTER',
        gamesSampled: 2,
        starterExpected: true,
        startsCount: 0,
        ego: 90,
      });
      expect(res2.sufficientEvidence).toBe(false);
      expect(res2.signal).toBe(0);
    });

    it('P10-2: a mentee keeps 60% of a negative signal and nothing changes on the positive side', () => {
      const base = { expectedMpg: 30, role: 'ROTATION', gamesSampled: 10, starterExpected: false, startsCount: 0, ego: 50 };
      const short = evaluatePlayingTimeSignal({ ...base, actualMpg: 12 });
      const shortMentored = evaluatePlayingTimeSignal({ ...base, actualMpg: 12, mentored: true });
      expect(short.signal).toBeLessThan(0);
      expect(shortMentored.signal).toBeCloseTo(short.signal * 0.6, 10);
      expect(shortMentored.explanation).toContain('Mentorship');
      const plenty = evaluatePlayingTimeSignal({ ...base, actualMpg: 36 });
      expect(evaluatePlayingTimeSignal({ ...base, actualMpg: 36, mentored: true })).toEqual(plenty);
    });

    it('returns positive signal when playing time exceeds expected role', () => {
      const res = evaluatePlayingTimeSignal({
        actualMpg: 34,
        expectedMpg: 28,
        role: 'STARTER',
        gamesSampled: 10,
        starterExpected: true,
        startsCount: 10,
        ego: 50,
      });
      expect(res.sufficientEvidence).toBe(true);
      expect(res.signal).toBeGreaterThan(0);
      expect(res.explanation).toContain('Very pleased');
    });

    it('returns negative signal when playing time falls below expected role, scaled by ego', () => {
      const lowEgo = evaluatePlayingTimeSignal({
        actualMpg: 15,
        expectedMpg: 30,
        role: 'STARTER',
        gamesSampled: 10,
        starterExpected: true,
        startsCount: 2,
        ego: 20,
      });
      const highEgo = evaluatePlayingTimeSignal({
        actualMpg: 15,
        expectedMpg: 30,
        role: 'STARTER',
        gamesSampled: 10,
        starterExpected: true,
        startsCount: 2,
        ego: 90,
      });

      expect(lowEgo.sufficientEvidence).toBe(true);
      expect(highEgo.sufficientEvidence).toBe(true);
      expect(lowEgo.signal).toBeLessThan(0);
      expect(highEgo.signal).toBeLessThan(lowEgo.signal); // High ego feels deficit more harshly
      expect(highEgo.signal).toBeGreaterThanOrEqual(-1.0);
    });
  });

  describe('contract satisfaction', () => {
    it('returns neutral without penalty when player has no contract', () => {
      const res = evaluateContractSignal({
        hasContract: false,
        annualSalary: 0,
        perceivedWorth: 10_000_000,
        yearsRemaining: 0,
        greed: 80,
        ego: 80,
      });
      expect(res.sufficientEvidence).toBe(false);
      expect(res.signal).toBe(0);
      expect(res.explanation).toBe('No active contract.');
    });

    it('returns positive signal when salary meets or exceeds perceived market value', () => {
      const res = evaluateContractSignal({
        hasContract: true,
        annualSalary: 35_000_000,
        perceivedWorth: 30_000_000,
        yearsRemaining: 3,
        greed: 60,
        ego: 50,
      });
      expect(res.sufficientEvidence).toBe(true);
      expect(res.signal).toBeGreaterThan(0);
      expect(res.explanation).toContain('Well compensated');
    });

    it('returns negative signal when salary is below market value, scaled by greed', () => {
      const lowGreed = evaluateContractSignal({
        hasContract: true,
        annualSalary: 5_000_000,
        perceivedWorth: 20_000_000,
        yearsRemaining: 2,
        greed: 20,
        ego: 50,
      });
      const highGreed = evaluateContractSignal({
        hasContract: true,
        annualSalary: 5_000_000,
        perceivedWorth: 20_000_000,
        yearsRemaining: 2,
        greed: 90,
        ego: 50,
      });

      expect(lowGreed.signal).toBeLessThan(0);
      expect(highGreed.signal).toBeLessThan(lowGreed.signal);
      expect(highGreed.signal).toBeGreaterThanOrEqual(-1.0);
    });
  });

  describe('morale calculation and bounds', () => {
    it('strictly bounds morale to [0, 100] and maps to valid MoraleBand', () => {
      // Extremely negative signals
      const resMin = calculateMorale(
        {},
        {
          PLAYING_TIME: { signal: -1.0, sufficientEvidence: true },
          CONTRACT: { signal: -1.0, sufficientEvidence: true },
          MANAGEMENT_TRUST: { signal: -1.0, sufficientEvidence: true },
        },
        neutralTraits,
        0,
        ['Extremely unhappy'],
      );
      expect(resMin.morale).toBeGreaterThanOrEqual(0);
      expect(resMin.morale).toBeLessThanOrEqual(100);
      expect(resMin.band).toBe('FURIOUS');

      // Extremely positive signals
      const resMax = calculateMorale(
        {},
        {
          PLAYING_TIME: { signal: 1.0, sufficientEvidence: true },
          CONTRACT: { signal: 1.0, sufficientEvidence: true },
          MANAGEMENT_TRUST: { signal: 1.0, sufficientEvidence: true },
        },
        neutralTraits,
        0,
        ['Thrilled with everything'],
      );
      expect(resMax.morale).toBeGreaterThanOrEqual(0);
      expect(resMax.morale).toBeLessThanOrEqual(100);
      expect(resMax.band).toBe('ECSTATIC');
    });

    it('defaults to neutral 60 (CONTENT) when signals have insufficient evidence', () => {
      const res = calculateMorale(
        {},
        {
          PLAYING_TIME: { signal: 0, sufficientEvidence: false },
          CONTRACT: { signal: 0, sufficientEvidence: false },
        },
        neutralTraits,
        0,
        [],
      );
      expect(res.morale).toBe(60);
      expect(res.band).toBe('CONTENT');
    });
  });

  describe('conflicting promises detection', () => {
    const activePromise: PromiseRecord = {
      id: 'prom-1',
      playerId: 'p1',
      teamId: 'BOS',
      type: 'PLAYING_TIME',
      params: { targetMpg: 32, gamesCount: 20 },
      madeDate: '2026-11-01',
      deadline: '2026-12-15',
      status: 'ACTIVE',
      credibility: 0.8,
      resolvedDate: null,
    };

    it('rejects duplicate active promises of the same type for the same player', () => {
      const check = detectPromiseConflicts([activePromise], {
        playerId: 'p1',
        teamId: 'BOS',
        type: 'PLAYING_TIME',
        params: { targetMpg: 25 },
      });
      expect(check.conflicts).toBe(true);
      expect(check.reason).toContain('already has an active promise');
    });

    it('rejects promises that exceed team 240 regulation minutes budget', () => {
      const teamPromises: PromiseRecord[] = [
        { ...activePromise, id: 'prom-1', playerId: 'p1', params: { targetMpg: 36 } },
        { ...activePromise, id: 'prom-2', playerId: 'p2', params: { targetMpg: 36 } },
        { ...activePromise, id: 'prom-3', playerId: 'p3', params: { targetMpg: 36 } },
        { ...activePromise, id: 'prom-4', playerId: 'p4', params: { targetMpg: 36 } },
        { ...activePromise, id: 'prom-5', playerId: 'p5', params: { targetMpg: 36 } },
        { ...activePromise, id: 'prom-6', playerId: 'p6', params: { targetMpg: 36 } }, // 216 total
      ];

      const checkValid = detectPromiseConflicts(teamPromises, {
        playerId: 'p7',
        teamId: 'BOS',
        type: 'PLAYING_TIME',
        params: { targetMpg: 20 }, // 236 total <= 240
      });
      expect(checkValid.conflicts).toBe(false);

      const checkExceeded = detectPromiseConflicts(teamPromises, {
        playerId: 'p7',
        teamId: 'BOS',
        type: 'PLAYING_TIME',
        params: { targetMpg: 30 }, // 246 total > 240
      });
      expect(checkExceeded.conflicts).toBe(true);
      expect(checkExceeded.reason).toContain('minutes budget exceeded');
    });

    it('rejects starting spot promises beyond 5 players', () => {
      const starterPromises: PromiseRecord[] = ['p1', 'p2', 'p3', 'p4', 'p5'].map((pid, idx) => ({
        id: `start-${idx}`,
        playerId: pid,
        teamId: 'BOS',
        type: 'STARTING_SPOT',
        params: { gamesCount: 20 },
        madeDate: '2026-11-01',
        deadline: null,
        status: 'ACTIVE',
        credibility: 0.8,
        resolvedDate: null,
      }));

      const check6th = detectPromiseConflicts(starterPromises, {
        playerId: 'p6',
        teamId: 'BOS',
        type: 'STARTING_SPOT',
        params: { gamesCount: 20 },
      });
      expect(check6th.conflicts).toBe(true);
      expect(check6th.reason).toContain('Starting spots limit reached');
    });
  });

  describe('deterministic promise evaluation', () => {
    it('evaluates playing time promise as KEPT when minutes threshold reached', () => {
      const p: PromiseRecord = {
        id: 'prom-pt',
        playerId: 'p1',
        teamId: 'BOS',
        type: 'PLAYING_TIME',
        params: { targetMpg: 25, gamesCount: 10 },
        madeDate: '2026-11-01',
        deadline: '2026-12-01',
        status: 'ACTIVE',
        credibility: 0.9,
        resolvedDate: null,
      };

      const res = evaluatePromise(p, { gamesElapsed: 10, actualMpg: 26.5, startsCount: 5, wasTraded: false }, '2026-11-20');
      expect(res.status).toBe('KEPT');
      expect(res.resolved).toBe(true);
      expect(res.trustDelta).toBeGreaterThan(0);
      expect(res.moraleDelta).toBeGreaterThan(0);
    });

    it('evaluates playing time promise as BROKEN when target missed after sample elapsed', () => {
      const p: PromiseRecord = {
        id: 'prom-pt',
        playerId: 'p1',
        teamId: 'BOS',
        type: 'PLAYING_TIME',
        params: { targetMpg: 25, gamesCount: 10 },
        madeDate: '2026-11-01',
        deadline: '2026-12-01',
        status: 'ACTIVE',
        credibility: 0.9,
        resolvedDate: null,
      };

      const res = evaluatePromise(p, { gamesElapsed: 10, actualMpg: 14.2, startsCount: 0, wasTraded: false }, '2026-11-20');
      expect(res.status).toBe('BROKEN');
      expect(res.resolved).toBe(true);
      expect(res.trustDelta).toBeLessThan(0);
      expect(res.moraleDelta).toBeLessThan(0);
    });
  });

  describe('trade request stage evaluation & cooldowns', () => {
    it('escalates from NONE to PRIVATE_GRUMBLING only with sustained low morale or broken promise', () => {
      // 5 days of low morale (< 14) is insufficient evidence
      const noEsc = evaluateTradeRequestStage(null, 35, 5, 5, false, neutralTraits, '2026-11-15');
      expect(noEsc.newStage).toBe('NONE');
      expect(noEsc.changed).toBe(false);

      // 14 days of sustained low morale triggers grumbling
      const sustainedEsc = evaluateTradeRequestStage(null, 35, 14, 14, false, neutralTraits, '2026-11-15');
      expect(sustainedEsc.newStage).toBe('PRIVATE_GRUMBLING');
      expect(sustainedEsc.changed).toBe(true);
      expect(sustainedEsc.reasons.length).toBeGreaterThan(0);

      // A broken promise triggers grumbling immediately
      const brokenPromiseEsc = evaluateTradeRequestStage(null, 45, 1, 1, true, neutralTraits, '2026-11-15');
      expect(brokenPromiseEsc.newStage).toBe('PRIVATE_GRUMBLING');
      expect(brokenPromiseEsc.changed).toBe(true);
    });

    it('respects 7-day cooldown between stage transitions', () => {
      const grumblingRecord = {
        id: 'tr-1',
        playerId: 'p1',
        teamId: 'BOS',
        stage: 'PRIVATE_GRUMBLING' as const,
        stageEnteredDate: '2026-11-10',
        preferredDestinations: [],
        reasons: ['Initial grumbling'],
        resolved: false,
      };

      // Only 3 days in stage: cannot change even if morale is extremely low
      const cooldownBlocked = evaluateTradeRequestStage(grumblingRecord, 20, 3, 20, false, neutralTraits, '2026-11-13');
      expect(cooldownBlocked.changed).toBe(false);
      expect(cooldownBlocked.newStage).toBe('PRIVATE_GRUMBLING');

      // 8 days in stage and morale < 30: escalates to PRIVATE_REQUEST
      const cooldownCleared = evaluateTradeRequestStage(grumblingRecord, 20, 8, 20, false, neutralTraits, '2026-11-18');
      expect(cooldownCleared.changed).toBe(true);
      expect(cooldownCleared.newStage).toBe('PRIVATE_REQUEST');
    });

    it('does not allow leaked stage (>= 3) to de-escalate below stage 2 during the season', () => {
      const leakedRecord = {
        id: 'tr-1',
        playerId: 'p1',
        teamId: 'BOS',
        stage: 'LEAKED' as const,
        stageEnteredDate: '2026-11-01',
        preferredDestinations: [],
        reasons: ['Leaked to press'],
        resolved: false,
      };

      // High morale (80) for 20 days: leaked stage does not drop below 2
      const res = evaluateTradeRequestStage(leakedRecord, 80, 20, 0, false, neutralTraits, '2026-11-21');
      expect(res.newStage).toBe('LEAKED');
      expect(res.changed).toBe(false);
    });
  });
});
