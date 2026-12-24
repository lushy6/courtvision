import { describe, expect, it } from 'vitest';
import { createSequencer, crossedLines, parseSalaryInput, raiseSchedule, stepSalary, stepperDirection } from './negotiation';

describe('negotiation editor helpers', () => {
  it('steps first-year salary on a $0.25M grid and snaps typed amounts', () => {
    expect(stepSalary(10_000_000, 1, 1_000_000, 50_000_000)).toBe(10_250_000);
    expect(stepSalary(10_100_000, 1, 1_000_000, 50_000_000)).toBe(10_250_000);
    expect(stepSalary(10_100_000, -1, 1_000_000, 50_000_000)).toBe(10_000_000);
    expect(stepSalary(1_000_000, -1, 1_000_000, 50_000_000)).toBe(1_000_000);
  });
  it('reads exact salary as millions or dollars', () => {
    expect(parseSalaryInput('12.5')).toBe(12_500_000);
    expect(parseSalaryInput('12.5M')).toBe(12_500_000);
    expect(parseSalaryInput('$12,345,678')).toBe(12_345_678);
    expect(parseSalaryInput('abc')).toBeNull();
    expect(parseSalaryInput('0')).toBeNull();
  });
  it('raises off the first-year salary without compounding', () => {
    expect(raiseSchedule(10_000_000, 3, 800)).toEqual([10_000_000, 10_800_000, 11_600_000]);
  });
  it('maps only arrow keys', () => {
    expect([stepperDirection('ArrowLeft'), stepperDirection('ArrowUp'), stepperDirection('a')]).toEqual([-1, 1, 0]);
  });
  it('drops stale responses after a newer request or an edit', () => {
    const seq = createSequencer();
    const a = seq.next(), b = seq.next();
    expect([seq.isCurrent(a), seq.isCurrent(b)]).toEqual([false, true]);
    seq.invalidate();
    expect(seq.isCurrent(b)).toBe(false);
  });
  it('flags cap and apron crossings in both directions', () => {
    const lines = [{ key: 'cap', label: 'Cap', amount: 100 }, { key: 'a1', label: 'First apron', amount: 150 }];
    expect(crossedLines(lines, 90, 160).map(c => c.line.key)).toEqual(['cap', 'a1']);
    expect(crossedLines(lines, 160, 140)).toEqual([{ line: lines[1], direction: 'UNDER' }]);
  });
});
