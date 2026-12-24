import { expect, it } from 'vitest';
import { extensionBlockerSummary, friendlyExtensionReasons } from './extension-entry';

it('names missing cap seasons in the short notice while leaving full eligibility wording available', () => {
  expect(extensionBlockerSummary('Fixed-dollar terms need saved salary-cap figures for every year of the deal; 2028–29, 2029–30 are not saved yet. A percentage-of-cap rookie extension is available instead.')).toBe('Salary cap figures are unavailable for 2028–29, 2029–30.');
  expect(extensionBlockerSummary('It is outside the extension signing window.')).toBe('It is outside the extension signing window.');
});

it('turns extension engine blockers into plain sentences and merges per-season cap gaps', () => {
  expect(friendlyExtensionReasons([
    'Initial four-season Rookie Scale Contract must enter its exercised fourth option year',
    'Execution must be within the official 12:01pm ET opening and 6pm ET closing instants',
    'Owner policy forbids team payroll from exceeding $209.0M.',
    'Saved financial authority for 2027 is MISSING; current-season thresholds cannot substitute',
    'Saved financial authority for 2028 is MISSING; current-season thresholds cannot substitute',
  ])).toEqual([
    'Rookie-scale extensions open once his fourth-year team option is exercised and that season begins.',
    'It is outside the extension signing window. Check the dates above.',
    "Your owner won't approve a payroll above $209.0M.",
    "The league hasn't set salary-cap figures for 2027–28, 2028–29 yet, so a deal covering those seasons can't be checked.",
  ]);
});
