/** Seed-1 imported-league profile, refit for tactical engine 0.3 (Phase 9); validation and limitations in SIMULATOR.md. */
import type { GameProfile } from './gameTypes.js';

export const INITIAL_GAME_PROFILE: GameProfile = {
  id: 'initial-imported-2026-27-fit-1',
  halfcourtBaseDs: 95,
  halfcourtSpreadDs: 110,
  turnoverIntercept: -1.92,
  nonShootingFoulIntercept: -2.83,
  makeIntercept: [0.930, -0.070, -0.250, -0.590],
  shootingFoulIntercept: [-1.22, -1.76, -2.74, -3.74],
  threePointTendencyMultiplier: 0.940,
  defensiveReboundWeight: 2.86,
} as const;

/** League 2K27 profile, refit for tactical engine 0.3 (Phase 9). Id kept: saves select it from ratings-source metadata. */
export const NBA_2K27_GAME_PROFILE: GameProfile = {
  id: 'nba2k27-v1',
  halfcourtBaseDs: 96,
  halfcourtSpreadDs: 110,
  turnoverIntercept: -1.92,
  nonShootingFoulIntercept: -2.83,
  makeIntercept: [0.93, -0.07, -0.25, -0.59],
  shootingFoulIntercept: [-1.22, -1.76, -2.74, -3.74],
  threePointTendencyMultiplier: 0.93,
  defensiveReboundWeight: 2.86,
};

export function resolveGameProfile(id?: string): GameProfile {
  if (id === undefined || id === INITIAL_GAME_PROFILE.id) return INITIAL_GAME_PROFILE;
  if (id === NBA_2K27_GAME_PROFILE.id) return NBA_2K27_GAME_PROFILE;
  throw new Error(`Unsupported game profile: ${id}`);
}
