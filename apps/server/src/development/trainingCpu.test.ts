import { describe, expect, it } from 'vitest';
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';
import type { AttrValues } from '@nba/dev';
import { autoCpuTrainingPlans } from './training.js';

const attributes = (): AttrValues => Object.fromEntries(ATTRIBUTE_KEYS.map(k => [k, 50])) as AttrValues;
function candidate(id: string, teamId = 'CPU', age: number | null = 21) {
  const current = attributes(), potential = attributes();
  for (const k of ATTRIBUTE_KEYS) potential[k] = 90;
  current.rimProtection = 85; current.interiorDefense = 85; current.helpIQ = 80;
  return { id, teamId, age, current, potential };
}
describe('CPU prospect training parity', () => {
  it('assigns at most five known-age prospects per CPU team to an archetype-matched program', () => {
    const players = [...Array.from({ length: 8 }, (_, i) => candidate(`p${i}`)), candidate('user', 'USER'), candidate('old', 'CPU', 24), candidate('unknown', 'CPU', null)];
    const plan = autoCpuTrainingPlans(players, 'USER');
    expect(plan.size).toBe(5);
    expect([...plan.values()].every(p => p.teamId === 'CPU' && p.program === 'RIM_PROTECTION')).toBe(true);
    expect([...autoCpuTrainingPlans([...players].reverse(), 'USER')]).toEqual([...plan]);
  });
  it('retains an owned eligible cohort and releases traded, aged-out or capped prospects', () => {
    const players = [candidate('a'), candidate('b'), candidate('c', 'USER'), candidate('d', 'CPU', 24)];
    const previous = new Map([['b', { teamId: 'CPU', program: 'CATCH_SHOOT_3' as const, since: '2026-11-01' }], ['c', { teamId: 'CPU', program: 'POST_SCORING' as const, since: '2026-11-01' }]]);
    const plan = autoCpuTrainingPlans(players, 'USER', previous);
    expect(plan.get('b')?.program).toBe('CATCH_SHOOT_3');
    expect(plan.has('c')).toBe(false); expect(plan.has('d')).toBe(false);
    const capped = candidate('capped'); capped.potential = { ...capped.current };
    expect(autoCpuTrainingPlans([capped], null).size).toBe(0);
  });
});
