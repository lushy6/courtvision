import { ATTRIBUTE_KEYS } from '@nba/schema';
import { describe, expect, it } from 'vitest';
import { COLLINEAR_PAIRS, DEGRADATION_LIMIT, FORCE_FALLBACK, MEASURED_EXCLUDED, PHYSICAL_EXCLUDED, attributeCoverage } from './coverage.js';

/** Exactly what the BoxScore Lab totals header yields: 11 signals plus stl36, blk36 and rebPct. */
const AVAILABLE = new Set([
  'fg3Pct', 'ftPct', 'tsPct', 'ftRate', 'astPct', 'tovPct', 'usgPct', 'astTov', 'threeShare',
  'mpg', 'gamesShare', 'stl36', 'blk36', 'rebPct',
]);

describe('attributeCoverage', () => {
  const cov = () => attributeCoverage(AVAILABLE);

  it('covers every attribute that has a recipe', () => {
    const c = cov();
    const noRecipe = ATTRIBUTE_KEYS.filter((k) => !c.has(k));
    expect([...noRecipe].sort()).toEqual(['clutch', 'composure', 'consistency']);
  });

  it('partitions the 29 recipe attributes as 11 derived, 9 fallback, 9 excluded', () => {
    // Was 14/9/6. The three MEASURED_EXCLUDED attributes moved from derived to excluded once their
    // CSV values were measured against the BBRef stat each recipe names and found to be worse.
    const v = [...cov().values()];
    expect(v.filter((x) => x.status === 'DERIVED')).toHaveLength(11);
    expect(v.filter((x) => x.status === 'FALLBACK')).toHaveLength(9);
    expect(v.filter((x) => x.status === 'EXCLUDED')).toHaveLength(9);
    expect(v).toHaveLength(29);
  });

  it('excludes the three attributes the CSV was measured to make worse', () => {
    const c = cov();
    expect([...MEASURED_EXCLUDED].sort()).toEqual(['defRebounding', 'offRebounding', 'rimProtection']);
    for (const k of MEASURED_EXCLUDED) expect(c.get(k)!.status, k).toBe('EXCLUDED');
  });

  it('keeps the two exclusion reasons separate', () => {
    // PHYSICAL_EXCLUDED is an a-priori judgement that the CSV adds nothing to a size-driven estimate.
    // MEASURED_EXCLUDED is a measurement that the CSV actively degrades the value. Collapsing them
    // would lose the distinction between "never worth reading" and "read, and found wanting".
    for (const k of MEASURED_EXCLUDED) expect(PHYSICAL_EXCLUDED.has(k), k).toBe(false);
    for (const k of PHYSICAL_EXCLUDED) expect(MEASURED_EXCLUDED.has(k), k).toBe(false);
  });

  it('marks fully supported attributes DERIVED with no lost weight', () => {
    const c = cov();
    for (const k of ['freeThrow', 'playmaking', 'ballSecurity', 'stamina', 'durability'] as const) {
      expect(c.get(k), k).toMatchObject({ lostWeight: 0, status: 'DERIVED' });
    }
  });

  it('falls back attributes losing more than half their recipe weight', () => {
    const c = cov();
    for (const k of ['rimFinishing', 'midRange', 'foulDiscipline', 'postScoring', 'vertical', 'offBallMovement', 'interiorDefense'] as const) {
      expect(c.get(k)!.status, k).toBe('FALLBACK');
      expect(c.get(k)!.lostWeight, k).toBeGreaterThan(DEGRADATION_LIMIT);
    }
  });

  it('records which signals each fallen-back attribute lost', () => {
    expect([...cov().get('foulDiscipline')!.missing].sort()).toEqual(['pf36', 'shootingFouls36']);
    // Both of foulDiscipline's terms carry NEGATIVE weights (-0.7, -0.3). Lost weight is a magnitude,
    // so losing both is 1.0, not -1.0. This assertion is what pins the sign convention.
    expect(cov().get('foulDiscipline')!.lostWeight).toBeCloseTo(1, 9);
  });

  it('forces the two exactly-50% attributes to fall back (spec default A2)', () => {
    const c = cov();
    for (const k of ['foulDrawing', 'helpIQ'] as const) {
      expect(c.get(k)!.lostWeight, k).toBeCloseTo(0.5, 9);
      expect(c.get(k)!.status, k).toBe('FALLBACK');
      expect(FORCE_FALLBACK.has(k), k).toBe(true);
    }
  });

  it('excludes the six physically dominated attributes even though their recipes survive', () => {
    const c = cov();
    for (const k of ['speed', 'acceleration', 'lateralQuickness', 'strength', 'screenSetting', 'perimeterContest'] as const) {
      expect(c.get(k)!.status, k).toBe('EXCLUDED');
      expect(PHYSICAL_EXCLUDED.has(k), k).toBe(true);
      // Each would otherwise pass the 50% rule, which is exactly why the set is needed.
      expect(c.get(k)!.lostWeight, k).toBeLessThanOrEqual(DEGRADATION_LIMIT);
    }
  });

  it('keeps attributes that lose less than half, including the collinear pair members', () => {
    const c = cov();
    for (const k of ['catchShoot3', 'pullUp3', 'ballHandling', 'shotIQ', 'basketballIQ', 'stealDeflection'] as const) {
      expect(c.get(k)!.status, k).toBe('DERIVED');
    }
  });

  it('declares both collinear pairs', () => {
    expect(COLLINEAR_PAIRS).toEqual([['catchShoot3', 'pullUp3'], ['offRebounding', 'defRebounding']]);
  });

  it('still resolves the rebounding pair through rebPct, so the exclusion reads as a choice', () => {
    // The substitution is kept on purpose even though both members are now EXCLUDED. It is what makes
    // lostWeight 0 and missing empty, which is how a reader of the manifest can tell these attributes
    // were excluded by DECISION rather than because the file lacked a column. Deleting the
    // substitution would report them identically to a genuinely absent signal.
    const c = cov();
    expect(c.get('offRebounding')).toMatchObject({ lostWeight: 0, missing: [], status: 'EXCLUDED' });
    expect(c.get('defRebounding')).toMatchObject({ lostWeight: 0, missing: [], status: 'EXCLUDED' });
  });

  it('does NOT let rebPct substitute outside the pair', () => {
    // vertical wants orbPct as an athleticism proxy; combined rebound rate is a size proxy instead.
    const c = cov();
    expect(c.get('vertical')!.missing).toContain('orbPct');
    expect(c.get('vertical')!.lostWeight).toBeCloseTo(0.7, 9);
  });

  it('charges the rebounding pair full loss when even the substitute is missing', () => {
    // Exclusion is checked before the degradation rule, so the status stays EXCLUDED either way. What
    // changes is the reported loss, and that is the part a reviewer reads: without rebPct these two
    // have nothing at all to derive from, which the manifest must still say.
    const without = new Set([...AVAILABLE].filter((s) => s !== 'rebPct'));
    const c = attributeCoverage(without);
    expect(c.get('offRebounding')).toMatchObject({ lostWeight: 1, missing: ['orbPct'], status: 'EXCLUDED' });
    expect(c.get('defRebounding')).toMatchObject({ lostWeight: 1, missing: ['drbPct'], status: 'EXCLUDED' });
  });

  it('never re-weights surviving terms to fill a gap', () => {
    // Coverage reports loss; it must not rescale. ballHandling loses selfCreated2 (0.35) and keeps 0.65.
    expect(cov().get('ballHandling')!.lostWeight).toBeCloseTo(0.35, 9);
  });
});
