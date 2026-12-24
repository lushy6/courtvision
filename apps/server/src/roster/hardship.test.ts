import { describe, expect, it } from 'vitest';
import { evaluateHardship, hardshipWindow } from './hardship.js';

const open = { open: true, reason: null };
const hurt = (id: string, over: Partial<{ slotType: string; status: string; dateOccurred: string; expectedReturn: string | null }> = {}) => ({
  playerId: id, injuryId: `inj-${id}`, status: 'Out (ankle)', slotType: 'STANDARD', dateOccurred: '2026-11-01', expectedReturn: '2026-12-15', ...over,
});
/** Receipts for team games on the given dates; `out` players cannot play in every one. */
const receipts = (dates: string[], out: string[]) => dates.map((date) => ({ date, designations: out.map((playerId) => ({ playerId, canPlay: false })) }));
const games = ['2026-11-03', '2026-11-05', '2026-11-07'];

describe('injury hardship eligibility (By-Laws §6.08 model)', () => {
  it('grants one slot when a fourth non-two-way player has missed three straight games and stays out', () => {
    const r = evaluateHardship({ teamId: 'BOS', date: '2026-11-08', window: open, occupied: 0, reserved: 0,
      injured: ['a', 'b', 'c', 'd'].map((id) => hurt(id)), receipts: receipts(games, ['a', 'b', 'c', 'd']) });
    expect(r).toMatchObject({ qualifying: 4, grantsAvailable: 1 });
    expect(r.players.every((p) => p.missedGames === 3 && p.qualifies)).toBe(true);
  });

  it('is ineligible with three qualifying players, a two-way fourth, a short absence, or an expected return by the signing date', () => {
    const base = { teamId: 'BOS', date: '2026-11-08', window: open, occupied: 0, reserved: 0 };
    const r = evaluateHardship({ ...base,
      injured: [hurt('a'), hurt('b'), hurt('c'), hurt('tw', { slotType: 'TWO_WAY' }), hurt('late', { dateOccurred: '2026-11-06' }), hurt('back', { expectedReturn: '2026-11-08' })],
      receipts: [...receipts(games.slice(0, 2), ['a', 'b', 'c', 'tw', 'back']), { date: '2026-11-07', designations: ['a', 'b', 'c', 'tw', 'late', 'back'].map((playerId) => ({ playerId, canPlay: false })) }] });
    expect(r).toMatchObject({ qualifying: 3, grantsAvailable: 0 });
    const reason = (id: string) => r.players.find((p) => p.playerId === id)!.reasons.join(' ');
    expect(reason('tw')).toMatch(/Two-way/);
    expect(reason('late')).toMatch(/Missed 1 of 3/);
    expect(reason('back')).toMatch(/Expected back/);
  });

  it('stops the absence run at a game the player could play (overlapping injuries do not chain)', () => {
    const r = evaluateHardship({ teamId: 'BOS', date: '2026-11-08', window: open, occupied: 0, reserved: 0, injured: [hurt('a')],
      receipts: [{ date: '2026-11-03', designations: [{ playerId: 'a', canPlay: false }] }, { date: '2026-11-05', designations: [{ playerId: 'a', canPlay: true }] },
        { date: '2026-11-07', designations: [{ playerId: 'a', canPlay: false }] }] });
    expect(r.players[0]!.missedGames).toBe(1);
  });

  it('nets grants against occupied and reserved slots, and none outside the regular season', () => {
    const six = ['a', 'b', 'c', 'd', 'e', 'f'];
    const args = { teamId: 'BOS', date: '2026-11-08', injured: six.map((id) => hurt(id)), receipts: receipts(games, six) };
    expect(evaluateHardship({ ...args, window: open, occupied: 0, reserved: 0 }).grantsAvailable).toBe(3);
    expect(evaluateHardship({ ...args, window: open, occupied: 1, reserved: 1 }).grantsAvailable).toBe(1);
    expect(evaluateHardship({ ...args, window: { open: false, reason: 'closed' }, occupied: 0, reserved: 0 }).grantsAvailable).toBe(0);
    expect(hardshipWindow('2026-10-01').open).toBe(false);
    expect(hardshipWindow('2026-11-08').open).toBe(true);
  });
});
