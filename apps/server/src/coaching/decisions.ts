import type { TeamSnapshot, TeamTactics } from '@nba/engine';
import { saveMeta, type SaveHandle } from '@nba/schema';
import { getCoachProfile } from './coachService.js';
import { loadDelegation, type DelegationConfig } from './delegation.js';

export interface CoachingDecisionPlan {
  tactics: TeamTactics;
  rotation: TeamSnapshot['rotation'];
  players: readonly { playerId: string; name: string; available: boolean }[];
}
export interface CoachDecisionReceipt {
  id: string; teamId: string; coachId: string; coachName: string; season: number; date: string;
  kind: 'WEEKLY' | 'PLAYOFF'; gameId?: string; seriesId?: string;
  tactics: TeamTactics;
  rotation: { playerId: string; name: string; starter: boolean; targetMinutes: number }[];
  explanations: string[]; conflicts: string[];
}
interface CoverageReceipt { gameId: string; date: string; coverage: NonNullable<TeamTactics['pnrCoverageScheme']> }
interface Decisions { version: 1; history: Record<string, CoachDecisionReceipt>; coverage: Record<string, CoverageReceipt> }
function state(save: SaveHandle): Decisions {
  return save.db.select().from(saveMeta).get()!.settings.coachingDecisions as Decisions ?? { version: 1, history: {}, coverage: {} };
}
export function readCoachDecisions(save: SaveHandle, teamId: string, limit = 12): CoachDecisionReceipt[] {
  return Object.values(state(save).history).filter(r => r.teamId === teamId).sort((a,b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id)).slice(0, limit);
}
export function priorSeriesCoverage(save: SaveHandle, teamId: string, seriesId: string): CoverageReceipt | null {
  const coachId = loadDelegation(save, teamId).coachId;
  return state(save).coverage[`${seriesId}:${teamId}:${coachId}`] ?? null;
}
export function coachingGuardrailConflicts(config: DelegationConfig, plan: CoachingDecisionPlan): string[] {
  if (config.mode !== 'SEMI_COLLABORATIVE') return [];
  const people = new Map(plan.players.map(p => [p.playerId,p])), minutes = new Map(plan.rotation.players.map(p => [p.playerId,p.targetMinutes]));
  const conflicts: string[] = [];
  for (const id of config.startingFive) if (!people.get(id)?.available) conflicts.push(`${people.get(id)?.name ?? 'Locked starter'} is unavailable; the starter lock cannot apply.`);
  for (const [id,floor] of Object.entries(config.minimumMinutes)) {
    const name = people.get(id)?.name ?? 'Locked player';
    if (!people.get(id)?.available) conflicts.push(`${name} is unavailable; the ${floor}-minute floor cannot apply.`);
    else if ((minutes.get(id) ?? 0) + 1e-8 < floor) conflicts.push(`${name}: active plan has ${(minutes.get(id) ?? 0).toFixed(1)} minutes against your ${floor}-minute floor.`);
  }
  return conflicts;
}

/** Observation of an already resolved plan, in the game's writer transaction. Never edits GM settings. */
export function recordCoachDecision(save: SaveHandle, input: { teamId: string; season: number; date: string; kind: CoachDecisionReceipt['kind']; plan: CoachingDecisionPlan; gameId?: string; seriesId?: string }): boolean {
  const meta = save.db.select().from(saveMeta).get()!, config = loadDelegation(save, input.teamId);
  const observesCoverage = input.kind === 'PLAYOFF' && !!input.gameId && !!input.seriesId;
  const recordsHistory = input.teamId === meta.userTeamId && config.mode !== 'NO_COACH_CONTROL';
  if (!observesCoverage && !recordsHistory) return false;
  const before = state(save), next: Decisions = { ...before, history: { ...before.history }, coverage: { ...before.coverage } };
  let changed = false;
  if (observesCoverage) {
    const key = `${input.seriesId}:${input.teamId}:${config.coachId}`;
    if (before.coverage[key]?.gameId !== input.gameId && (!before.coverage[key] || before.coverage[key]!.date < input.date)) {
      next.coverage[key] = { gameId: input.gameId!, date: input.date, coverage: input.plan.tactics.pnrCoverageScheme ?? 'DROP' };
      changed = true;
    }
  }
  const id = `${input.kind}:${input.teamId}:${config.coachId}:${input.gameId ?? input.date}`;
  if (recordsHistory && !before.history[id]) {
    const names = new Map(input.plan.players.map(p => [p.playerId,p.name]));
    next.history[id] = { id, teamId: input.teamId, coachId: config.coachId, coachName: getCoachProfile(save, input.teamId).headCoachName, season: input.season,
      date: input.date, kind: input.kind, ...(input.gameId ? { gameId: input.gameId } : {}), ...(input.seriesId ? { seriesId: input.seriesId } : {}),
      tactics: structuredClone(input.plan.tactics), rotation: input.plan.rotation.players.map(p => ({ ...p, name: names.get(p.playerId) ?? 'Unavailable player' })),
      explanations: [input.kind === 'PLAYOFF' ? 'The recorded game plan includes the applied series adjustments and GM guardrails.' : 'The coach’s active weekly plan, after availability and GM guardrails.'],
      conflicts: coachingGuardrailConflicts(config, input.plan) };
    changed = true;
  }
  if (changed) {
    const fresh = save.db.select().from(saveMeta).get()!.settings;
    save.db.update(saveMeta).set({ settings: { ...fresh, coachingDecisions: next } }).run();
  }
  return changed;
}
