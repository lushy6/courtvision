/** Display labels for engine enums. Unknown values fall back to `label()` title-casing. */
import { label } from './format';

const ARCHETYPES: Record<string, string> = {
  PRIMARY_INITIATOR: 'Primary Initiator',
  SHOT_CREATOR: 'Shot Creator',
  POINT_FORWARD: 'Point Forward',
  THREE_AND_D_WING: '3&D Wing',
  POA_DEFENDER: 'Point-of-Attack Defender',
  MOVEMENT_SHOOTER: 'Movement Shooter',
  SLASHER: 'Slasher',
  CONNECTOR: 'Connector',
  STRETCH_BIG: 'Stretch Big',
  RIM_RUNNER: 'Rim Runner',
  RIM_PROTECTOR: 'Rim Protector',
  SWITCHABLE_BIG: 'Switchable Big',
  POINT_CENTER: 'Point Center',
  POST_SCORER: 'Post Scorer',
  REBOUNDING_BIG: 'Rebounding Big',
  TWEENER: 'Tweener',
};

const PHASES: Record<string, string> = {
  MORATORIUM: 'July moratorium',
  FREE_AGENCY_OPEN: 'Free agency',
  OFFSEASON_LATE: 'Late offseason',
  TRAINING_CAMP_PRESEASON: 'Training camp & preseason',
  REGULAR_SEASON_PRE_DEADLINE: 'Regular season',
  REGULAR_SEASON_POST_DEADLINE: 'Regular season · after deadline',
  PLAY_IN: 'Play-in tournament',
  PLAYOFFS: 'Playoffs',
  POST_FINALS_PRE_DRAFT: 'Pre-draft',
  DRAFT: 'League Draft',
  PRE_FREE_AGENCY: 'Pre-free agency',
};

const CONTRACT_TYPES: Record<string, string> = {
  TWO_WAY: 'Two-way',
  TEN_DAY: '10-day',
  ROOKIE_SCALE: 'Rookie scale',
  VETERAN_EXTENSION: 'Veteran extension',
  ROOKIE_EXTENSION: 'Rookie extension',
  EXHIBIT_10: 'Exhibit 10',
  MINIMUM: 'Minimum',
  STANDARD: 'Standard',
};

export const archetypeLabel = (v: string | null) => (v ? (ARCHETYPES[v] ?? label(v)) : '—');
export const phaseLabel = (v: string) => PHASES[v] ?? label(v);
/** P10-6: an extension signed under the rookie exception reads as a rookie scale extension. */
export const contractTypeLabel = (v: string, mechanism?: string | null) =>
  v === 'VETERAN_EXTENSION' && mechanism === 'ROOKIE_EXCEPTION' ? 'Rookie scale extension' : CONTRACT_TYPES[v] ?? label(v);

/** "DAY_TO_DAY (Rest)" → "Day-to-day · Rest". */
export function injuryLabel(v: string): string {
  if (v === 'HEALTHY') return 'Healthy';
  const m = /^([A-Za-z_ -]+?)\s*(?:\((.*)\))?$/.exec(v);
  const status = (m?.[1] ?? v).trim();
  const pretty = /day.to.day/i.test(status) ? 'Day-to-day' : /^out$/i.test(status) ? 'Out' : label(status);
  return m?.[2] ? `${pretty} · ${m[2]}` : pretty;
}

/** Tier class for 0–99 overalls (2K-like bands). */
export function ovrTier(ovr: number): string {
  if (ovr >= 90) return 'tier-elite';
  if (ovr >= 82) return 'tier-star';
  if (ovr >= 75) return 'tier-starter';
  if (ovr >= 68) return 'tier-rotation';
  return 'tier-bench';
}

/** Tier class for 1–20 attribute display values (FM colouring). */
export function attrTier(v: number): string {
  if (v >= 16) return 'tier-elite';
  if (v >= 13) return 'tier-star';
  if (v >= 10) return 'tier-starter';
  if (v >= 7) return 'tier-rotation';
  return 'tier-bench';
}
