import type { SaveHandle } from '@nba/schema';
import type { SeasonFrozenPicksAssessment } from './frozenPicks.js';
import { offseasonSettings } from './store.js';

/**
 * Lifecycle-recorded frozen-pick state, replayed from the saved `frozenPickAssessments` (one record
 * per closed season, written in the season-close transaction). This is the evidence that separates
 * flags the game itself produced (B8 lifecycle) from unsupported imported or hand-edited flags.
 *
 * Kept free of heavier offseason imports so `save/pickSource.ts` can read it without a module cycle.
 */
export type RecordedFrozenPickState = 'FROZEN' | 'MOVED_TO_END' | 'UNFROZEN';

export interface RecordedFrozenPick {
  pickId: string;
  /** Season whose close froze the pick (the evaluation window is trigger + 1 .. trigger + 4). */
  triggerSeason: number;
  /** The lifecycle inserted this pick record because the save had no record for it yet. */
  created: boolean;
  state: RecordedFrozenPickState;
  /** Season of the latest decision (freeze, drop to #30 or unfreeze). */
  decidedSeason: number;
}

export function savedFrozenPickAssessments(save: SaveHandle): SeasonFrozenPicksAssessment[] {
  const all = (offseasonSettings(save).frozenPickAssessments ?? {}) as Record<string, SeasonFrozenPicksAssessment>;
  return Object.values(all).filter((a) => a?.version === 1).sort((a, b) => a.season - b.season);
}

/** Minimal view of `offseason.frozenPickRepairs` (Task 2H, `frozenPickRepair.ts`) needed for replay. */
interface RepairReplay { pickId: string; triggerSeason: number; action: string; appliedAfterSeason: number }

/**
 * Replays every saved assessment in season order. Picks never touched by the lifecycle are absent.
 * U16 append-only repairs replay right after the assessment they followed: a REFREEZE restores FROZEN
 * with the original trigger (the original UNFROZEN receipt is kept; the repair supersedes it).
 */
export function recordedFrozenPicks(save: SaveHandle): Map<string, RecordedFrozenPick> {
  const out = new Map<string, RecordedFrozenPick>();
  const repairs = Object.values(((offseasonSettings(save) as { frozenPickRepairs?: Record<string, RepairReplay> }).frozenPickRepairs ?? {}))
    .filter((r) => r.action === 'REFREEZE' || r.action === 'REFREEZE_CONFLICT');
  for (const a of savedFrozenPickAssessments(save)) {
    replayAssessment(out, a);
    for (const r of repairs.filter((x) => x.appliedAfterSeason === a.season).sort((x, y) => x.pickId.localeCompare(y.pickId))) {
      const prior = out.get(r.pickId);
      if (prior) out.set(r.pickId, { ...prior, triggerSeason: r.triggerSeason, state: 'FROZEN', decidedSeason: a.season });
    }
  }
  return out;
}

function replayAssessment(out: Map<string, RecordedFrozenPick>, a: SeasonFrozenPicksAssessment): void {
  for (const f of a.frozenPicks) {
    const prior = out.get(f.pickId);
    out.set(f.pickId, { pickId: f.pickId, triggerSeason: a.season, created: (prior?.created ?? false) || !!f.created, state: 'FROZEN', decidedSeason: a.season });
  }
  for (const p of a.penaltyPicks) {
    const prior = out.get(p.pickId);
    if (prior) out.set(p.pickId, { ...prior, state: 'MOVED_TO_END', decidedSeason: a.season });
  }
  for (const u of a.unfrozenPicks) {
    const prior = out.get(u.pickId);
    if (prior) out.set(u.pickId, { ...prior, state: 'UNFROZEN', decidedSeason: a.season });
  }
}

/** The exact `draft_pick` flags a recorded lifecycle state implies. */
export function recordedPickFlags(r: RecordedFrozenPick): { frozenTriggerSeason: number | null; frozenPermanent: boolean; penaltyMoveToEnd: boolean } {
  switch (r.state) {
    case 'FROZEN':
      return { frozenTriggerSeason: r.triggerSeason, frozenPermanent: false, penaltyMoveToEnd: false };
    case 'MOVED_TO_END':
      return { frozenTriggerSeason: r.triggerSeason, frozenPermanent: true, penaltyMoveToEnd: true };
    case 'UNFROZEN':
      return { frozenTriggerSeason: null, frozenPermanent: false, penaltyMoveToEnd: false };
  }
}
