import { describe, expect, it } from 'vitest';
import { medianRange, parseBenchmarkArgs } from './benchmark-advance.js';
const required = ['--fixture', 'fixture.sqlite', '--json-out', 'report.json'];
describe('benchmark arguments', () => {
  it('defaults to five seven-day runs', () => expect(parseBenchmarkArgs(required)).toMatchObject({ runs: 5, days: 7, seed: undefined }));
  it('accepts seed zero and paired refs', () => expect(parseBenchmarkArgs([...required, '--seed', '0', '--days', '1', '--runs', '6', '--compare-ref', 'abc'])).toMatchObject({ seed: 0, days: 1, runs: 6, 'compare-ref': 'abc' }));
  it.each(['0', '-1', '1.5', 'NaN', '101'])('rejects invalid runs %s', runs => expect(() => parseBenchmarkArgs([...required, '--runs', runs])).toThrow());
  it('rejects missing inputs, unknown flags and conflicting routes', () => {
    expect(() => parseBenchmarkArgs([])).toThrow();
    expect(() => parseBenchmarkArgs([...required, '--unknown'])).toThrow();
    expect(() => parseBenchmarkArgs([...required, '--offseason', '--rollover'])).toThrow();
  });
});
describe('median and range', () => {
  it('sorts odd samples without mutation', () => {
    const samples = [9, 2, 5, 1, 6];
    expect(medianRange(samples)).toEqual({ median: 5, min: 1, max: 9 });
    expect(samples).toEqual([9, 2, 5, 1, 6]);
  });
  it('averages even middle samples and handles singletons', () => {
    expect(medianRange([9, 1, 5, 3])).toEqual({ median: 4, min: 1, max: 9 });
    expect(medianRange([2])).toEqual({ median: 2, min: 2, max: 2 });
  });
  it('rejects empty or nonfinite samples', () => {
    expect(() => medianRange([])).toThrow(); expect(() => medianRange([NaN])).toThrow();
  });
});
