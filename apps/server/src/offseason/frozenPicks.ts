import {
  evaluateFrozenPickLifecycle,
  FROZEN_PICK_WINDOW,
  frozenPickDraftYear,
  type LeagueFinancials,
} from '@nba/cba';
import { draftPick, inboxMessage, saveMeta, team, type SaveHandle } from '@nba/schema';
import { and, asc, eq } from 'drizzle-orm';
import { savedApronHistory, savedApronStatus } from './apronHistory.js';
import { recordedFrozenPicks } from './frozenPickRecords.js';
import { applyLegacyUnfreezeRepairInTransaction } from './frozenPickRepair.js';
import { seasonLabel } from './options.js';
import { offseasonSettings, recordEvents, writeOffseasonSettings, type OffseasonEvent } from './store.js';
import { savedMetaColumnsIfAny } from '../save/settingsMemo.js';

export interface SeasonFrozenPicksAssessment {
  version: 1;
  season: number;
  date: string;
  /** `created`: the save had no record for this pick yet, so the closing transaction inserted it already frozen. */
  frozenPicks: { pickId: string; teamId: string; draftYear: number; created?: boolean }[];
  penaltyPicks: { pickId: string; teamId: string; draftYear: number; seasonsAbove: number[] }[];
  unfrozenPicks: { pickId: string; teamId: string; draftYear: number }[];
  /** Optional for older receipts. Proven triggers stay frozen while later-year evidence is missing. */
  unresolvedPicks?: { pickId: string; teamId: string; draftYear: number; unknownSeasons: number[]; reason: string }[];
}

/** Same id scheme as `fullPickSet` (`save/picks.ts`), which builds every save's pick window. */
export const ownFirstRoundPickId = (draftYear: number, teamId: string) => `${draftYear}-R1-${teamId}`;

/**
 * CBA Article VII §2(f) / User ruling B8: Frozen first-round pick lifecycle.
 *
 * Evaluated at each season close, inside the same IMMEDIATE closing transaction as
 * `assessSeasonTax` and `recordSeasonApronHistory`:
 * 1. Evaluates existing undecided frozen picks against their 4-season window from saved apron history.
 *    Only freezes this lifecycle recorded (a prior `frozenPickAssessments` entry with the same trigger
 *    season) are evaluated; an imported `frozen` marker has no verified trigger year or history, so it
 *    stays frozen untouched (fail closed).
 *    - Drop to #30: finishing above the Second Apron in 2 of the 4 seasons permanently locks the pick
 *      to the last slot (#30) and marks it permanently frozen.
 *    - Unfreeze: three proven below seasons make 2-of-4 impossible. Missing later assessments retain
 *      the freeze with a saved diagnostic, including after the four-season window ends.
 * 2. If a team finished season Y strictly above the Second Apron, its first-round pick in draft
 *    `frozenPickDraftYear(Y)` = Y + 8 (START-year labels) is frozen.
 *
 * PROVISIONAL, needs user review (A7): B8's "Y + 7" is read as an END-year label; §2(f)(2)(i) maps
 * cap year 2024-25 to the 2032 pick, which is 2024 + 8 here.
 *
 * Stable target asset: at the season-Y close the rolling trade window is Y + 1 .. Y + 7, so Y + 8
 * may not exist yet. The closing transaction then inserts that team's own first-round
 * record with the `fullPickSet` id (`Y+8-R1-TEAM`) and `frozenTriggerSeason` set in the same INSERT,
 * so the pick is never tradeable between creation and freeze. `save/pickInventory` reuses the saved
 * tuple when the window grows and cannot duplicate or unfreeze it. Every live
 * first-round record of that original team in that draft is frozen (an owed rollover included).
 *
 * Replay-safe and rollback-safe: idempotent via `frozenPickAssessments[season]`.
 */
export function evaluateSeasonFrozenPicks(
  save: SaveHandle,
  season: number,
  date: string,
  lf: LeagueFinancials,
): SeasonFrozenPicksAssessment | null {
  if (!save.sqlite.inTransaction) throw new Error('FROZEN_PICKS requires the season-close transaction.');
  if (offseasonSettings(save).frozenPickAssessments?.[season]) return null;
  // U16 (2H): repair unsupported legacy unfreezes at this transaction boundary first, so Part 1 re-evaluates
  // a re-frozen pick against real evidence in this same close.
  applyLegacyUnfreezeRepairInTransaction(save, date);

  const userTeamId = savedMetaColumnsIfAny(save)?.userTeamId ?? null;
  const events: OffseasonEvent[] = [];
  const penaltyPicks: SeasonFrozenPicksAssessment['penaltyPicks'] = [];
  const unfrozenPicks: SeasonFrozenPicksAssessment['unfrozenPicks'] = [];
  const frozenPicks: SeasonFrozenPicksAssessment['frozenPicks'] = [];
  const unresolvedPicks: NonNullable<SeasonFrozenPicksAssessment['unresolvedPicks']> = [];
  const inbox = (id: string, subject: string, body: string) =>
    save.db.insert(inboxMessage).values({ id, date, category: 'LEAGUE', from: 'League office', subject, body, actions: [], read: false, resolved: false }).run();
  const concerns = (...teamIds: string[]) => !!userTeamId && teamIds.includes(userTeamId);

  // Part 1: evaluate undecided freezes this lifecycle recorded (deterministic id order).
  const recorded = recordedFrozenPicks(save);
  for (const rec of [...recorded.values()].sort((a, b) => a.pickId.localeCompare(b.pickId))) {
    if (rec.state !== 'FROZEN' || season <= rec.triggerSeason) continue;
    const pick = save.db.select().from(draftPick).where(eq(draftPick.id, rec.pickId)).get();
    // Only the exact recorded state is evaluated; anything else was changed outside the lifecycle.
    if (!pick || pick.extinguished || pick.frozenPermanent || pick.frozenTriggerSeason !== rec.triggerSeason) continue;

    const evalResult = evaluateFrozenPickLifecycle(savedApronHistory(save, pick.originalOwnerId), rec.triggerSeason, season);

    if (evalResult.outcome === 'FROZEN' && evalResult.unknownSeasons.length) {
      unresolvedPicks.push({ pickId: pick.id, teamId: pick.originalOwnerId, draftYear: pick.draftYear,
        unknownSeasons: evalResult.unknownSeasons, reason: evalResult.reason });
    }

    if (evalResult.outcome === 'MOVED_TO_END') {
      save.db.update(draftPick).set({ frozenPermanent: true, penaltyMoveToEnd: true }).where(eq(draftPick.id, pick.id)).run();
      penaltyPicks.push({ pickId: pick.id, teamId: pick.originalOwnerId, draftYear: pick.draftYear, seasonsAbove: evalResult.seasonsAbove });
      const years = evalResult.seasonsAbove.map(seasonLabel).join(', ');
      events.push({
        id: `${season}:PICK_PENALTY_MOVE_TO_END:${pick.id}`,
        season,
        date,
        kind: 'PICK_PENALTY_MOVE_TO_END',
        entityId: pick.originalOwnerId,
        summary: `${pick.originalOwnerId}'s ${pick.draftYear} first-round pick is permanently locked to #30 after finishing above the Second Apron in 2 of the ${FROZEN_PICK_WINDOW} evaluation seasons (${years}).`,
      });
      if (concerns(pick.originalOwnerId, pick.currentOwnerId)) {
        inbox(
          `pick-penalty-move-to-end-${season}-${pick.id}`,
          `Second Apron penalty: ${pick.draftYear} first-round pick locked to #30`,
          `Under CBA Article VII §2(f) (User ruling B8), ${pick.originalOwnerId}'s ${pick.draftYear} first-round pick has been permanently locked to the last slot of the first round (#30) after finishing strictly above the Second Apron in 2 of the ${FROZEN_PICK_WINDOW} evaluation seasons (${years}). The pick remains permanently untradeable.`,
        );
      }
    } else if (evalResult.outcome === 'UNFROZEN') {
      save.db.update(draftPick).set({ frozenTriggerSeason: null, frozenPermanent: false, penaltyMoveToEnd: false }).where(eq(draftPick.id, pick.id)).run();
      unfrozenPicks.push({ pickId: pick.id, teamId: pick.originalOwnerId, draftYear: pick.draftYear });
      events.push({
        id: `${season}:UNFROZEN_PICK:${pick.id}`,
        season,
        date,
        kind: 'UNFROZEN_PICK',
        entityId: pick.originalOwnerId,
        summary: `${pick.originalOwnerId}'s ${pick.draftYear} first-round pick is unfrozen and becomes tradeable again.`,
      });
      if (concerns(pick.originalOwnerId, pick.currentOwnerId)) {
        inbox(
          `unfrozen-pick-${season}-${pick.id}`,
          `${pick.draftYear} first-round pick unfrozen`,
          `Under CBA Article VII §2(f) (User ruling B8), ${pick.originalOwnerId}'s ${pick.draftYear} first-round pick has been unfrozen and is now tradeable again, because the 2-of-4 Second Apron penalty can no longer be reached.`,
        );
      }
    }
  }

  // Part 2: freeze the Y + 8 first-round pick of every team that finished season Y strictly above the Second Apron.
  const targetDraftYear = frozenPickDraftYear(season);
  const teams = save.db.select({ id: team.id }).from(team).orderBy(asc(team.id)).all();
  for (const t of teams) {
    if (savedApronStatus(save, t.id, season) !== 'SECOND_APRON') continue;
    const live = save.db.select().from(draftPick)
      .where(and(eq(draftPick.draftYear, targetDraftYear), eq(draftPick.round, 1), eq(draftPick.originalOwnerId, t.id), eq(draftPick.extinguished, false)))
      .orderBy(asc(draftPick.id)).all();
    const targets: { id: string; currentOwnerId: string; created: boolean }[] = [];
    if (live.length) {
      for (const p of live) {
        save.db.update(draftPick).set({ frozenTriggerSeason: season }).where(eq(draftPick.id, p.id)).run();
        targets.push({ id: p.id, currentOwnerId: p.currentOwnerId, created: false });
      }
    } else {
      const id = ownFirstRoundPickId(targetDraftYear, t.id);
      // An extinguished record under the canonical id means the team has no pick left to freeze.
      if (save.db.select({ id: draftPick.id }).from(draftPick).where(eq(draftPick.id, id)).get()) continue;
      save.db.insert(draftPick).values({
        id, draftYear: targetDraftYear, round: 1, originalOwnerId: t.id, currentOwnerId: t.id,
        frozenTriggerSeason: season, frozenPermanent: false, penaltyMoveToEnd: false, extinguished: false,
      }).run();
      targets.push({ id, currentOwnerId: t.id, created: true });
    }

    for (const target of targets) {
      frozenPicks.push({ pickId: target.id, teamId: t.id, draftYear: targetDraftYear, ...(target.created ? { created: true } : {}) });
      events.push({
        id: `${season}:FROZEN_PICK:${target.id}`,
        season,
        date,
        kind: 'FROZEN_PICK',
        entityId: t.id,
        summary: `${t.id}'s ${targetDraftYear} first-round pick is frozen because ${t.id} finished ${seasonLabel(season)} strictly above the Second Apron.`,
      });
      if (concerns(t.id, target.currentOwnerId)) {
        inbox(
          `frozen-pick-${season}-${target.id}`,
          `${seasonLabel(season)} Second Apron penalty: ${targetDraftYear} first-round pick frozen`,
          `Under CBA Article VII §2(f) (User ruling B8), ${t.id} finished the ${seasonLabel(season)} season strictly above the Second Apron ($${lf.apron2.toLocaleString()}). As a result, ${t.id}'s ${targetDraftYear} first-round pick is frozen and cannot be traded or included in any swap. It is evaluated across the next ${FROZEN_PICK_WINDOW} seasons (${seasonLabel(season + 1)} to ${seasonLabel(season + FROZEN_PICK_WINDOW)}).`,
        );
      }
    }
  }

  const assessment: SeasonFrozenPicksAssessment = { version: 1, season, date, frozenPicks, penaltyPicks, unfrozenPicks,
    ...(unresolvedPicks.length ? { unresolvedPicks } : {}) };
  writeOffseasonSettings(save, (off) => ({
    ...off,
    frozenPickAssessments: {
      ...(off.frozenPickAssessments as Record<string, SeasonFrozenPicksAssessment> | undefined),
      [season]: assessment,
    },
  }));
  recordEvents(save, events);

  return assessment;
}

export function savedFrozenPickAssessment(save: SaveHandle, season: number): SeasonFrozenPicksAssessment | null {
  return (offseasonSettings(save).frozenPickAssessments?.[season] as SeasonFrozenPicksAssessment | undefined) ?? null;
}
