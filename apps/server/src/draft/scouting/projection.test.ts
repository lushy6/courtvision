import { afterEach, describe, expect, it } from 'vitest';
import { person, player, playerAttributes, rosterSlot, type SaveHandle } from '@nba/schema';
import { ATTRIBUTE_KEYS, POSITIONS } from '@nba/schema/enums';
import { cleanup, fixture, USER } from '../testFixture.js';
import { comparisons, profileSimilarity, projectedTier, tierCuts, tierFor, type CompCandidate } from './projection.js';
import { runScoutingPass, scoutingView } from './service.js';
import type { GroupEstimates } from './evidence.js';

afterEach(cleanup);

const est = (v: Record<string, number>, sd = 4) => Object.fromEntries(Object.entries(v).map(([g, mean]) => [g, { mean, sd }])) as unknown as GroupEstimates;
const groups = (s: number, f: number, p: number, d: number, r: number, a: number, i: number) =>
  ({ SHOOTING: s, FINISHING: f, PLAYMAKING: p, DEFENSE: d, REBOUNDING: r, ATHLETICISM: a, IQ: i, POTENTIAL: 0 });

describe('P10-5 projections', () => {
  it('tier cut lines come from league ranks and tiers order correctly', () => {
    const cuts = tierCuts(Array.from({ length: 450 }, (_, i) => 99 - i * 0.1));
    expect(cuts.HOF).toBeGreaterThan(cuts.ALL_NBA);
    expect(cuts.STARTER).toBeGreaterThan(cuts.BENCH);
    expect(tierFor(99, cuts)).toBe('HOF');
    expect(tierFor(cuts.STARTER, cuts)).toBe('STARTER');
    expect(tierFor(0, cuts)).toBe('FRINGE');
  });

  it('a wide range lets the label wander; a narrow one pins it', () => {
    const cuts = tierCuts(Array.from({ length: 450 }, (_, i) => 99 - i * 0.1));
    const labels = (sd: number) => new Set(Array.from({ length: 50 }, (_, s) => projectedTier({ mean: cuts.STARTER + 1, sd }, cuts, s)));
    expect(labels(0.1).size).toBe(1);
    expect(labels(12).size).toBeGreaterThan(1);
  });

  it('comps match profile shape at the same position, not raw level', () => {
    const shooter = groups(80, 55, 60, 50, 40, 60, 60);
    expect(profileSimilarity(Object.values(shooter).slice(0, 7), Object.values(shooter).slice(0, 7).map((x) => x - 15))).toBe(100);
    const pool: CompCandidate[] = [
      { id: 'big', name: 'Big', position: 'C', groups: groups(40, 80, 45, 75, 85, 65, 60) },
      { id: 'wing', name: 'Wing', position: 'SG', groups: groups(85, 58, 62, 52, 42, 63, 63) },
      { id: 'other', name: 'Other', position: 'SG', groups: groups(45, 80, 50, 70, 80, 60, 60) },
    ];
    const comps = comparisons('SG', est({ ...shooter, SHOOTING: 65, FINISHING: 40, PLAYMAKING: 45, DEFENSE: 35, REBOUNDING: 25, ATHLETICISM: 45, IQ: 45, POTENTIAL: 70 }), pool);
    expect(comps.map((c) => c.playerId)).toEqual(['wing', 'other']);
    expect(comps[0]!.similarity).toBeGreaterThan(comps[1]!.similarity);
  });

  /** One veteran (and one too-young player) per position, so the fixture has a comp pool. */
  function addVeterans(save: SaveHandle) {
    for (const [i, pos] of POSITIONS.entries()) for (const [tag, born] of [['vet', '1995-01-01'], ['kid', '2005-01-01']] as const) {
      const id = `${tag}-${pos}`;
      save.db.insert(person).values({ id, firstName: tag, lastName: pos, kind: 'PLAYER', birthDate: born, nationality: ['USA'] }).run();
      save.db.insert(player).values({ personId: id, positions: [pos], archetypePrimary: 'THREE_AND_D_WING', yos: 5, injuryStatus: 'HEALTHY', noTradeClause: false }).run();
      save.db.insert(rosterSlot).values({ id: `slot-${id}`, teamId: USER, playerId: id, slotType: 'STANDARD', since: '2026-10-01', twoWayActiveGames: 0, isInactive: false }).run();
      for (const [k, attrKey] of ATTRIBUTE_KEYS.entries()) save.db.insert(playerAttributes).values({ playerId: id, attrKey, current: 50 + ((k * 7 + i * 11) % 35),
        potential: 90, lastDelta: 0, updatedAt: '2026-10-01', dataQuality: 'GENERATED' }).run();
    }
  }

  it('the scouting board carries a tier and real-roster comps for every prospect', () => {
    const save = fixture(); addVeterans(save); runScoutingPass(save);
    const board = scoutingView(save).board;
    expect(board.length).toBeGreaterThan(0);
    for (const e of board) {
      expect(e.projection?.tier).toBeDefined();
      expect(e.projection!.comps.length).toBeLessThanOrEqual(3);
    }
    expect(board.some((e) => e.projection!.comps.length > 0)).toBe(true);
    // Veterans only, same position as the prospect.
    for (const e of board) for (const c of e.projection!.comps) expect(c.playerId).toBe(`vet-${e.position}`);
    expect(scoutingView(save).board.map((e) => e.projection)).toEqual(board.map((e) => e.projection)); // stable reads
  });
});
