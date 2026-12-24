import { DEFENSE_SCHEMES, FOUL_TROUBLE_TACTICS, HELP_POLICIES, PLAYBOOKS, REBOUND_POLICIES, SCHEME_TACTIC_KEYS, TRANSITION_POLICIES,
  type ClutchGamePlanConfig, type HybridPolicy, type PlayerSimView, type TeamSnapshot, type TeamTactics } from '@nba/engine';
import { rosterSlot, rotationPlan, saveMeta, teamTactics, type RotationEntry, type SaveHandle } from '@nba/schema';
import { OFFENSIVE_SYSTEMS, TEMPOS, type OffensiveSystem } from '@nba/schema/enums';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { savedMetaColumns } from './settingsMemo.js';

/**
 * The head coach's standing game plan: tactics (tempo, shot profile) and a rotation (starters,
 * roles, target minutes). Only the settings the engine simulates are exposed; the rest of the
 * team_tactics row keeps neutral defaults until the engine models them.
 */

export type Tempo = (typeof TEMPOS)[number];
export const TEMPO_VALUE: Readonly<Record<Tempo, number>> = { VERY_SLOW: 0.9, SLOW: 0.95, NORMAL: 1, FAST: 1.05, VERY_FAST: 1.1 };
/** Shot profile −2…+2 (paint-first … let it fly) → engine three-point bias. */
export const SHOT_PROFILE_BIAS = 0.06;
export const MAX_MINUTES = 42;
export const GAME_MINUTES = 240;

export interface GamePlanTactics {
  tempo: Tempo;
  offensiveScheme?: OffensiveSystem | null;
  /** −2 (attack the paint) … 0 (balanced) … +2 (let it fly). */
  shotProfile: number;
  pnrHuntPolicy?: TeamTactics['pnrHuntPolicy'];
  pnrCoverageScheme?: TeamTactics['pnrCoverageScheme'];
  defenseScheme?: TeamTactics['defenseScheme'];
  helpPolicy?: TeamTactics['helpPolicy'];
  playbook?: TeamTactics['playbook'];
  isoHunt?: boolean;
  transitionPolicy?: TeamTactics['transitionPolicy'];
  reboundPolicy?: TeamTactics['reboundPolicy'];
  foulTroublePolicy?: TeamTactics['foulTroublePolicy'];
  clutch?: ClutchGamePlanConfig;
}

export interface GamePlanRotationEntry {
  playerId: string;
  role: 'STARTER' | 'ROTATION' | 'DNP_CD';
  targetMinutes: number;
}

export const DEFAULT_TACTICS: GamePlanTactics = { tempo: 'NORMAL', shotProfile: 0 };

export class GamePlanError extends Error {
  constructor(public readonly statusCode: 400 | 403 | 404, message: string) {
    super(message);
  }
}

export function loadTactics(save: SaveHandle, teamId: string): GamePlanTactics {
  const row = save.db.select().from(teamTactics).where(and(eq(teamTactics.teamId, teamId), isNull(teamTactics.gameId)))
    .orderBy(desc(teamTactics.version)).get();
  if (!row) return { ...DEFAULT_TACTICS };
  const stored = row.lateGame;
  return {
    tempo: row.tempo, shotProfile: Math.round(row.shotProfile),
    ...(typeof stored.offensiveScheme === 'string' && OFFENSIVE_SYSTEMS.includes(stored.offensiveScheme as OffensiveSystem) ? { offensiveScheme: stored.offensiveScheme as OffensiveSystem } : {}),
    pnrHuntPolicy: (stored.pnrHuntPolicy as GamePlanTactics['pnrHuntPolicy']) ?? (row.huntMismatch ? 'WEAKEST_PERIMETER_DEFENDER' : 'NONE'),
    pnrCoverageScheme: row.pnrCoverage === 'SWITCH' ? 'SWITCH_ALL' : row.pnrCoverage === 'BLITZ' ? 'BLITZ_AND_RECOVER' : row.pnrCoverage === 'ICE' ? 'ICE_SIDE_PNR' : row.pnrCoverage === 'HEDGE' ? 'HIGH_HEDGE' : 'DROP',
    ...(stored.clutch ? { clutch: stored.clutch as ClutchGamePlanConfig } : {}),
    ...loadSchemeTactics(row.defenseBase, row.reboundStrategy, row.foulTroublePolicy, stored),
  };
}

/** Wave-1 settings; neutral and unmodelled stored values are left absent so older plans build identical snapshots. */
function loadSchemeTactics(defenseBase: string, reboundStrategy: string, foulTrouble: string, stored: Record<string, unknown>): Partial<GamePlanTactics> {
  const chosen = <T extends string>(allowed: readonly T[], value: unknown): T | undefined => allowed.indexOf(value as T) > 0 ? value as T : undefined;
  const defenseScheme = chosen(DEFENSE_SCHEMES, defenseBase), helpPolicy = chosen(HELP_POLICIES, stored.helpPolicy),
    playbook = chosen(PLAYBOOKS, stored.playbook), transitionPolicy = chosen(TRANSITION_POLICIES, stored.transitionPolicy),
    // REBOUND_POLICIES starts with the neutral NORMAL, like the other lists.
    reboundPolicy = chosen(REBOUND_POLICIES, reboundStrategy), foulTroublePolicy = chosen(FOUL_TROUBLE_TACTICS, foulTrouble);
  return {
    ...(defenseScheme ? { defenseScheme } : {}), ...(helpPolicy ? { helpPolicy } : {}), ...(playbook ? { playbook } : {}),
    ...(stored.isoHunt === true ? { isoHunt: true } : {}), ...(transitionPolicy ? { transitionPolicy } : {}),
    ...(reboundPolicy ? { reboundPolicy } : {}), ...(foulTroublePolicy ? { foulTroublePolicy } : {}),
  };
}

export function engineTactics(t: GamePlanTactics): TeamTactics {
  return { tempo: TEMPO_VALUE[t.tempo], threePointBias: Math.max(-0.2, Math.min(0.2, t.shotProfile * SHOT_PROFILE_BIAS)),
    ...(t.pnrHuntPolicy !== undefined ? { pnrHuntPolicy: t.pnrHuntPolicy } : {}),
    ...(t.pnrCoverageScheme !== undefined ? { pnrCoverageScheme: t.pnrCoverageScheme } : {}),
    ...(t.clutch ? { clutch: t.clutch } : {}),
    ...Object.fromEntries(SCHEME_TACTIC_KEYS.filter(key => t[key] !== undefined).map(key => [key, t[key]])),
  };
}

export function loadRotation(save: SaveHandle, teamId: string): GamePlanRotationEntry[] | null {
  const row = save.db.select().from(rotationPlan).where(and(eq(rotationPlan.teamId, teamId), isNull(rotationPlan.gameId))).get();
  if (!row || row.autoSubs) return null;
  return row.entries.map((e) => ({ playerId: e.playerId, role: e.role === 'STARTER' ? 'STARTER' : e.targetMinutes > 0 ? 'ROTATION' : 'DNP_CD', targetMinutes: e.targetMinutes }));
}

export function saveTactics(save: SaveHandle, teamId: string, input: unknown): void {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new GamePlanError(400, 'tactics must be an object');
  const previous = loadTactics(save, teamId);
  const incoming = input as Partial<GamePlanTactics>;
  const t = { ...previous, ...incoming } as GamePlanTactics;
  if (incoming.clutch && typeof incoming.clutch === 'object' && !Array.isArray(incoming.clutch)) t.clutch = { ...previous.clutch, ...incoming.clutch };
  if (!TEMPOS.includes(t.tempo)) throw new GamePlanError(400, `tempo must be one of ${TEMPOS.join(', ')}`);
  if (t.offensiveScheme !== undefined && t.offensiveScheme !== null && !OFFENSIVE_SYSTEMS.includes(t.offensiveScheme)) throw new GamePlanError(400, 'Invalid offensive scheme.');
  if (!Number.isInteger(t.shotProfile) || t.shotProfile < -2 || t.shotProfile > 2) throw new GamePlanError(400, 'shotProfile must be an integer from -2 to 2');
  if (t.pnrHuntPolicy !== undefined && !['NONE', 'WEAKEST_PERIMETER_DEFENDER', 'SLOW_FOOTED_BIG', 'PLAYER_IN_FOUL_TROUBLE'].includes(t.pnrHuntPolicy)) throw new GamePlanError(400, 'invalid PnR hunt policy');
  if (t.pnrCoverageScheme !== undefined && !['DROP', 'SWITCH_ALL', 'BLITZ_AND_RECOVER', 'ICE_SIDE_PNR', 'HIGH_HEDGE'].includes(t.pnrCoverageScheme)) throw new GamePlanError(400, 'invalid PnR coverage scheme');
  if (t.defenseScheme !== undefined && !DEFENSE_SCHEMES.includes(t.defenseScheme)) throw new GamePlanError(400, 'invalid defense scheme');
  if (t.helpPolicy !== undefined && !HELP_POLICIES.includes(t.helpPolicy)) throw new GamePlanError(400, 'invalid help policy');
  if (t.playbook !== undefined && !PLAYBOOKS.includes(t.playbook)) throw new GamePlanError(400, 'invalid playbook');
  if (t.isoHunt !== undefined && typeof t.isoHunt !== 'boolean') throw new GamePlanError(400, 'isoHunt must be a boolean');
  if (t.transitionPolicy !== undefined && !TRANSITION_POLICIES.includes(t.transitionPolicy)) throw new GamePlanError(400, 'invalid transition policy');
  if (t.reboundPolicy !== undefined && !REBOUND_POLICIES.includes(t.reboundPolicy)) throw new GamePlanError(400, 'invalid rebound policy');
  if (t.foulTroublePolicy !== undefined && !FOUL_TROUBLE_TACTICS.includes(t.foulTroublePolicy)) throw new GamePlanError(400, 'invalid foul trouble policy');
  const target = incoming.clutch?.atoPrimaryTargetPlayerId;
  const priorTarget = previous.clutch?.atoPrimaryTargetPlayerId;
  const unchangedTarget = target?.mode === 'USER_LOCKED' && priorTarget?.mode === 'USER_LOCKED' && target.value === priorTarget.value;
  if (t.clutch !== undefined) validateClutchConfig(save, teamId, t.clutch, Boolean(target && !unchangedTarget));
  const date = savedMetaColumns(save).currentDate;
  const last = save.db.select().from(teamTactics).where(eq(teamTactics.teamId, teamId)).orderBy(desc(teamTactics.version)).get();
  save.sqlite.transaction(() => {
    if (last && !last.activeTo) save.db.update(teamTactics).set({ activeTo: date }).where(eq(teamTactics.id, last.id)).run();
    save.db.insert(teamTactics).values({
      id: `tactics-${teamId}-${(last?.version ?? 0) + 1}`, teamId, version: (last?.version ?? 0) + 1, gameId: null,
      offensiveSystem: 'READ_AND_REACT', tempo: t.tempo, actionWeights: {}, shotProfile: t.shotProfile, reboundStrategy: t.reboundPolicy ?? 'NORMAL',
      huntMismatch: t.pnrHuntPolicy !== undefined && t.pnrHuntPolicy !== 'NONE', focusPlayers: [], avoidPlayers: [], pnrCoverage: t.pnrCoverageScheme === 'SWITCH_ALL' ? 'SWITCH' : t.pnrCoverageScheme === 'BLITZ_AND_RECOVER' ? 'BLITZ' : t.pnrCoverageScheme === 'ICE_SIDE_PNR' ? 'ICE' : t.pnrCoverageScheme === 'HIGH_HEDGE' ? 'HEDGE' : 'DROP', perPlayerCoverageOverride: null, defenseBase: t.defenseScheme ?? 'MAN',
      press: 'NONE', pressTrigger: null, helpAggression: 50, physicality: 50, contestStyle: 50, doubleTeamTargets: [], matchupOverrides: [],
      hidePlayerIds: [], lateGame: { pnrHuntPolicy: t.pnrHuntPolicy ?? 'NONE', ...(t.helpPolicy && t.helpPolicy !== 'STANDARD' ? { helpPolicy: t.helpPolicy } : {}), ...(t.playbook && t.playbook !== 'BALANCED' ? { playbook: t.playbook } : {}), ...(t.isoHunt ? { isoHunt: true } : {}), ...(t.transitionPolicy && t.transitionPolicy !== 'STANDARD' ? { transitionPolicy: t.transitionPolicy } : {}), ...(t.offensiveScheme ? { offensiveScheme: t.offensiveScheme } : {}), ...(t.clutch ? { clutch: t.clutch } : {}) }, foulTroublePolicy: t.foulTroublePolicy ?? 'STANDARD', timeoutPolicy: { stopRunThreshold: 8, saveForLateGame: 2 },
      activeFrom: date, activeTo: null,
    }).run();
  })();
}

function validateClutchConfig(save: SaveHandle, teamId: string, config: ClutchGamePlanConfig, validateTargetRoster: boolean): void {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new GamePlanError(400, 'clutch must be an object');
  const validate = (policy: HybridPolicy<unknown> | undefined, accepts: (value: unknown) => boolean): void => {
    if (policy === undefined) return;
    if (!policy || typeof policy !== 'object' || Array.isArray(policy) || (policy.mode !== 'AUTO_COACH' && policy.mode !== 'USER_LOCKED')) throw new GamePlanError(400, 'invalid clutch policy mode');
    if (policy.mode === 'USER_LOCKED' && !accepts(policy.value)) throw new GamePlanError(400, 'invalid locked clutch policy value');
  };
  validate(config.twoForOnePolicy, value => typeof value === 'boolean');
  validate(config.foulUpThreePolicy, value => typeof value === 'string' && ['ALWAYS', 'NEVER', 'UNDER_7_SEC_NO_TIMEOUTS'].includes(value));
  validate(config.atoPrimaryTargetPlayerId, value => typeof value === 'string' && value.trim().length > 0 && (!validateTargetRoster || value === 'BEST_CLUTCH_SCORER' || Boolean(save.db.select().from(rosterSlot).where(and(eq(rosterSlot.teamId, teamId), eq(rosterSlot.playerId, value))).get())));
}

/** Validate and store the standing rotation; null hands the rotation back to the coaching staff. */
export function saveRotation(save: SaveHandle, teamId: string, entries: GamePlanRotationEntry[] | null): void {
  const date = savedMetaColumns(save).currentDate;
  const existing = save.db.select().from(rotationPlan).where(and(eq(rotationPlan.teamId, teamId), isNull(rotationPlan.gameId))).get();
  if (entries === null) {
    if (existing) save.db.update(rotationPlan).set({ autoSubs: true, updatedAt: date }).where(eq(rotationPlan.id, existing.id)).run();
    return;
  }
  const roster = new Set(save.db.select({ id: rosterSlot.playerId }).from(rosterSlot).where(eq(rosterSlot.teamId, teamId)).all().map((r) => r.id));
  const seen = new Set<string>();
  for (const e of entries) {
    if (!roster.has(e.playerId)) throw new GamePlanError(400, `${e.playerId} is not on ${teamId}`);
    if (seen.has(e.playerId)) throw new GamePlanError(400, `${e.playerId} appears twice`);
    seen.add(e.playerId);
    if (!['STARTER', 'ROTATION', 'DNP_CD'].includes(e.role)) throw new GamePlanError(400, `invalid role for ${e.playerId}`);
    if (!Number.isFinite(e.targetMinutes) || e.targetMinutes < 0 || e.targetMinutes > MAX_MINUTES) throw new GamePlanError(400, `minutes for ${e.playerId} must be 0–${MAX_MINUTES}`);
    if (e.role === 'STARTER' && e.targetMinutes < 10) throw new GamePlanError(400, 'starters need at least 10 minutes');
    if (e.role === 'DNP_CD' && e.targetMinutes > 0) throw new GamePlanError(400, `${e.playerId} is out of the rotation but has minutes`);
  }
  if (entries.filter((e) => e.role === 'STARTER').length !== 5) throw new GamePlanError(400, 'pick exactly five starters');
  const total = entries.reduce((s, e) => s + e.targetMinutes, 0);
  if (Math.abs(total - GAME_MINUTES) > 1) throw new GamePlanError(400, `minutes must total ${GAME_MINUTES} (got ${Math.round(total)})`);
  const stored: RotationEntry[] = entries.map((e) => ({ playerId: e.playerId, role: e.role, targetMinutes: e.targetMinutes, restThreshold: 60, closingLineup: false }));
  if (existing) save.db.update(rotationPlan).set({ entries: stored, autoSubs: false, updatedAt: date }).where(eq(rotationPlan.id, existing.id)).run();
  else save.db.insert(rotationPlan).values({ id: `rotation-${teamId}`, teamId, gameId: null, entries: stored, grid: null, autoSubs: false, updatedAt: date }).run();
}

/**
 * Turn the coach's rotation into tonight's engine plan. Unavailable players drop out; an injured
 * starter is replaced by the healthy reserve with the most planned minutes (then the best
 * fallback-rotation player); missing minutes are shared out in proportion and capped at 42.
 * Returns null when too few planned players are available, so the staff's default takes over.
 */
export function applyRotation(plan: readonly GamePlanRotationEntry[], players: readonly PlayerSimView[], fallback: TeamSnapshot['rotation']): TeamSnapshot['rotation'] | null {
  const available = new Set(players.filter((p) => p.available).map((p) => p.playerId));
  const active = plan.filter((e) => available.has(e.playerId) && e.targetMinutes > 0);
  const starters = active.filter((e) => e.role === 'STARTER').map((e) => e.playerId);
  const reserves = [
    ...active.filter((e) => e.role !== 'STARTER').sort((a, b) => b.targetMinutes - a.targetMinutes).map((e) => e.playerId),
    ...fallback.players.map((e) => e.playerId).filter((id) => available.has(id) && !active.some((e) => e.playerId === id)),
  ];
  while (starters.length < 5 && reserves.length) starters.push(reserves.shift()!);
  if (starters.length < 5) return null;

  const minutes = new Map(active.map((e) => [e.playerId, e.targetMinutes]));
  for (const id of starters) if (!minutes.has(id)) minutes.set(id, fallback.players.find((e) => e.playerId === id)?.targetMinutes || 20);
  // Share out the gap (injuries) proportionally, respecting the per-player cap.
  for (let i = 0; i < 5; i++) {
    const total = [...minutes.values()].reduce((s, m) => s + m, 0);
    const gap = GAME_MINUTES - total;
    if (Math.abs(gap) < 0.01) break;
    const room = [...minutes].filter(([, m]) => (gap > 0 ? m < MAX_MINUTES : m > 0));
    const base = room.reduce((s, [, m]) => s + m, 0);
    if (!base) break;
    for (const [id, m] of room) minutes.set(id, Math.min(MAX_MINUTES, Math.max(0, m + (gap * m) / base)));
  }
  return { players: [...minutes].map(([playerId, targetMinutes]) => ({ playerId, targetMinutes, starter: starters.includes(playerId) })) };
}
