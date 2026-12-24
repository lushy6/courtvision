import { describe, expect, it } from 'vitest';
import { fitNba2kMapping, mapNba2kPlayer, moments, type Nba2kPlayer } from './nba2k.js';

const cohort: Nba2kPlayer[] = Array.from({ length: 100 }, (_, i) => ({
  id: String(i), name: `Player ${i}`, team: 'Boston Harbors', positions: ['PG'],
  overall: 70, attributes: { speed: 30 + i / 2, threePointShot: 30 + i / 2 },
  badges: i >= 50 ? [{ name: 'Deadeye', tier: 'Gold' }] : [],
}));

describe('2K attribute translation', () => {
  it('preserves target moments including skill badge bonuses', () => {
    const mapping = fitNba2kMapping(cohort, { catchShoot3: { mean: 48, sd: 12 } });
    expect(mapping.mapped).toContain('catchShoot3');
    const result = moments(cohort.map(p => mapNba2kPlayer(p, mapping).attributes.catchShoot3!));
    expect(result.mean).toBeCloseTo(48, 0);
    expect(result.sd).toBeCloseTo(12, 0);
  });

  it('keeps direct-column ordering and carries source overall unchanged', () => {
    const mapping = fitNba2kMapping(cohort, { speed: { mean: 50, sd: 10 } });
    const values = cohort.map(p => mapNba2kPlayer(p, mapping));
    expect(values.every((p, i) => i === 0 || p.attributes.speed! >= values[i - 1]!.attributes.speed!)).toBe(true);
    expect(values[0]!.overall).toBe(70);
    expect(values[0]!.attributes.clutch).toBeUndefined();
    expect(values[0]!.attributes.composure).toBeUndefined();
  });

  it('skips invalid target moments rather than emitting NaN', () => {
    const mapping = fitNba2kMapping(cohort, { speed: { mean: NaN, sd: 10 } });
    expect(mapping.mapped).not.toContain('speed');
  });

  it('rejects a small calibration cohort', () => {
    expect(() => fitNba2kMapping(cohort.slice(0, 49), {})).toThrow(/at least 50/);
  });
});
