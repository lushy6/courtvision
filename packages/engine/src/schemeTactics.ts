import type { DefenseScheme, FoulTroubleTactic, HelpPolicy, Playbook, ReboundPolicy, TeamTactics, TransitionPolicy } from './gameTypes.js';
import type { Action } from './possessionTactics.js';

/**
 * Tactics wave 1. Every setting resolves to a multiplier or logit shift on an existing weight or probability, once per
 * game (createTeam) and again on a live SET_TACTIC. Neutral values resolve to exactly 1 / 0, so those games make the
 * same draws with the same values. All magnitudes are GAME conventions.
 */
export const DEFENSE_SCHEMES: readonly DefenseScheme[] = ['MAN', 'ZONE_2_3', 'MATCHUP_ZONE'];
export const HELP_POLICIES: readonly HelpPolicy[] = ['STANDARD', 'LOW_MAN_TAG', 'NAIL_HELP', 'STAY_HOME'];
export const PLAYBOOKS: readonly Playbook[] = ['BALANCED', 'HORNS', 'FIVE_OUT', 'CHICAGO', 'SPAIN_PNR'];
export const TRANSITION_POLICIES: readonly TransitionPolicy[] = ['STANDARD', 'PUSH', 'SET'];
export const REBOUND_POLICIES: readonly ReboundPolicy[] = ['NORMAL', 'CRASH', 'GET_BACK'];
export const FOUL_TROUBLE_TACTICS: readonly FoulTroubleTactic[] = ['STANDARD', 'CONSERVATIVE', 'IGNORE'];
export const SCHEME_TACTIC_KEYS = ['defenseScheme', 'helpPolicy', 'playbook', 'isoHunt', 'transitionPolicy', 'reboundPolicy', 'foulTroublePolicy'] as const;

const NEUTRAL_VALUES: readonly unknown[] = [undefined, false, DEFENSE_SCHEMES[0], HELP_POLICIES[0], PLAYBOOKS[0], TRANSITION_POLICIES[0], REBOUND_POLICIES[0]];

/** The settings that actually change play; absent and explicit neutral values are both left out. */
export function nonNeutralSchemeTactics(t: Partial<TeamTactics>): Partial<TeamTactics> {
  return Object.fromEntries(SCHEME_TACTIC_KEYS.filter(k => !NEUTRAL_VALUES.includes(t[k])).map(k => [k, t[k]]));
}

export const SCHEME_EFFECTS = {
  /** Isolation hunt setup: 20 to 35 deciseconds, taken from the half-court duration draw. */
  isoSetupMinDs: 20,
  isoSetupSpreadDs: 16,
  isoAssistFactor: 0.9,
  /** SET offense: half-court possessions run longer. */
  setDurationFactor: 1.1,
  /** Exposure meter: effects rise linearly from `exposureStart` to `exposureMax`. */
  exposureStart: 16,
  exposureMax: 40,
  exposureCornerBoost: 0.25,
  exposureRimLogit: 0.08,
} as const;

export const HALF_COURT_ACTIONS: readonly Action[] = ['POST', 'DRIVE', 'PERIMETER', 'PNR', 'OFF_BALL_SCREEN', 'HANDOFF'];
const [POST, DRIVE, , PNR, OFF_BALL, HANDOFF] = [0, 1, 2, 3, 4, 5] as const;

/** Resolved modifiers for one team: `own*` apply when it has the ball, `opp*` to the offense it is guarding. */
export interface SchemeMods {
  // Offense side.
  /** Half-court action weight multipliers, ordered as HALF_COURT_ACTIONS (index access keeps the hot loop fast). */
  ownAction: number[];
  ownThreeWeight: number;
  ownRollWeight: number;
  ownTurnover: number;
  ownPnrTurnover: number;
  ownTransition: number;
  ownHalfcourtDuration: number;
  ownOffRebound: number;
  isoHunt: boolean;
  /** When rotations treat a player as being in foul trouble. */
  foulTrouble: FoulTroubleTactic;
  /** Stamina drain at all times (PUSH). */
  stamina: number;
  // Defense side.
  defenseStamina: number;
  defRebound: number;
  oppInsideLogit: number;
  oppDriveLogit: number;
  oppRollLogit: number;
  oppThreeLogit: number;
  oppKickOutThreeLogit: number;
  oppThreeWeight: number;
  oppRollWeight: number;
  oppCornerWeight: number;
  oppDriveTurnover: number;
  oppPnrTurnover: number;
  oppTransition: number;
  zone: boolean;
  /** Scheme exposure is only tracked when a defensive scheme or help rule is actually chosen. */
  tracksExposure: boolean;
}

export function resolveSchemeMods(t: TeamTactics): SchemeMods {
  const m: SchemeMods = {
    ownAction: [1, 1, 1, 1, 1, 1],
    ownThreeWeight: 1, ownRollWeight: 1, ownTurnover: 0, ownPnrTurnover: 0, ownTransition: 1, ownHalfcourtDuration: 1,
    ownOffRebound: 1, isoHunt: t.isoHunt === true, foulTrouble: t.foulTroublePolicy ?? 'STANDARD', stamina: 1,
    defenseStamina: 1, defRebound: 1, oppInsideLogit: 0, oppDriveLogit: 0, oppRollLogit: 0, oppThreeLogit: 0,
    oppKickOutThreeLogit: 0, oppThreeWeight: 1, oppRollWeight: 1, oppCornerWeight: 1, oppDriveTurnover: 0,
    oppPnrTurnover: 0, oppTransition: 1, zone: false, tracksExposure: false,
  };
  switch (t.defenseScheme) {
    case 'ZONE_2_3':
      m.zone = true; m.oppInsideLogit = -0.08; m.oppRollWeight *= 0.8; m.oppThreeWeight *= 1.12; m.oppThreeLogit = 0.04; m.defRebound = 0.93;
      break;
    case 'MATCHUP_ZONE':
      m.zone = true; m.oppInsideLogit = -0.04; m.oppPnrTurnover = 0.01; m.oppThreeWeight *= 1.05; m.defenseStamina = 1.08;
      break;
  }
  switch (t.helpPolicy) {
    case 'LOW_MAN_TAG': m.oppRollWeight *= 0.75; m.oppCornerWeight *= 1.3; break;
    case 'NAIL_HELP': m.oppDriveLogit = -0.05; m.oppDriveTurnover = 0.01; m.oppKickOutThreeLogit = 0.03; break;
    case 'STAY_HOME': m.oppThreeWeight *= 0.92; m.oppCornerWeight *= 0.7; m.oppDriveLogit = 0.05; m.oppRollLogit = 0.05; break;
  }
  m.tracksExposure = m.zone || (t.helpPolicy !== undefined && t.helpPolicy !== 'STANDARD');
  const a = m.ownAction;
  switch (t.playbook) {
    case 'HORNS': a[PNR] = 1.15; a[POST] = 1.1; a[HANDOFF] = 0.85; a[OFF_BALL] = 0.85; break;
    case 'FIVE_OUT': a[DRIVE] = 1.15; a[POST] = 0.5; m.ownThreeWeight = 1.05; m.ownOffRebound *= 0.9; break;
    case 'CHICAGO': a[HANDOFF] = 1.8; a[OFF_BALL] = 1.25; a[POST] = 0.7; m.ownTurnover += 0.004; break;
    case 'SPAIN_PNR': a[PNR] = 1.2; m.ownRollWeight = 1.15; m.ownPnrTurnover = 0.012; break;
  }
  switch (t.transitionPolicy) {
    case 'PUSH': m.ownTransition = 1.25; m.stamina = 1.06; m.ownTurnover += 0.006; break;
    case 'SET': m.ownTransition = 0.7; m.ownHalfcourtDuration = SCHEME_EFFECTS.setDurationFactor; m.ownTurnover -= 0.004; break;
  }
  switch (t.reboundPolicy) {
    case 'CRASH': m.ownOffRebound *= 1.15; m.oppTransition = 1.2; break;
    case 'GET_BACK': m.ownOffRebound *= 0.82; m.oppTransition = 0.8; break;
  }
  return m;
}

/**
 * Rotation rank penalty for foul trouble. A player on the floor holds a 450 continuity bonus, so STANDARD's 350 mostly
 * keeps a benched player out. STANDARD (today's rule): one foul more than the period, before the fourth. CONSERVATIVE:
 * a foul earlier from the second period (never on a single foul), five until 5:00 of the fourth, and heavy enough to
 * pull him at the next stoppage. IGNORE: never.
 */
export function foulCaution(policy: FoulTroubleTactic, fouls: number, period: number, clockDs: number): number {
  if (policy === 'IGNORE') return 0;
  if (policy === 'CONSERVATIVE') return (period < 4 ? fouls >= Math.max(2, period) : period === 4 && clockDs > 3000 && fouls >= 5) ? 900 : 0;
  return fouls >= period + 1 && period < 4 ? 350 : 0;
}

/** Turnover probability shift from both teams' settings. */
export function schemeTurnoverBonus(action: Action, offense: SchemeMods, defense: SchemeMods): number {
  return offense.ownTurnover
    + (action === 'PNR' ? offense.ownPnrTurnover + defense.oppPnrTurnover : 0)
    + (action === 'DRIVE' ? defense.oppDriveTurnover : 0);
}

/** Make logit the defense's scheme and help rule concede or take away. */
export function schemeMakeLogit(defense: SchemeMods, action: Action, zoneIndex: number, corner: boolean, roll: boolean): number {
  let logit = 0;
  if (zoneIndex < 2) logit += defense.oppInsideLogit;
  if (action === 'DRIVE') logit += defense.oppDriveLogit;
  if (roll) logit += defense.oppRollLogit;
  if (zoneIndex === 3) {
    logit += defense.oppThreeLogit;
    // Assists are decided after the make, so "kick-out" means the catch-and-shoot sources.
    if (corner || action === 'OFF_BALL_SCREEN' || action === 'HANDOFF') logit += defense.oppKickOutThreeLogit;
  }
  return logit;
}

/** New meter value after one chance: aggressive or zone looks build it, plain looks bleed it off. */
export function nextExposure(meter: number, action: Action, coverage: TeamTactics['pnrCoverageScheme'], defense: SchemeMods): number {
  if (!defense.tracksExposure) return 0;
  const pnr = action === 'PNR';
  const step = pnr && (coverage === 'BLITZ_AND_RECOVER' || coverage === 'HIGH_HEDGE') ? 2
    : defense.zone || pnr && coverage === 'SWITCH_ALL' ? 1 : -1;
  return Math.max(0, Math.min(SCHEME_EFFECTS.exposureMax, meter + step));
}

/** 0 up to the threshold, 1 at a full meter. */
export function exposureLevel(meter: number): number {
  const { exposureStart, exposureMax } = SCHEME_EFFECTS;
  return meter <= exposureStart ? 0 : (meter - exposureStart) / (exposureMax - exposureStart);
}
