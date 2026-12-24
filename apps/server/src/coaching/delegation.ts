import type { ClutchGamePlanConfig, TeamSnapshot } from '@nba/engine';
import { rosterSlot, saveMeta, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { headCoachStaffId } from '../franchise/staffService.js';
import { GamePlanError, loadTactics, type GamePlanTactics } from '../save/gamePlan.js';
import { coachSchemeFriction, getCoachProfile, getEffectiveTactics } from './coachService.js';
import type { CoachingIdentity } from './ecosystemTypes.js';
import type { CoachDecisionReceipt } from './decisions.js';
import { savedSettings } from '../save/settingsMemo.js';
import { nextGamePlanView } from './matchupPlan.js';
import { adjustedDepth, adjustedYouthTrust, adjustmentLayer, applyTacticalLayer } from './adjustments/layer.js';

export const CONTROL_MODES = ['NO_COACH_CONTROL', 'FULL_COACH', 'SEMI_COLLABORATIVE'] as const;
export const TACTIC_LOCKS = ['tempo', 'shotProfile', 'offensiveScheme', 'pnrHuntPolicy', 'pnrCoverageScheme', 'clutch', 'defenseScheme', 'helpPolicy', 'playbook', 'isoHunt', 'transitionPolicy', 'reboundPolicy', 'foulTroublePolicy'] as const;
export const CLUTCH_LOCKS = ['twoForOnePolicy', 'foulUpThreePolicy', 'atoPrimaryTargetPlayerId'] as const;
/** Wave 2: how often the coach may change tactics. Absent means WEEKLY (the original behaviour). */
export const ADJUSTMENT_CADENCES = ['COACH_DECIDES', 'EVERY_GAME', 'WEEKLY', 'MONTHLY', 'HOLD'] as const;
export type AdjustmentCadence = typeof ADJUSTMENT_CADENCES[number];
/** What a stored cadence means for this coach: COACH_DECIDES follows adaptivity, absent is the original WEEKLY. */
export function effectiveCadence(cadence: AdjustmentCadence | undefined, adaptivity: number): Exclude<AdjustmentCadence, 'COACH_DECIDES'> {
  if (cadence !== 'COACH_DECIDES') return cadence ?? 'WEEKLY';
  return adaptivity >= 0.7 ? 'EVERY_GAME' : adaptivity >= 0.45 ? 'WEEKLY' : 'MONTHLY';
}
/** One-game plan for the next opponent. SUGGEST (full GM control) is never applied automatically. */
export interface NextGamePlanView {
  gameId: string;
  date: string;
  opponentTeamId: string;
  mode: 'APPLY' | 'SUGGEST';
  changes: { setting: string; to: string; reason: string }[];
  /** 0 (settled) to 1 (everything is new): the familiarity cost the team carries into this game. */
  unfamiliarity: number;
}
export interface DelegationConfig {
  cadence?: AdjustmentCadence;
  coachId: string;
  mode: typeof CONTROL_MODES[number];
  tacticLocks: (typeof TACTIC_LOCKS[number])[];
  startingFive: string[];
  minimumMinutes: Record<string, number>;
  clutchLocks?: (typeof CLUTCH_LOCKS[number])[];
}
export interface CoachBoard {
  coach?: ReturnType<typeof getCoachProfile>;
  config: DelegationConfig;
  tactics: GamePlanTactics;
  explanations: string[];
  history?: CoachDecisionReceipt[];
  nextGamePlan?: NextGamePlanView | null;
  conflicts?: string[];
  /** COACH-ADAPT: active in-season adjustments, the full-GM suggestion and recent history. */
  adjustments?: import('./adjustments/view.js').AdjustmentsView | null;
}
type SavedConfigs = Record<string, DelegationConfig>;
export function loadDelegation(save: SaveHandle, teamId: string): DelegationConfig {
  const coachId = headCoachStaffId(save, teamId);
  const stored = (savedSettings(save).coachingDelegation as SavedConfigs | undefined)?.[teamId];
  // A new hire must never inherit authorization or guardrails granted to the previous coach.
  return stored?.coachId === coachId ? stored : { coachId, mode: 'NO_COACH_CONTROL', tacticLocks: [], startingFive: [], minimumMinutes: {} };
}

export function saveDelegation(save: SaveHandle, input: unknown): CoachBoard {
  const meta = save.db.select().from(saveMeta).get()!;
  if (!meta.userTeamId) throw new GamePlanError(403, 'Choose a managed franchise first.');
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new GamePlanError(400, 'Invalid coaching controls.');
  const b = input as DelegationConfig, current = loadDelegation(save, meta.userTeamId);
  if (b.coachId !== current.coachId) throw new GamePlanError(400, 'Your coach changed. Reload the Coach’s Board.');
  if (!CONTROL_MODES.includes(b.mode)) throw new GamePlanError(400, 'Invalid coaching mode.');
  if (!Array.isArray(b.tacticLocks) || b.tacticLocks.some(k => !TACTIC_LOCKS.includes(k)) || new Set(b.tacticLocks).size !== b.tacticLocks.length) throw new GamePlanError(400, 'Invalid tactic locks.');
  const clutchLocks = b.clutchLocks ?? [];
  if (!Array.isArray(clutchLocks) || clutchLocks.some(k => !CLUTCH_LOCKS.includes(k)) || new Set(clutchLocks).size !== clutchLocks.length) throw new GamePlanError(400, 'Invalid clutch locks.');
  if (b.cadence !== undefined && !ADJUSTMENT_CADENCES.includes(b.cadence)) throw new GamePlanError(400, 'Invalid adjustment cadence.');
  const roster = new Set(save.db.select().from(rosterSlot).where(eq(rosterSlot.teamId, meta.userTeamId)).all().map(r => r.playerId));
  if (!Array.isArray(b.startingFive) || ![0, 5].includes(b.startingFive.length) || new Set(b.startingFive).size !== b.startingFive.length || b.startingFive.some(id => !roster.has(id))) throw new GamePlanError(400, 'Lock exactly five roster players, or leave the starters to your coach.');
  if (!b.minimumMinutes || typeof b.minimumMinutes !== 'object' || Array.isArray(b.minimumMinutes)) throw new GamePlanError(400, 'Invalid minimum minutes.');
  const floors = Object.entries(b.minimumMinutes);
  if (floors.some(([id, n]) => !roster.has(id) || !Number.isInteger(n) || n < 1 || n > 42) || floors.reduce((s, [, n]) => s + n, 0) > 240) throw new GamePlanError(400, 'Minute floors must be roster players at 1–42 minutes, totaling at most 240.');
  const config: DelegationConfig = { coachId: current.coachId, mode: b.mode, tacticLocks: b.tacticLocks, startingFive: b.startingFive, minimumMinutes: Object.fromEntries(floors), clutchLocks, ...(b.cadence ? { cadence: b.cadence } : {}) };
  save.db.update(saveMeta).set({ settings: { ...meta.settings, coachingDelegation: { ...(meta.settings.coachingDelegation as SavedConfigs ?? {}), [meta.userTeamId]: config } } }).run();
  return { ...coachBoard(save, meta.userTeamId), nextGamePlan: nextGamePlanView(save, meta.userTeamId) };
}

function baseFromProfile(profile: ReturnType<typeof getCoachProfile>, identity: CoachingIdentity | undefined): GamePlanTactics {
  const perimeter = ['PACE_AND_SPACE', 'FIVE_OUT_MOTION', 'SPREAD_PNR'].includes(profile.preferredScheme);
  const coverage = identity?.coverage;
  return {
    offensiveScheme: profile.preferredScheme,
    tempo: identity?.pace === 'GRIND' ? 'SLOW' : identity?.pace === 'SEVEN_SECONDS' ? 'FAST' : 'NORMAL',
    shotProfile: perimeter ? 1 : profile.preferredScheme === 'GRIT_AND_GRIND' ? -1 : 0,
    pnrHuntPolicy: profile.tacticalOffense >= 75 ? 'WEAKEST_PERIMETER_DEFENDER' : 'NONE',
    pnrCoverageScheme: coverage === 'SWITCH' ? 'SWITCH_ALL' : coverage === 'BLITZ' ? 'BLITZ_AND_RECOVER' : coverage === 'ICE' ? 'ICE_SIDE_PNR' : coverage === 'HEDGE' ? 'HIGH_HEDGE' : 'DROP',
  };
}

/** The head coach's own plan before any in-season adjustment (the immutable base the weekly review steps from). */
export function coachBaseTactics(save: SaveHandle, teamId: string): GamePlanTactics {
  const profile = getCoachProfile(save, teamId);
  const identity = (savedSettings(save).coachingEcosystem as { profiles: Record<string, CoachingIdentity> } | undefined)?.profiles[headCoachStaffId(save, teamId)];
  return baseFromProfile(profile, identity);
}

export function coachBoard(save: SaveHandle, teamId: string): CoachBoard {
  const config = loadDelegation(save, teamId), manual = loadTactics(save, teamId);
  const profile = getCoachProfile(save, teamId);
  const settings = savedSettings(save);
  const identity = (settings.coachingEcosystem as { profiles: Record<string, CoachingIdentity> } | undefined)?.profiles[config.coachId];
  const friction = coachSchemeFriction([profile.preferredScheme, ...profile.preferredSystems], manual.offensiveScheme ?? profile.preferredScheme, identity);
  if (config.mode === 'NO_COACH_CONTROL') return { coach: profile, config, tactics: manual, explanations: ['Full GM control. Your coach does not overwrite your saved tactics or rotation.', `Active scheme: ${(manual.offensiveScheme ?? profile.preferredScheme).replaceAll('_',' ').toLowerCase()}.`, friction.reason] };
  // Resolution: coach base plan → in-season adjustments → GM locks (shared control) below.
  const tactics: GamePlanTactics = applyTacticalLayer(baseFromProfile(profile, identity), adjustmentLayer(save, teamId));
  if (config.mode === 'SEMI_COLLABORATIVE') for (const key of config.tacticLocks) Object.assign(tactics, { [key]: manual[key] });
  if (config.mode === 'SEMI_COLLABORATIVE' && !config.tacticLocks.includes('clutch') && config.clutchLocks?.length)
    tactics.clutch = Object.fromEntries(config.clutchLocks.filter(key => manual.clutch?.[key] !== undefined).map(key => [key, manual.clutch![key]])) as ClutchGamePlanConfig;
  return { coach: profile, config, tactics, explanations: [
    `${profile.headCoachName}: ${profile.preferredScheme.replaceAll('_', ' ').toLowerCase()} sets the shot mix; ${identity?.pace?.toLowerCase().replaceAll('_', ' ') ?? 'balanced'} sets the pace.`,
    `Rotation preference: ${profile.rotationDepth} players. Available players are re-evaluated for each game; injured or assigned players cannot receive guaranteed minutes.`,
    `Automatic rotation age preference: ${(identity?.youthTrust ?? 50) >= 50 ? 'youth trust' : 'veteran bias'}; minute weights change by at most 15%. Explicit GM rotations and shared minute floors take precedence.`,
    `PnR hunting reflects offensive coaching (${profile.tacticalOffense}); coverage follows the coach’s philosophy. Unlocked clutch calls use the coach’s existing two-for-one, foul-up-three and ATO tendencies.`,
    ...(config.mode === 'SEMI_COLLABORATIVE' && config.tacticLocks.includes('offensiveScheme') ? [friction.reason] : []),
    ...(config.mode === 'SEMI_COLLABORATIVE' ? [`GM locks: ${config.tacticLocks.join(', ') || 'none'}; ${config.startingFive.length} starters; ${Object.keys(config.minimumMinutes).length} minute floors.`] : ['Coach’s Board is read-only. Saved GM settings are retained for a return to manual control.']),
  ] };
}

/** Bounded water fill, with emergency five-player availability allowed to reach 48 minutes. */
export function ageBiasedRotation(base: TeamSnapshot['rotation'], depth: number, ages: ReadonlyMap<string, number>, youthTrust: number): TeamSnapshot['rotation'] {
  const preference = (Math.max(0, Math.min(100, youthTrust)) - 50) / 50 * 0.15;
  const weighted = base.players.map(p => {
    const age = ages.get(p.playerId);
    const direction = age === undefined || age < 0 ? 0 : age <= 23 ? 1 : age >= 30 ? -1 : 0;
    return { ...p, targetMinutes: p.targetMinutes * (1 + preference * direction) };
  });
  const starters = weighted.filter(p => p.starter), bench = weighted.filter(p => !p.starter).sort((a,b) => b.targetMinutes - a.targetMinutes);
  return delegatedRotation({ players: [...starters, ...bench] }, depth, [], {});
}

/** Shared by CPU staff rotations and user auto rotations; stored GM rotations are applied afterward. */
export function coachRotationPreferences(save: SaveHandle, teamId: string, base: TeamSnapshot['rotation'], ages: ReadonlyMap<string, number>, reserves: TeamSnapshot['rotation']['players'] = []): TeamSnapshot['rotation'] {
  const profiles = (savedSettings(save).coachingEcosystem as { profiles?: Record<string, CoachingIdentity> } | undefined)?.profiles;
  if (!profiles) return base;
  const identity = profiles[headCoachStaffId(save, teamId)];
  if (!identity) return base;
  const layer = adjustmentLayer(save, teamId);
  const depth = adjustedDepth(getCoachProfile(save, teamId).rotationDepth, layer);
  const pool = { players: [...base.players, ...reserves.slice(0, Math.max(0, depth - base.players.length))] };
  return ageBiasedRotation(pool, depth, ages, adjustedYouthTrust(identity.youthTrust, layer));
}

export function delegatedRotation(base: TeamSnapshot['rotation'], depth: number, startingFive: readonly string[], floors: Readonly<Record<string, number>>): TeamSnapshot['rotation'] {
  const available = new Set(base.players.map(p => p.playerId));
  const locked = startingFive.filter(id => available.has(id));
  const starters = [...locked, ...base.players.filter(p => !locked.includes(p.playerId)).sort((a, b) => Number(b.starter) - Number(a.starter)).map(p => p.playerId)].slice(0, 5);
  const required = new Set([...starters, ...Object.keys(floors).filter(id => available.has(id))]);
  const selected = [...base.players.filter(p => required.has(p.playerId)), ...base.players.filter(p => !required.has(p.playerId))].slice(0, Math.max(required.size, Math.min(base.players.length, Math.max(6, depth))));
  const cap = selected.length === 5 ? 48 : 42;
  const minutes = selected.map(p => Math.min(cap, floors[p.playerId] ?? 0));
  let remaining = 240 - minutes.reduce((s, n) => s + n, 0);
  for (let pass = 0; pass < selected.length + 1 && remaining > 1e-8; pass++) {
    const weights = selected.map((p, i) => minutes[i]! < cap ? Math.max(1, p.targetMinutes) : 0);
    const sum = weights.reduce((s, n) => s + n, 0);
    if (!sum) break;
    let given = 0;
    for (let i = 0; i < minutes.length; i++) { const add = Math.min(cap - minutes[i]!, remaining * weights[i]! / sum); minutes[i]! += add; given += add; }
    remaining -= given;
  }
  return { players: selected.map((p, i) => ({ ...p, starter: starters.includes(p.playerId), targetMinutes: minutes[i]! })) };
}

export function applyDelegation(save: SaveHandle, teamId: string, baseline: TeamSnapshot, staffRotation: TeamSnapshot['rotation'], gameOverlay?: Partial<GamePlanTactics>): TeamSnapshot {
  const configs = savedSettings(save).coachingDelegation as SavedConfigs | undefined;
  if (!configs?.[teamId] || configs[teamId]!.mode === 'NO_COACH_CONTROL') return baseline;
  const board = coachBoard(save, teamId);
  if (board.config.mode === 'NO_COACH_CONTROL') return baseline;
  const semi = board.config.mode === 'SEMI_COLLABORATIVE';
  const profile = getCoachProfile(save, teamId);
  const pool = { players: [...staffRotation.players, ...baseline.players.filter(p => !staffRotation.players.some(r => r.playerId === p.playerId)).map(p => ({ playerId: p.playerId, starter: false, targetMinutes: 1 }))] };
  const rotation = delegatedRotation(pool, adjustedDepth(profile.rotationDepth, adjustmentLayer(save, teamId)), semi ? board.config.startingFive : [], semi ? board.config.minimumMinutes : {});
  const tactics = { ...getEffectiveTactics(save, teamId, baseline.players, rotation, gameOverlay ? { ...board.tactics, ...gameOverlay } : board.tactics).tactics, ...(baseline.tactics.coachClutch ? { coachClutch: baseline.tactics.coachClutch } : {}) };
  const target = tactics.clutch?.atoPrimaryTargetPlayerId;
  if (target?.mode === 'USER_LOCKED' && target.value !== 'BEST_CLUTCH_SCORER' && !baseline.players.some(p => p.playerId === target.value)) tactics.clutch = { ...tactics.clutch, atoPrimaryTargetPlayerId: { mode: 'USER_LOCKED', value: 'BEST_CLUTCH_SCORER' } };
  return { ...baseline, tactics,
    rotation };
}
