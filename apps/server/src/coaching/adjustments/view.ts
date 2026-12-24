import { saveMeta, season, type SaveHandle } from '@nba/schema';
import { sql } from 'drizzle-orm';
import { GamePlanError, loadTactics, saveTactics, type GamePlanTactics } from '../../save/gamePlan.js';
import { loadDelegation } from '../delegation.js';
import { teamSnapshots } from './week.js';
import { applyTacticalLayer } from './layer.js';
import { readAdjustments, updateTeamAdjustments, type AdjustmentEvent, type Lever } from './state.js';
import { LEVER_LABELS, valueLabel } from './notes.js';
export { LEVER_LABELS, valueLabel, boxScoreAdjustmentNote, adjustmentsOnDate } from './notes.js';

/** Coach's Board "Adjustments" section, the full-GM one-click apply, and the box-score line (Step 4). */
export interface AdjustmentsView {
  mode: 'AUTO' | 'SUGGEST';
  active: { lever: Lever; label: string; change: string; appliedOn: string; gamesSince: number; reason: string }[];
  suggestion: { lever: Lever; label: string; change: string; suggestedOn: string; reason: string } | null;
  history: { date: string; kind: AdjustmentEvent['kind']; label: string; change: string | null; reason: string }[];
  frozenOn: string | null;
}

const year = (save: SaveHandle) => save.db.select({ s: sql<number>`max(${season.season})` }).from(season).get()?.s ?? null;

export function adjustmentsView(save: SaveHandle, teamId: string): AdjustmentsView | null {
  const s = year(save);
  if (s === null) return null;
  const doc = readAdjustments(save, s);
  const state = doc.teams[teamId];
  const user = save.db.select({ u: saveMeta.userTeamId }).from(saveMeta).get()?.u ?? null;
  const mode = teamId === user && loadDelegation(save, teamId).mode === 'NO_COACH_CONTROL' ? 'SUGGEST' : 'AUTO';
  const gp = teamSnapshots(save, s).get(teamId)?.gp ?? 0;
  return {
    mode,
    active: Object.values(state?.active ?? {}).map(a => ({ lever: a!.lever, label: LEVER_LABELS[a!.lever], change: valueLabel(a!.lever, a!.value), appliedOn: a!.appliedOn, gamesSince: Math.max(0, gp - a!.appliedAtGp), reason: a!.reason })),
    suggestion: state?.pendingSuggestion ? { lever: state.pendingSuggestion.lever, label: LEVER_LABELS[state.pendingSuggestion.lever], change: valueLabel(state.pendingSuggestion.lever, state.pendingSuggestion.value),
      suggestedOn: state.pendingSuggestion.suggestedOn, reason: state.pendingSuggestion.reason } : null,
    history: doc.log.filter(e => e.teamId === teamId && e.kind !== 'SUGGEST').slice(-12).reverse()
      .map(e => ({ date: e.date, kind: e.kind, label: e.lever ? LEVER_LABELS[e.lever] : e.kind === 'FREEZE' ? 'Postseason baseline' : 'New head coach', change: e.lever && e.to !== null ? valueLabel(e.lever, e.to) : null, reason: e.reason })),
    frozenOn: state?.frozenOn ?? null,
  };
}

/** Full-GM user team: apply the coach's pending suggestion to the GM's saved tactics in one step. */
export function applyCoachSuggestion(save: SaveHandle, teamId: string): void {
  const meta = save.db.select({ u: saveMeta.userTeamId, d: saveMeta.currentDate }).from(saveMeta).get();
  if (!meta || teamId !== meta.u) throw new GamePlanError(403, 'You can only apply suggestions for your own team');
  if (loadDelegation(save, teamId).mode !== 'NO_COACH_CONTROL') throw new GamePlanError(400, 'Your coach applies adjustments himself in this control mode.');
  const s = year(save);
  const pending = s === null ? null : readAdjustments(save, s).teams[teamId]?.pendingSuggestion ?? null;
  if (s === null || !pending) throw new GamePlanError(404, 'No pending coach suggestion');
  save.sqlite.transaction(() => {
    const current = loadTactics(save, teamId);
    const next: GamePlanTactics = applyTacticalLayer(current, { [pending.lever]: { lever: pending.lever, value: pending.value, appliedOn: meta.d, appliedAtGp: 0, snapshot: undefined as never, trigger: pending.trigger, reason: pending.reason } });
    saveTactics(save, teamId, { tempo: next.tempo, shotProfile: next.shotProfile, ...(next.pnrCoverageScheme ? { pnrCoverageScheme: next.pnrCoverageScheme } : {}), ...(next.pnrHuntPolicy ? { pnrHuntPolicy: next.pnrHuntPolicy } : {}), ...(next.helpPolicy ? { helpPolicy: next.helpPolicy } : {}), ...(next.transitionPolicy ? { transitionPolicy: next.transitionPolicy } : {}) });
    updateTeamAdjustments(save, s, teamId, st => ({ ...st, pendingSuggestion: null }), [{ id: `${s}:${teamId}:${meta.d}:ACCEPT_SUGGESTION:${pending.lever}`, teamId, coachId: null,
      date: meta.d, kind: 'ACCEPT_SUGGESTION', lever: pending.lever, from: null, to: pending.value, trigger: pending.trigger, reason: `GM applied the coach's suggestion: ${pending.reason}` }]);
  }).immediate();
}

