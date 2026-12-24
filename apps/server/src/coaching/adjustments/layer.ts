import { saveMeta, season, type SaveHandle } from '@nba/schema';
import { sql } from 'drizzle-orm';
import type { GamePlanTactics } from '../../save/gamePlan.js';
import { savedSettingsIfAny } from '../../save/settingsMemo.js';
import { readAdjustments, type ActiveAdjustment, type Lever } from './state.js';

/**
 * Game-plan resolution order (Step 3): coach base plan → regular-season adjustments (this layer) → GM locks and
 * guardrails (shared control) → playoff series adjustments (applyPlayoffDynamics, per series, on top of the
 * frozen regular-season layer). A full-GM user team never receives the layer: its coach only suggests.
 */
const TEMPO_ORDER = ['VERY_SLOW', 'SLOW', 'NORMAL', 'FAST', 'VERY_FAST'] as const;
export const AGE_TILT_TRUST = 25;

type Layer = Partial<Record<Lever, ActiveAdjustment>>;
const NONE: Layer = Object.freeze({});

function currentSeason(save: SaveHandle): number | null {
  return (save.db.select({ s: sql<number>`max(${season.season})` }).from(season).get()?.s as number | null) ?? null;
}

/** The active adjustments the team's games use today ({} for a full-GM user team or before any review). */
export function adjustmentLayer(save: SaveHandle, teamId: string): Layer {
  const year = currentSeason(save);
  if (year === null) return NONE;
  const active = readAdjustments(save, year).teams[teamId]?.active;
  if (!active || !Object.keys(active).length) return NONE;
  const user = save.db.select({ u: saveMeta.userTeamId }).from(saveMeta).get()?.u ?? null;
  if (teamId !== user) return active;
  const config = (savedSettingsIfAny(save)?.coachingDelegation as Record<string, { mode?: string; tacticLocks?: string[] }> | undefined)?.[teamId];
  if (!config?.mode || config.mode === 'NO_COACH_CONTROL') return NONE;
  if (config.mode !== 'SEMI_COLLABORATIVE') return active;
  const lockedKeys = new Set(config.tacticLocks ?? []);
  const lockOf: Partial<Record<Lever, string>> = { TEMPO: 'tempo', SHOT_MIX: 'shotProfile', PNR_COVERAGE: 'pnrCoverageScheme', PNR_HUNT: 'pnrHuntPolicy', HELP: 'helpPolicy', TRANSITION: 'transitionPolicy' };
  return Object.fromEntries(Object.entries(active).filter(([lever]) => !lockedKeys.has(lockOf[lever as Lever] ?? ''))) as Layer;
}

/** Base tactics with the tactical deltas applied: one step from base at most, inside the plan's legal range. */
export function applyTacticalLayer(base: GamePlanTactics, layer: Layer): GamePlanTactics {
  if (layer === NONE || !Object.keys(layer).length) return base;
  const out: GamePlanTactics = { ...base };
  const tempo = layer.TEMPO?.value;
  if (typeof tempo === 'number') out.tempo = TEMPO_ORDER[Math.max(0, Math.min(4, TEMPO_ORDER.indexOf(base.tempo) + tempo))]!;
  const shot = layer.SHOT_MIX?.value;
  if (typeof shot === 'number') out.shotProfile = Math.max(-2, Math.min(2, base.shotProfile + shot));
  const coverage = layer.PNR_COVERAGE?.value;
  if (typeof coverage === 'string') out.pnrCoverageScheme = coverage as GamePlanTactics['pnrCoverageScheme'];
  if (layer.PNR_HUNT?.value === true) out.pnrHuntPolicy = 'WEAKEST_PERIMETER_DEFENDER';
  const help = layer.HELP?.value;
  if (typeof help === 'string') out.helpPolicy = help as GamePlanTactics['helpPolicy'];
  const transition = layer.TRANSITION?.value;
  if (typeof transition === 'string') out.transitionPolicy = transition as GamePlanTactics['transitionPolicy'];
  return out;
}

/** Rotation depth with ROTATION_SIZE applied (8–11). */
export const adjustedDepth = (depth: number, layer: Layer) =>
  typeof layer.ROTATION_SIZE?.value === 'number' ? Math.max(8, Math.min(11, depth + layer.ROTATION_SIZE.value)) : depth;
/** Youth trust with AGE_TILT applied (the ±15% minute-weight cap in ageBiasedRotation still binds). */
export const adjustedYouthTrust = (trust: number, layer: Layer) =>
  typeof layer.AGE_TILT?.value === 'number' ? Math.max(0, Math.min(100, trust + layer.AGE_TILT.value * AGE_TILT_TRUST)) : trust;
