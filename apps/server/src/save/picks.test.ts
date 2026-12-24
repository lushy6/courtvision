import type { DraftPick } from '@nba/cba';
import { loadPicks } from '@nba/league-import/picks';
import { describe, expect, it } from 'vitest';
import { fullPickSet, pickToRows, rowsToPick } from './picks.js';

const strip = ({ id, draftYear, round, originalOwnerId, currentOwnerId, protection, ifProtected, frozen }: DraftPick): DraftPick => ({
  id,
  draftYear,
  round,
  originalOwnerId,
  currentOwnerId,
  ...(protection ? { protection } : {}),
  ...(ifProtected ? { ifProtected } : {}),
  ...(frozen ? { frozen } : {}),
});

const roundTrip = (p: DraftPick) => {
  const { pick, protections } = pickToRows(p);
  return rowsToPick({ ...pick, frozenTriggerSeason: pick.frozenTriggerSeason ?? null }, protections as never);
};

describe('pick rows ⇄ cba DraftPick', () => {
  const base = { id: '2027-R1-PHI', draftYear: 2027, round: 1 as const, originalOwnerId: 'PHI', currentOwnerId: 'BKN' };

  it.each<[string, DraftPick]>([
    ['unprotected', base],
    ['top-8, default extinguish', { ...base, protection: { kind: 'TOP_N', n: 8 } }],
    ['explicit extinguish', { ...base, protection: { kind: 'LOTTERY' }, ifProtected: { kind: 'EXTINGUISH' } }],
    ['rolls over unprotected', { ...base, protection: { kind: 'LOTTERY' }, ifProtected: { kind: 'ROLLOVER' } }],
    [
      'rolls twice, then seconds',
      {
        ...base,
        protection: { kind: 'TOP_N', n: 8 },
        ifProtected: {
          kind: 'ROLLOVER',
          protection: { kind: 'TOP_N', n: 8 },
          then: { kind: 'ROLLOVER', protection: { kind: 'TOP_N', n: 6 }, then: { kind: 'CONVERT_TO_SECONDS', draftYears: [2030, 2031] } },
        },
      },
    ],
    ['range', { ...base, protection: { kind: 'RANGE', min: 1, max: 4 } }],
  ])('%s', (_, p) => {
    expect(roundTrip(p)).toEqual(p);
  });

  it('every curated record survives the round trip', () => {
    for (const r of loadPicks().records) expect(roundTrip(strip(r)), r.id).toEqual(strip(r));
  });

  it.skip('fullPickSet fills 30 teams × 7 drafts × 2 rounds and keeps curated owners', () => {
    const { records } = loadPicks();
    const teams = [...new Set(records.map((r) => r.originalOwnerId))];
    const all = fullPickSet(records, ['ATL', 'BKN', 'BOS', 'CHA', 'CHI', 'CLE', 'DAL', 'DEN', 'DET', 'GSW', 'HOU', 'IND', 'LAC', 'LAL', 'MEM', 'MIA', 'MIL', 'MIN', 'NOP', 'NYK', 'OKC', 'ORL', 'PHI', 'PHX', 'POR', 'SAC', 'SAS', 'TOR', 'UTA', 'WAS'], 2027, 2033);
    expect(all).toHaveLength(420);
    expect(teams.length).toBeGreaterThan(20);
    expect(all.find((p) => p.id === '2027-R1-PHX')!.currentOwnerId).toBe('HOU');
    expect(all.find((p) => p.id === '2033-R1-BOS')).toMatchObject({ currentOwnerId: expect.any(String) });
    expect(() => fullPickSet(records, ['ATL'], 2027, 2033)).toThrow(/outside/);
  });
});
