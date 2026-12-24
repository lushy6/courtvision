import { describe, expect, it } from 'vitest';
import { requireActiveListLeague } from './activeListsTestGate.js';

describe('Task 4A league fixture gate', () => {
  it('fails loudly when CI requires the missing league', () => {
    expect(() => requireActiveListLeague(false, '1')).toThrow('data/league-2026-27.json when NBA_REQUIRE_LEAGUE=1');
  });
  it('permits a local missing-fixture skip when the gate is not required', () => {
    expect(() => requireActiveListLeague(false, '0')).not.toThrow();
  });
  it('permits the required integration run with the real league available', () => {
    expect(() => requireActiveListLeague(true, '1')).not.toThrow();
  });
});
