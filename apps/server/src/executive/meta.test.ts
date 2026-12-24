import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { ExecutiveStore } from './store.js';
import { registerExecutiveRoutes } from './routes.js';
import { ACADEMY_LESSONS, LESSON_XP, executiveLevel, parseIdentity } from './meta.js';

describe('executive meta-progression', () => {
  it('levels follow the triangular XP curve', () => {
    expect(executiveLevel(0).level).toBe(1);
    expect(executiveLevel(249).level).toBe(1);
    expect(executiveLevel(250).level).toBe(2);
    expect(executiveLevel(750).level).toBe(3);
    expect(executiveLevel(750).title).toBe('Assistant GM');
  });
  it('validates identity payloads', () => {
    expect(parseIdentity({ name: '  Sam   Presti ', avatar: { kind: 'PRESET', preset: 'crown' }, colorTeamId: 'OKC', favoriteTeamId: null, style: 'MONEYBALL' }).name).toBe('Sam Presti');
    expect(() => parseIdentity({ name: '', avatar: { kind: 'INITIALS' }, style: 'ANALYTICS' })).toThrow();
    expect(() => parseIdentity({ name: 'X', avatar: { kind: 'UPLOAD', url: 'x' }, style: 'ANALYTICS' })).toThrow();
    expect(() => parseIdentity({ name: 'X', avatar: { kind: 'INITIALS' }, colorTeamId: 'okc', style: 'ANALYTICS' })).toThrow();
  });
  it('lessons count once, award XP and unlock Academy Graduate', () => {
    const store = new ExecutiveStore(':memory:');
    try {
      expect(store.view().identitySet).toBe(false);
      expect(store.completeLesson('salary-cap').completed).toBe(true);
      expect(store.completeLesson('salary-cap').completed).toBe(false);
      expect(store.view().level.xp).toBe(LESSON_XP);
      expect(() => store.completeLesson('nope')).toThrow();
      let unlocked: string[] = [];
      for (const id of ACADEMY_LESSONS) unlocked = unlocked.concat(store.completeLesson(id).unlocked);
      expect(unlocked).toEqual(['academy_graduate']);
      expect(store.view().academy.completed).toHaveLength(ACADEMY_LESSONS.length);
      // Bronze tier XP is added on top of lesson XP.
      expect(store.view().level.xp).toBe(ACADEMY_LESSONS.length * LESSON_XP + 100);
    } finally { store.close(); }
  });
  it('identity, onboarding flag and academy survive export/restore and reset clears them', () => {
    const store = new ExecutiveStore(':memory:');
    try {
      store.setIdentity({ name: 'Ann', avatar: { kind: 'INITIALS' }, colorTeamId: null, favoriteTeamId: 'BOS', style: 'OLD_SCHOOL' });
      store.markOnboardingSeen(); store.completeLesson('draft');
      const exported = store.export();
      const other = new ExecutiveStore(':memory:');
      try {
        const v = other.restore(exported, 'RESTORE EXECUTIVE PROFILE');
        expect(v.identity.name).toBe('Ann'); expect(v.hasSeenOnboardingPrompt).toBe(true); expect(v.academy.completed).toEqual(['draft']);
      } finally { other.close(); }
      const v = store.reset('RESET EXECUTIVE PROFILE');
      expect(v.identitySet).toBe(false); expect(v.hasSeenOnboardingPrompt).toBe(false); expect(v.academy.completed).toEqual([]);
    } finally { store.close(); }
  });
  it('routes validate and persist meta', async () => {
    const app = Fastify(); registerExecutiveRoutes(app, { path: ':memory:', currentSave: () => null });
    try {
      expect((await app.inject({ method: 'PUT', url: '/api/executive/identity', payload: { name: '<b>', avatar: { kind: 'INITIALS' }, style: 'ANALYTICS' } })).statusCode).toBe(400);
      const ok = await app.inject({ method: 'PUT', url: '/api/executive/identity', payload: { name: 'Ann', avatar: { kind: 'INITIALS' }, style: 'ANALYTICS' } });
      expect(ok.json().identity.name).toBe('Ann');
      expect((await app.inject({ method: 'POST', url: '/api/executive/onboarding-seen' })).json().hasSeenOnboardingPrompt).toBe(true);
      expect((await app.inject({ method: 'POST', url: '/api/executive/academy/bogus/complete' })).statusCode).toBe(400);
      expect((await app.inject({ method: 'POST', url: '/api/executive/academy/trades/complete' })).json().completed).toBe(true);
    } finally { await app.close(); }
  });
});
