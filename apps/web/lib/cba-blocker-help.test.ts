import { describe, expect, it } from 'vitest';
import { cbaBlockerHelp } from './cba-blocker-help';

describe('CBA decision explanations', () => {
  it.each([
    ['SALARY_MATCH_FAIL', 'Incoming 11000003 exceeds the allowed 10000000 for outgoing 5000000', '$1,000,003'],
    ['APRON1_OVER_100_PCT', 'Above the 1st apron after the trade: may take back at most 5000000 (taking 10000000)', '$5,000,000'],
    ['HARD_CAP_EXCEEDED', 'Team salary 200100000 would exceed its APRON1 hard cap (200000000)', '$100,000'],
    ['NO_CAP_ROOM', 'Team salary would be 151000000, above the cap of 150000000', '$1,000,000'],
    ['BELOW_MINIMUM', 'Year-1 salary 1200000 is below the 3-YOS minimum 1800000', '$600,000'],
    ['ABOVE_BIRD_LIMIT', 'EARLY_BIRD allows at most 8000000 in year 1 (offered 8100000)', '$100,000'],
    ['EXCEEDS_EXCEPTION', 'NT_MLE has 5000000 usable now (offered 5500000)', '$500,000'],
  ])('reports an exact gap for %s', (code, detail, amount) => {
    expect(cbaBlockerHelp({ code, detail })).toContain(amount);
  });
  it('does not infer money from an unavailable salary basis or an unrelated cap check', () => {
    expect(cbaBlockerHelp({ code: 'SALARY_MATCH_FAIL', detail: 'Missing prior salary evidence' })).toBeNull();
    expect(cbaBlockerHelp({ code: 'NO_CAP_ROOM', detail: 'Cap room reserved for a signed offer sheet must remain available until the matching decision.' })).toBeNull();
  });
});
