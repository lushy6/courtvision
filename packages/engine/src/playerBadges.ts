import { ATTRIBUTE_KEYS, type AttributeKey } from '@nba/schema/enums';
import type { PlayerSimView } from './gameTypes.js';

/** Stable save/snapshot bit positions; reserve remaining bits for future badges. */
export const enum PlayerBadgeBit {
  MOVEMENT_SHOOTER = 1 << 0,
  RIM_RUNNING_LOB_THREAT = 1 << 1,
  DROP_COVERAGE_ANCHOR = 1 << 2,
  POINT_OF_ATTACK_PEST = 1 << 3,
  FLOOR_GENERAL = 1 << 4,
  MICROWAVE_SCORER = 1 << 5,
}

export const PLAYER_BADGE_MASK = PlayerBadgeBit.MOVEMENT_SHOOTER
  | PlayerBadgeBit.RIM_RUNNING_LOB_THREAT
  | PlayerBadgeBit.DROP_COVERAGE_ANCHOR
  | PlayerBadgeBit.POINT_OF_ATTACK_PEST
  | PlayerBadgeBit.FLOOR_GENERAL
  | PlayerBadgeBit.MICROWAVE_SCORER;

const index = Object.fromEntries(ATTRIBUTE_KEYS.map((key, i) => [key, i])) as Record<AttributeKey, number>;

/**
 * Compile current ratings at roster/progression boundaries, never per possession.
 * Conservative initial tuning: every listed threshold is inclusive and required.
 * Movement: catchShoot3 85, offBallMovement 80, stamina 75.
 * Lob: rimFinishing 85, vertical 80, offBallMovement 75.
 * Drop: interiorDefense 85, rimProtection 85, helpIQ 80.
 * Pest: perimeterContest 85, lateralQuickness 85, stealDeflection 80.
 * General: playmaking 85, basketballIQ 85, ballSecurity 80.
 * Microwave: midRange 85, pullUp3 85, ballHandling 80.
 * Skills determine eligibility without position/height restrictions. Inputs use
 * the canonical ATTRIBUTE_KEYS ordering and the validated 0..100 rating scale.
 */
export function computePlayerBadgeBitmask(player: Pick<PlayerSimView, 'attrs'>): number {
  const a = player.attrs;
  let mask = 0;
  if (a[index.catchShoot3]! >= 85 && a[index.offBallMovement]! >= 80 && a[index.stamina]! >= 75) {
    mask |= PlayerBadgeBit.MOVEMENT_SHOOTER;
  }
  if (a[index.rimFinishing]! >= 85 && a[index.vertical]! >= 80 && a[index.offBallMovement]! >= 75) {
    mask |= PlayerBadgeBit.RIM_RUNNING_LOB_THREAT;
  }
  if (a[index.interiorDefense]! >= 85 && a[index.rimProtection]! >= 85 && a[index.helpIQ]! >= 80) {
    mask |= PlayerBadgeBit.DROP_COVERAGE_ANCHOR;
  }
  if (a[index.perimeterContest]! >= 85 && a[index.lateralQuickness]! >= 85 && a[index.stealDeflection]! >= 80) {
    mask |= PlayerBadgeBit.POINT_OF_ATTACK_PEST;
  }
  if (a[index.playmaking]! >= 85 && a[index.basketballIQ]! >= 85 && a[index.ballSecurity]! >= 80) {
    mask |= PlayerBadgeBit.FLOOR_GENERAL;
  }
  if (a[index.midRange]! >= 85 && a[index.pullUp3]! >= 85 && a[index.ballHandling]! >= 80) {
    mask |= PlayerBadgeBit.MICROWAVE_SCORER;
  }
  return mask;
}
