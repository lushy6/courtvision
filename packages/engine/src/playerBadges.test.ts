import { describe, expect, it } from 'vitest';
import { ATTRIBUTE_KEYS, type AttributeKey } from '@nba/schema/enums';
import type { GameSimInput, PlayerSimView, TeamSnapshot } from './gameTypes.js';
import { createTeam, GAME_ENGINE_VERSION, validateGame } from './gameState.js';
import { computePlayerBadgeBitmask, PlayerBadgeBit } from './playerBadges.js';

function player(rating = 50, badgeMask?: number): PlayerSimView {
  return {
    playerId: 'H0', name: 'Player', positions: ['PG'], heightIn: 76,
    attrs: new Int16Array(ATTRIBUTE_KEYS.length).fill(rating),
    freshness: 100, available: true, usage: 1, threePointTendency: 0.4,
    ...(badgeMask === undefined ? {} : { badgeMask }),
  };
}

function team(id: string, first = player()): TeamSnapshot {
  return {
    id, name: id, tactics: { tempo: 1, threePointBias: 0 },
    players: Array.from({ length: 5 }, (_, i) => ({ ...first, playerId: `${id}${i}` })),
    rotation: { players: Array.from({ length: 5 }, (_, i) => ({ playerId: `${id}${i}`, targetMinutes: 48, starter: true })) },
  };
}

const badgeCases: { name: string; bit: PlayerBadgeBit; want: number; ratings: [AttributeKey, number][] }[] = [
  { name: 'movement shooter', bit: PlayerBadgeBit.MOVEMENT_SHOOTER, want: 1, ratings: [['catchShoot3', 85], ['offBallMovement', 80], ['stamina', 75]] },
  { name: 'rim-running lob threat', bit: PlayerBadgeBit.RIM_RUNNING_LOB_THREAT, want: 2, ratings: [['rimFinishing', 85], ['vertical', 80], ['offBallMovement', 75]] },
  { name: 'drop coverage anchor', bit: PlayerBadgeBit.DROP_COVERAGE_ANCHOR, want: 4, ratings: [['interiorDefense', 85], ['rimProtection', 85], ['helpIQ', 80]] },
  { name: 'point-of-attack pest', bit: PlayerBadgeBit.POINT_OF_ATTACK_PEST, want: 8, ratings: [['perimeterContest', 85], ['lateralQuickness', 85], ['stealDeflection', 80]] },
  { name: 'floor general', bit: PlayerBadgeBit.FLOOR_GENERAL, want: 16, ratings: [['playmaking', 85], ['basketballIQ', 85], ['ballSecurity', 80]] },
  { name: 'microwave scorer', bit: PlayerBadgeBit.MICROWAVE_SCORER, want: 32, ratings: [['midRange', 85], ['pullUp3', 85], ['ballHandling', 80]] },
];

describe('attribute badge classification', () => {
  it('gives ordinary ratings no specialist badges', () => {
    expect(computePlayerBadgeBitmask(player())).toBe(0);
  });

  for (const badge of badgeCases) {
    it(`awards only ${badge.name} at its inclusive thresholds`, () => {
      const view = player();
      for (const [key, threshold] of badge.ratings) view.attrs[ATTRIBUTE_KEYS.indexOf(key)] = threshold;
      expect(computePlayerBadgeBitmask(view)).toBe(badge.want);
      expect(computePlayerBadgeBitmask(view) & badge.bit).toBe(badge.want);
    });

    for (const [key, threshold] of badge.ratings) {
      it(`withholds ${badge.name} when ${key} is one below its threshold`, () => {
        const view = player();
        for (const [qualifiedKey, minimum] of badge.ratings) view.attrs[ATTRIBUTE_KEYS.indexOf(qualifiedKey)] = minimum;
        view.attrs[ATTRIBUTE_KEYS.indexOf(key)] = threshold - 1;
        expect(computePlayerBadgeBitmask(view)).toBe(0);
      });
    }
  }

  it('combines independent badges deterministically without mutating the player', () => {
    const view = player();
    for (const badge of [badgeCases[0]!, badgeCases[4]!]) {
      for (const [key, threshold] of badge.ratings) view.attrs[ATTRIBUTE_KEYS.indexOf(key)] = threshold;
    }
    const before = structuredClone(view);
    for (let i = 0; i < 5; i++) expect(computePlayerBadgeBitmask(view)).toBe(17);
    expect(view).toEqual(before);
    expect(computePlayerBadgeBitmask(player(100))).toBe(63);
  });
});

describe('compiled player badges', () => {
  it('computes missing masks once without adding fields to input snapshots', () => {
    const view = team('H', player(100));
    const before = structuredClone(view);
    const compiled = createTeam(view);
    expect(compiled.players.map(p => p.badgeMask)).toEqual([63, 63, 63, 63, 63]);
    view.players[0]!.attrs.fill(0);
    expect(compiled.players[0]!.badgeMask).toBe(63);
    view.players[0]!.attrs.fill(100);
    expect(view).toEqual(before);
    expect(view.players[0]).not.toHaveProperty('badgeMask');
  });

  it.each([0, 1, 18, 63])('preserves explicit mask %i even when attributes imply other badges', badgeMask => {
    const compiled = createTeam(team('H', player(100, badgeMask)));
    expect(compiled.players[0]!.badgeMask).toBe(badgeMask);
  });

  it.each([-1, 0.5, 64, 0x100000000, NaN, Infinity])('rejects invalid explicit mask %s before simulation', badgeMask => {
    const input: GameSimInput = {
      gameId: 'badges', gameSeed: 1, engineVersion: GAME_ENGINE_VERSION,
      home: team('H', player(50, badgeMask)), away: team('A'), env: { homeCourtAdvantage: 0 },
    };
    expect(() => validateGame(input, { seed: 1, sink: 'stats' })).toThrow(/badgeMask/);
    expect(() => createTeam(input.home)).toThrow(/badgeMask/);
  });
});
