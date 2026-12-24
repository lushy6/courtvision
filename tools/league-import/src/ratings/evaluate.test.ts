import { describe, expect, it } from 'vitest';
import { BAND_EXEMPTIONS, BANDS, checkBands, evaluateAttribute, spearman, tiedShare } from './evaluate.js';

describe('spearman', () => {
  it('is 1 for a perfectly monotonic relationship', () => {
    expect(spearman([1, 2, 3, 4], [10, 20, 30, 40])).toBeCloseTo(1, 9);
  });

  it('is -1 for a perfectly reversed relationship', () => {
    expect(spearman([1, 2, 3, 4], [40, 30, 20, 10])).toBeCloseTo(-1, 9);
  });

  it('handles ties through averaged ranks, not the no-ties shortcut', () => {
    // Ranks are [1.5, 1.5, 3] and [1, 2.5, 2.5]. Pearson over midranks gives cov 0.75 / 1.5 = 0.5.
    // The 1 - 6*sum(d^2)/(n(n^2-1)) shortcut, valid only without ties, gives 1 - 9/24 = 0.625.
    // Asserting 0.5 is what distinguishes the correct general definition from the shortcut.
    expect(spearman([1, 1, 2], [1, 2, 2])).toBeCloseTo(0.5, 9);
    expect(spearman([1, 1, 3], [5, 5, 9])).toBeCloseTo(1, 9);
  });

  it('returns 0 for an input with no rank variance, so a collapsed attribute fails the band', () => {
    // Not NaN: every comparison against NaN is false, which would also fail the band, but 0 says
    // "no rank information" explicitly and is the value the floor is checked against.
    expect(spearman([5, 5, 5], [1, 2, 3])).toBe(0);
    expect(spearman([1, 2, 3], [5, 5, 5])).toBe(0);
  });

  it('rejects mismatched lengths', () => {
    expect(() => spearman([1, 2], [1])).toThrow(/same length/i);
  });
});

describe('evaluateAttribute', () => {
  it('reports mean, sd, mean absolute change, clamp share and rank correlation', () => {
    const before = [40, 45, 50, 55, 60];
    const after = [42, 46, 50, 54, 58];
    const e = evaluateAttribute({ before, after });
    expect(e.mean).toBeCloseTo(50, 9);
    // Population sd (divisor n). after = [42,46,50,54,58]: deviations -8/-4/0/4/8, sum of squares 160,
    // 160 / 5 = 32, sd = sqrt(32) = 5.656854...
    expect(e.sd).toBeCloseTo(Math.sqrt(32), 6);
    expect(e.meanAbsChange).toBeCloseTo(1.2, 9); // (2 + 1 + 0 + 1 + 2) / 5
    expect(e.spearman).toBeCloseTo(1, 9);
    expect(e.clampShare).toBe(0);
  });

  it('counts both clamp boundaries', () => {
    const e = evaluateAttribute({ before: [50, 50, 50, 50], after: [1, 99, 50, 50] });
    expect(e.clampShare).toBeCloseTo(0.5, 9);
  });

  it('records the cohort it measured and the tie load it measured over', () => {
    const e = evaluateAttribute({ before: [40, 45, 50, 55], after: [50, 50, 50, 60] });
    expect(e.cohortSize).toBe(4);
    // Three of four share the value 50; the lone 60 is not tied.
    expect(e.tiedShare).toBeCloseTo(0.75, 9);
  });

  it('refuses an empty cohort instead of returning NaN metrics', () => {
    expect(() => evaluateAttribute({ before: [], after: [] })).toThrow(/non-empty cohort/i);
  });

  it('refuses a non-finite value and names which side and index it found', () => {
    // THE reason this throws rather than reporting: mean/sd/meanAbsChange would be NaN and fail their
    // bands, but spearman() stays finite over NaN input, so a caller reading the correlation alone
    // would see a passing number computed over nothing.
    expect(() => evaluateAttribute({ before: [50, NaN], after: [50, 51] })).toThrow(/before\[1\] is NaN/);
    expect(() => evaluateAttribute({ before: [50, 51], after: [50, Infinity] })).toThrow(/after\[1\] is Infinity/);
  });

  it('confirms spearman alone would NOT have caught a non-finite cohort', () => {
    // Pins the hazard the throw exists for. If this ever starts returning NaN, the guard above is
    // belt-and-braces rather than load-bearing, and this test says so out loud.
    expect(Number.isFinite(spearman([1, NaN, 3], [1, 2, 3]))).toBe(true);
  });
});

describe('tiedShare', () => {
  it('counts every member of a tie group, not the groups', () => {
    expect(tiedShare([1, 1, 2, 3])).toBeCloseTo(0.5, 9);
    expect(tiedShare([1, 2, 3, 4])).toBe(0);
    expect(tiedShare([7, 7, 7])).toBe(1);
  });
});

describe('checkBands', () => {
  const ok = { mean: 50, sd: 15, meanAbsChange: 3, clampShare: 0.01, spearman: 0.9, cohortSize: 300, tiedShare: 0.1 };

  it('passes a healthy attribute on every band', () => {
    expect(checkBands(ok).every((b) => b.pass)).toBe(true);
  });

  it('fails a shifted mean', () => {
    const r = checkBands({ ...ok, mean: 57 }).find((b) => b.metric === 'mean')!;
    expect(r.pass).toBe(false);
  });

  it('fails a collapsed spread', () => {
    expect(checkBands({ ...ok, sd: 9 }).find((b) => b.metric === 'sd')!.pass).toBe(false);
  });

  it('fails a wholesale re-ordering at the 0.70 floor', () => {
    expect(checkBands({ ...ok, spearman: 0.5 }).find((b) => b.metric === 'spearman')!.pass).toBe(false);
    expect(checkBands({ ...ok, spearman: 0.71 }).find((b) => b.metric === 'spearman')!.pass).toBe(true);
  });

  it('fails excessive movement at the 8-point ceiling', () => {
    expect(checkBands({ ...ok, meanAbsChange: 9 }).find((b) => b.metric === 'meanAbsChange')!.pass).toBe(false);
  });

  it('fails a pile-up on the clamp boundaries', () => {
    expect(checkBands({ ...ok, clampShare: 0.08 }).find((b) => b.metric === 'clampShare')!.pass).toBe(false);
  });

  it('treats a value exactly on a threshold as a pass', () => {
    // Inclusive boundaries are the intended semantics: 0.70 Spearman and 8 points of mean absolute
    // change are the limits of ACCEPTABLE, not the first failing values.
    const at = checkBands({ ...ok, spearman: 0.7, meanAbsChange: 8 });
    expect(at.find((b) => b.metric === 'spearman')!.pass).toBe(true);
    expect(at.find((b) => b.metric === 'meanAbsChange')!.pass).toBe(true);
  });

  it('declares the spec default A6 values', () => {
    expect(BANDS.find((b) => b.metric === 'spearman')!.min).toBe(0.7);
    expect(BANDS.find((b) => b.metric === 'meanAbsChange')!.max).toBe(8);
  });
});

describe('band exemptions', () => {
  const ok = { mean: 50, sd: 15, meanAbsChange: 3, clampShare: 0.01, spearman: 0.9, cohortSize: 300, tiedShare: 0.1 };

  it('declares the shotIQ exemption with its measurement', () => {
    const ex = BAND_EXEMPTIONS['shotIQ'];
    expect(ex).toHaveLength(1);
    expect(ex![0]).toMatchObject({ metric: 'meanAbsChange', max: 9 });
    // The reason is load-bearing, not decoration: it is the only record of why the gate was relaxed.
    expect(ex![0]!.reason).toMatch(/0\.857.*0\.934/);
  });

  it('is the only exemption, so nothing else was quietly relaxed', () => {
    expect(Object.keys(BAND_EXEMPTIONS)).toEqual(['shotIQ']);
  });

  it('admits the real shotIQ measurement that the 8-point ceiling rejects', () => {
    const measured = { ...ok, meanAbsChange: 8.182 };
    expect(checkBands(measured).find((b) => b.metric === 'meanAbsChange')!.pass).toBe(false);
    const exempt = checkBands(measured, BAND_EXEMPTIONS['shotIQ']).find((b) => b.metric === 'meanAbsChange')!;
    expect(exempt.pass).toBe(true);
    // Flagged as exempt so the gate can announce it; a silent pass is how a one-off becomes permanent.
    expect(exempt.exempt).toBe(BAND_EXEMPTIONS['shotIQ']![0]);
  });

  it('still fails a value beyond even the raised ceiling', () => {
    // The exemption raises the limit, it does not remove it. offRebounding's 10.847 stays a failure.
    const r = checkBands({ ...ok, meanAbsChange: 10.847 }, BAND_EXEMPTIONS['shotIQ']);
    expect(r.find((b) => b.metric === 'meanAbsChange')!.pass).toBe(false);
  });

  it('leaves every band it does not name alone', () => {
    const r = checkBands({ ...ok, spearman: 0.5 }, BAND_EXEMPTIONS['shotIQ']);
    expect(r.find((b) => b.metric === 'spearman')!.pass).toBe(false);
    expect(r.find((b) => b.metric === 'spearman')!.exempt).toBeUndefined();
  });

  it('refuses an exemption that would TIGHTEN a ceiling', () => {
    // An exemption is a relaxation with evidence. Letting one tighten would mean the gate reported a
    // band it was not applying, which is worse than either limit on its own.
    expect(() => checkBands(ok, [{ metric: 'meanAbsChange', max: 5, reason: 'x' }])).toThrow(/must raise the 8 ceiling/);
  });

  it('refuses an exemption that would TIGHTEN a floor', () => {
    expect(() => checkBands(ok, [{ metric: 'spearman', min: 0.8, reason: 'x' }])).toThrow(/must lower the 0\.7 floor/);
  });

  it('refuses to exempt the absolute mean and sd bands at all', () => {
    // Retained as hard fail-closed checks by explicit ruling, so there is no exemption path for them.
    expect(() => checkBands(ok, [{ metric: 'mean', max: 99, reason: 'x' }])).toThrow(/not supported/);
    expect(() => checkBands(ok, [{ metric: 'sd', max: 99, reason: 'x' }])).toThrow(/not supported/);
  });

  it('refuses a ceiling exemption that supplies no ceiling', () => {
    expect(() => checkBands(ok, [{ metric: 'meanAbsChange', min: 1, reason: 'x' }])).toThrow(/must raise/);
  });
});
