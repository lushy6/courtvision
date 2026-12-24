import { makeContract, type ContractType, type OptionType, type SigningMechanism } from '@nba/cba';
import type { LeagueFile } from '@nba/league-import';
import { ATTRIBUTE_KEYS } from '@nba/schema';
import { awardLeague } from '../awards/officialAwardHistory.fixture.js';

/**
 * TEST-ONLY checked-in synthetic LeagueFile for the U5/U12/U13/U14 import baseline (1C5b1). Fictional players and
 * uneven integer dollars; no generated league data, no official facts. `profile: 'League'` keeps the exact 30-team
 * 2026 profile (plus the frozen award-winner stubs 1C5a requires); `profile: 'FICTIONAL'` relabels WAS so the
 * automatic baseline does not apply and tests call the internal producer explicitly.
 */
export interface BaselineFixtureContract {
  key: string; yos: number; type: ContractType; mechanism: SigningMechanism; startSeason: number; salaries: number[];
  options?: OptionType[]; signedDate?: string;
}
export const BASELINE_FIXTURE_CONTRACTS: readonly BaselineFixtureContract[] = Object.freeze([
  { key: 'std', yos: 8, type: 'STANDARD', mechanism: 'CAP_ROOM', startSeason: 2026, salaries: [12_345_678], signedDate: '2024-07-08' },
  { key: 'stdbird', yos: 8, type: 'STANDARD', mechanism: 'FULL_BIRD', startSeason: 2026, salaries: [17_654_321], signedDate: '2024-07-09' },
  { key: 'vet', yos: 8, type: 'VETERAN_EXTENSION', mechanism: 'FULL_BIRD', startSeason: 2026, salaries: [21_456_789], signedDate: '2024-08-02' },
  { key: 'vetnodate', yos: 9, type: 'VETERAN_EXTENSION', mechanism: 'FULL_BIRD', startSeason: 2026, salaries: [9_876_543, 10_432_109] },
  { key: 'vetlong', yos: 11, type: 'VETERAN_EXTENSION', mechanism: 'FULL_BIRD', startSeason: 2026, salaries: [40_111_111, 43_222_223, 46_333_337, 49_444_441, 52_555_559], signedDate: '2021-07-15' },
  { key: 'r1', yos: 1, type: 'ROOKIE_SCALE', mechanism: 'ROOKIE_EXCEPTION', startSeason: 2026, salaries: [4_123_457, 4_310_987, 5_876_543], options: ['NONE', 'ROOKIE_TEAM_OPTION', 'ROOKIE_TEAM_OPTION'] },
  { key: 'r2', yos: 2, type: 'ROOKIE_SCALE', mechanism: 'ROOKIE_EXCEPTION', startSeason: 2026, salaries: [3_456_789, 4_567_891], options: ['NONE', 'ROOKIE_TEAM_OPTION'] },
  { key: 'r3', yos: 3, type: 'ROOKIE_SCALE', mechanism: 'ROOKIE_EXCEPTION', startSeason: 2026, salaries: [6_543_211] },
  { key: 'ranom', yos: 3, type: 'ROOKIE_SCALE', mechanism: 'ROOKIE_EXCEPTION', startSeason: 2026, salaries: [2_111_113, 2_222_227, 2_333_339, 2_444_443, 2_555_557, 2_666_671] },
  { key: 'optvet', yos: 7, type: 'STANDARD', mechanism: 'FULL_BIRD', startSeason: 2026, salaries: [15_151_517, 16_262_627], options: ['NONE', 'PLAYER'], signedDate: '2025-07-07' },
  { key: 'mini', yos: 4, type: 'MINIMUM', mechanism: 'MINIMUM', startSeason: 2026, salaries: [2_296_271] },
]);
export const baselinePlayer = (key: string) => `bl-${key}`;
export const baselineContract = (key: string) => `bl-c-${key}`;
export const BASELINE_TEAM = 'BOS';

export function baselineLeague(profile: 'League' | 'FICTIONAL' = 'League'): LeagueFile {
  const league = awardLeague();
  // Fictional uniform ratings: the deterministic willingness model needs an active rating profile.
  const attributes = Object.fromEntries(ATTRIBUTE_KEYS.map((k, i) => [k, { current: 55 + (i % 7), potential: 60 + (i % 5), quality: 'GENERATED' }]));
  for (const c of BASELINE_FIXTURE_CONTRACTS) {
    league.players.push({ id: baselinePlayer(c.key), name: `Baseline ${c.key}`, teamId: BASELINE_TEAM, positions: ['SF'], yos: c.yos, stats: {}, quality: {}, attributes } as unknown as LeagueFile['players'][number]);
    const contract = makeContract({ id: baselineContract(c.key), playerId: baselinePlayer(c.key), teamId: BASELINE_TEAM, mechanism: c.mechanism, type: c.type, startSeason: c.startSeason, salaries: c.salaries, ...(c.options ? { options: c.options } : {}) });
    league.contracts.push({ contract, quality: {}, ...(c.signedDate ? { signedDate: c.signedDate } : {}) } as LeagueFile['contracts'][number]);
  }
  if (profile === 'FICTIONAL') league.teams = league.teams.map(t => t.id === 'WAS' ? { ...t, id: 'TEST_WAS' } : t);
  return league;
}
