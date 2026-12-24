import { deriveSeed, Rng } from '@nba/core';
import {
  bigBoard, draftPick, inboxMessage, person, player, playerAttributes, playerPhysical, prospect, prospectHidden, rosterSlot, saveMeta, team,
  transactionLedger, type SaveHandle,
} from '@nba/schema';
import { ATTRIBUTE_KEYS, type AttributeKey, type CalendarPhase } from '@nba/schema/enums';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { ageOn } from '../save/readModel.js';
import { normalizeSchool } from '../save/playerCollege.js';
import { potentialAttributes } from './generate.js';
import { availableProspectIds, currentSeasonRow, draftGateReason, draftOrder, onClockSlot, type OrderSlot } from './order.js';
import { pendingDraftOffers, prepareDraftTradeOffers } from './tradeOffers.js';
import { settlePendingPickRightsInTransaction } from '../season/pickRights.js';
import { teamBoard } from './scouting/service.js';

export type DraftActionCode =
  | 'DRAFT_OFFER_PENDING' | 'DRAFT_NOT_OPEN' | 'DRAFT_COMPLETE' | 'NOT_ON_CLOCK' | 'NOT_USER_PICK' | 'PICK_BLOCKED'
  | 'PROSPECT_UNAVAILABLE' | 'UNKNOWN_PROSPECT' | 'BUSY' | 'AGENCY_BOYCOTT'
  | 'UNKNOWN_PLAYER' | 'NOT_USER_RIGHTS' | 'ALREADY_SIGNED' | 'ALREADY_RETAINED' | 'SECOND_ROUND_UNSUPPORTED'
  | 'SIGNING_UNAVAILABLE' | 'SIGNING_ILLEGAL'
  | 'SCOUTING_NOT_OPEN' | 'NOT_USER_SCOUT' | 'UNKNOWN_SCOUT' | 'UNKNOWN_TARGET' | 'SCOUT_BUSY' | 'ASSIGNMENT_NOT_ACTIVE'
  | 'BOARD_CONFLICT' | 'INVALID_BOARD' | 'ALREADY_EXAMINED' | 'EXAM_LIMIT';

/** Structured, user-facing failure. Mutations throw it before (or instead of) any write. */
export class DraftActionError extends Error {
  constructor(
    readonly statusCode: 403 | 404 | 409 | 503,
    readonly code: DraftActionCode,
    message: string,
    readonly onClockPickId: string | null = null,
  ) {
    super(message);
    this.name = 'DraftActionError';
  }
}

export interface DraftSelection {
  pickId: string;
  playerId: string;
  playerName: string;
  teamId: string;
  round: number;
  number: number;
  overall: number;
}

export type SimulateMode = 'to-user' | 'round' | 'automate';
export type SimulateStop = 'USER_ON_CLOCK' | 'ROUND_COMPLETE' | 'BLOCKED' | 'COMPLETE' | 'LIMIT';
export interface SimulateResult {
  made: number;
  stoppedReason: SimulateStop;
  /** Blocked reason when stoppedReason is BLOCKED. */
  reason: string | null;
  selections: DraftSelection[];
}

/** Hard bound on one simulation call (two full rounds). */
export const MAX_SIMULATED_PICKS = 60;

/**
 * Run `fn` in a BEGIN IMMEDIATE transaction so every recheck sees the latest committed state and no
 * other writer can interleave. A held write lock surfaces as a retryable 503, never a partial write.
 */
export function immediate<T>(save: SaveHandle, fn: () => T): T {
  try {
    return save.sqlite.transaction(fn).immediate();
  } catch (error) {
    if ((error as { code?: string }).code === 'SQLITE_BUSY') {
      throw new DraftActionError(503, 'BUSY', 'The save is busy with another change. Try again.');
    }
    throw error;
  }
}

interface Context { year: number; season: number; phase: CalendarPhase; date: string; saveSeed: number; userTeamId: string | null }

function context(save: SaveHandle): Context {
  const reason = draftGateReason(save);
  if (reason) throw new DraftActionError(409, 'DRAFT_NOT_OPEN', reason);
  const s = currentSeasonRow(save)!;
  settlePendingPickRightsInTransaction(save, s.season);
  const meta = save.db.select().from(saveMeta).get()!;
  return { year: s.season + 1, season: s.season, phase: s.phase, date: meta.currentDate, saveSeed: meta.saveSeed, userTeamId: meta.userTeamId };
}

function slotLabel(slot: OrderSlot): string {
  if (slot.number === null) return `round ${slot.round} pick ${slot.pickId}`;
  return slot.round === 1 ? `No. ${slot.number}` : `Round ${slot.round}, pick ${slot.number}`;
}

/** Prospect → drafted player with draft rights only. Contracts and roster slots come from rookies.ts. */
function commitPick(save: SaveHandle, ctx: Context, slot: OrderSlot, prospectId: string): DraftSelection {
  const claimed = save.db.update(draftPick).set({ resolvedPlayerId: prospectId })
    .where(and(eq(draftPick.id, slot.pickId), isNull(draftPick.resolvedPlayerId))).run();
  if (claimed.changes !== 1) throw new DraftActionError(409, 'NOT_ON_CLOCK', 'This pick has already been made.', slot.pickId);
  const row = save.db.select({ pe: person, pr: prospect, hi: prospectHidden }).from(prospect)
    .innerJoin(person, eq(person.id, prospect.personId)).innerJoin(prospectHidden, eq(prospectHidden.prospectId, prospect.personId))
    .where(eq(prospect.personId, prospectId)).get()!;
  const current = Object.fromEntries(ATTRIBUTE_KEYS.map((k) => [k, row.hi.trueRatings[k] ?? 50])) as Record<AttributeKey, number>;
  const age = ageOn(row.pe.birthDate, ctx.date) ?? 20;
  const ceiling = potentialAttributes(current, age, row.hi.potentialPeak);

  save.db.update(person).set({ kind: 'PLAYER', college: row.pe.college ?? normalizeSchool(row.pr.schoolOrClubName) })
    .where(eq(person.id, prospectId)).run();
  save.db.insert(player).values({
    personId: prospectId, positions: [row.pr.position], archetypePrimary: row.pr.archetype, archetypeSecondary: null, jerseyNumber: null,
    yos: 0, draftYear: ctx.year, draftRound: slot.round, draftPick: slot.overall, draftTeamId: slot.teamId, birdClock: null,
    noTradeClause: false, implicitVetoUntil: null, tradeEligibleDate: null, aggregationEligibleDate: null, reacquireBlocks: null,
    injuryStatus: 'HEALTHY', agentId: null, retiredSeason: null, dataQuality: { draft: 'GENERATED' },
  }).run();
  for (const key of ATTRIBUTE_KEYS) {
    save.db.insert(playerAttributes).values({ playerId: prospectId, attrKey: key, current: current[key], potential: ceiling[key],
      lastDelta: 0, updatedAt: ctx.date, dataQuality: 'GENERATED' }).run();
  }
  // No measurements are generated yet: the same flagged defaults the league importer uses for missing data,
  // so the drafted player is a complete player row (roster views join on player_physical).
  save.db.insert(playerPhysical).values({ playerId: prospectId, heightIn: 78, weightLb: 215, lateGrowthFlag: false,
    dataQuality: { heightIn: 'GENERATED', weightLb: 'GENERATED', wingspanIn: 'GENERATED' } }).run();
  const name = `${row.pe.firstName} ${row.pe.lastName}`;
  save.db.insert(transactionLedger).values({
    id: `draft-${ctx.year}-${slot.pickId}`, transactionId: `draft-${ctx.year}-${slot.pickId}`, seq: 0, timestamp: ctx.date, date: ctx.date,
    season: ctx.season, phase: ctx.phase, type: 'DRAFT_PICK', teamId: slot.teamId, teamIds: [slot.teamId], playerIds: [prospectId],
    pickIds: [slot.pickId], salaryDelta: 0, cashDelta: 0, exceptionUsed: null, hardCapTriggered: null, tradeId: null, contractId: null,
    notes: `${ctx.year} draft · ${slotLabel(slot)}${slot.overall ? ` (overall ${slot.overall})` : ''} · ${name} · draft rights only`,
  }).run();
  return { pickId: slot.pickId, playerId: prospectId, playerName: name, teamId: slot.teamId, round: slot.round, number: slot.number!, overall: slot.overall! };
}

function teamName(save: SaveHandle, id: string): string {
  const t = save.db.select().from(team).where(eq(team.id, id)).get();
  return t ? `${t.city} ${t.name}` : id;
}

/** The user's selection for the pick on the clock. Every precondition is rechecked inside the write lock. */
export function selectProspect(save: SaveHandle, input: { pickId: string; prospectId: string }): DraftSelection {
  try { prepareDraftTradeOffers(save); }
  catch (error) {
    if (error && typeof error === 'object' && 'code' in error && String(error.code).startsWith('SQLITE_BUSY')) throw new DraftActionError(503, 'BUSY', 'The save is busy with another change. Try again.');
    throw error;
  }
  return immediate(save, () => {
    if (pendingDraftOffers(save).length) throw new DraftActionError(409, 'DRAFT_OFFER_PENDING', 'Respond to the draft-night offers or wait for their saved expiration before selecting.');
    const ctx = context(save);
    const slots = draftOrder(save, ctx.year);
    const clock = onClockSlot(slots);
    if (!clock) throw new DraftActionError(409, 'DRAFT_COMPLETE', `The ${ctx.year} draft is complete.`);
    if (clock.pickId !== input.pickId) {
      throw new DraftActionError(409, 'NOT_ON_CLOCK', `That pick is not on the clock. ${slotLabel(clock)} is.`, clock.pickId);
    }
    if (clock.status === 'BLOCKED') throw new DraftActionError(409, 'PICK_BLOCKED', clock.blockedReason!, clock.pickId);
    if (!ctx.userTeamId || clock.teamId !== ctx.userTeamId) {
      throw new DraftActionError(403, 'NOT_USER_PICK', `${teamName(save, clock.teamId)} holds this pick.`, clock.pickId);
    }
    const known = save.db.select({ id: prospect.personId }).from(prospect)
      .where(and(eq(prospect.personId, input.prospectId), eq(prospect.draftYearEligible, ctx.year))).get();
    if (!known) throw new DraftActionError(404, 'UNKNOWN_PROSPECT', 'That prospect is not in this draft class.', clock.pickId);
    if (!availableProspectIds(save, ctx.year, slots).has(input.prospectId)) {
      throw new DraftActionError(409, 'PROSPECT_UNAVAILABLE', 'That prospect is no longer available.', clock.pickId);
    }
    const made = commitPick(save, ctx, clock, input.prospectId);
    save.db.insert(inboxMessage).values({
      id: `draft-pick-${clock.pickId}`, date: ctx.date, category: 'LEAGUE', from: 'League office',
      subject: `You selected ${made.playerName} at ${slotLabel(clock)}`,
      body: clock.round === 1
        ? `You hold ${made.playerName}'s draft rights. Sign his rookie-scale contract or retain his rights from Draft rights; he joins the roster when signed.`
        : `You hold ${made.playerName}'s draft rights. Second-round contracts are not modelled yet, so his rights stay unsigned.`,
      actions: [], read: false, resolved: false,
    }).run();
    return made;
  });
}

// ── Positional need (work-queue Item 6, GAME convention) ─────────────────────────────────────

/**
 * CPU draft positional need, work-queue Item 6 (GAME convention, A1).
 * - Picks 1..`bpaThroughPick` (overall) stay pure best-player-available: the cornerstone tier.
 * - Later picks add `±modifier` to the board score by the drafting team's depth in the prospect's
 *   position group (PG/SG guards, SF/PF wings, C).
 * - The work queue's thresholds apply to each combined group: surplus at 3 or more players,
 *   deficit at 1 or fewer, neutral at 2 (coordinator-confirmed literal Item 6 rule).
 * - Depth counts standard roster contracts plus the team's selections earlier in this draft, each at its
 *   primary (first-listed) position.
 */
export const POSITIONAL_NEED = {
  bpaThroughPick: 5,
  modifier: 2,
  surplus: 3,
  deficit: 1,
} as const;

export type PositionGroup = 'GUARD' | 'WING' | 'BIG';
const GROUP_OF: Record<string, PositionGroup> = { PG: 'GUARD', SG: 'GUARD', SF: 'WING', PF: 'WING', C: 'BIG' };

export function positionGroup(position: string | null | undefined): PositionGroup | null {
  return (position && GROUP_OF[position]) || null;
}

/** Players per position group, by primary position. Unknown positions are not counted. */
export function groupDepth(primaryPositions: readonly (string | null | undefined)[]): Record<PositionGroup, number> {
  const depth: Record<PositionGroup, number> = { GUARD: 0, WING: 0, BIG: 0 };
  for (const p of primaryPositions) { const g = positionGroup(p); if (g) depth[g]++; }
  return depth;
}

/** Score modifier in [-2, +2] for a prospect at `position` taken at `overallPick` (null = unnumbered: pure BPA). */
export function positionalNeedModifier(depth: Record<PositionGroup, number>, position: string | null | undefined, overallPick: number | null): number {
  const N = POSITIONAL_NEED;
  if (overallPick === null || overallPick <= N.bpaThroughPick) return 0;
  const group = positionGroup(position);
  if (!group) return 0;
  const count = depth[group];
  if (count >= N.surplus) return -N.modifier;
  if (count <= N.deficit) return N.modifier;
  return 0;
}

/**
 * Board choice among the top candidates: `-rank + N(0, 2) + need`. One normal draw per candidate in board
 * order, so the seeded stream (and therefore every pure-BPA pick) is unchanged by the need term.
 */
export function chooseCandidate(candidates: readonly { id: string; rank: number; need: number }[], rng: Rng): string {
  let best = candidates[0]!.id;
  let bestScore = -Infinity;
  for (const c of candidates) {
    const score = -c.rank + rng.nextNormal(0, 2) + c.need;
    if (score > bestScore) { bestScore = score; best = c.id; }
  }
  return best;
}

/** Depth by group for `teamId`: standard roster contracts plus its selections already made in this draft. */
function draftingDepth(save: SaveHandle, teamId: string, slots: readonly OrderSlot[]): Record<PositionGroup, number> {
  const ids = new Set(save.db.select({ id: rosterSlot.playerId }).from(rosterSlot)
    .where(and(eq(rosterSlot.teamId, teamId), eq(rosterSlot.slotType, 'STANDARD'))).all().map((r) => r.id));
  for (const s of slots) if (s.teamId === teamId && s.selectedPlayerId) ids.add(s.selectedPlayerId);
  if (!ids.size) return groupDepth([]);
  const rows = save.db.select({ positions: player.positions }).from(player).where(inArray(player.personId, [...ids])).all();
  return groupDepth(rows.map((r) => (Array.isArray(r.positions) ? r.positions[0] : null)));
}

/**
 * Deterministic AI choice from the public media board (AI teams scout like the user: no hidden ratings).
 * Seeded per pick, so a restored save replays the same choices. From pick 6 on, a positional-need term
 * (Item 6) shifts the score by the team's depth at the prospect's position group.
 */
function aiChoice(save: SaveHandle, ctx: Context, slot: OrderSlot, available: Set<string>, slots: readonly OrderSlot[]): string {
  // Each entry is [prospectId, rank]: the media rank by default (unchanged C2 behaviour), or the team-board rank.
  let ordered: [string, number][];
  if (aiUsesTeamEvidence(save)) {
    // F2 flag: the picking team's own information set (its observations over the media prior). Hidden data is
    // never read here; a team without evidence sees exactly the media order.
    ordered = teamBoard(save, slot.teamId, ctx.year).map((t, i) => [t.prospect.id, i + 1]);
  } else {
    const board = save.db.select().from(bigBoard).where(and(eq(bigBoard.draftYear, ctx.year), isNull(bigBoard.teamId)))
      .orderBy(desc(bigBoard.date), desc(bigBoard.id)).get()!;
    ordered = [...board.entries].sort((a, b) => a.rank - b.rank).map((e) => [e.prospectId, e.rank]);
  }
  const candidates = ordered.filter(([id]) => available.has(id)).slice(0, 6);
  if (!candidates.length) throw new DraftActionError(409, 'PROSPECT_UNAVAILABLE', 'No prospects remain on the board.', slot.pickId);
  const rng = new Rng(deriveSeed(ctx.saveSeed, 'draft-ai', ctx.year, slot.pickId));
  const useNeed = slot.overall !== null && slot.overall > POSITIONAL_NEED.bpaThroughPick;
  const depth = useNeed ? draftingDepth(save, slot.teamId, slots) : groupDepth([]);
  const positions = useNeed
    ? new Map(save.db.select({ id: prospect.personId, position: prospect.position }).from(prospect)
      .where(inArray(prospect.personId, candidates.map(([id]) => id))).all().map((r) => [r.id, r.position]))
    : new Map<string, string>();
  return chooseCandidate(candidates.map(([id, rank]) => ({ id, rank, need: positionalNeedModifier(depth, positions.get(id), slot.overall) })), rng);
}

/** Off by default (the C2 media-board behaviour). Enabled by `settings.draft.aiUsesTeamEvidence === true`. */
export function aiUsesTeamEvidence(save: SaveHandle): boolean {
  const draft = save.db.select().from(saveMeta).get()?.settings.draft as { aiUsesTeamEvidence?: unknown } | undefined;
  return draft?.aiUsesTeamEvidence === true;
}

/**
 * Make AI picks. Explicit automation may also pick for the managed team, using the same scouting policy.
 * No mode moves past a blocked slot or makes more than `limit` picks.
 */
export function simulateDraft(save: SaveHandle, mode: SimulateMode, limit = MAX_SIMULATED_PICKS): SimulateResult {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SIMULATED_PICKS) throw new RangeError(`limit must be 1..${MAX_SIMULATED_PICKS}`);
  return immediate(save, () => {
    const ctx = context(save);
    const first = onClockSlot(draftOrder(save, ctx.year));
    if (!first) throw new DraftActionError(409, 'DRAFT_COMPLETE', `The ${ctx.year} draft is complete.`);
    const selections: DraftSelection[] = [];
    let stoppedReason: SimulateStop;
    let reason: string | null = null;
    for (;;) {
      const slots = draftOrder(save, ctx.year);
      const clock = onClockSlot(slots);
      if (!clock) { stoppedReason = 'COMPLETE'; break; }
      if (clock.status === 'BLOCKED') { stoppedReason = 'BLOCKED'; reason = clock.blockedReason; break; }
      if (ctx.userTeamId && clock.teamId === ctx.userTeamId) {
        if (mode !== 'automate') { stoppedReason = 'USER_ON_CLOCK'; break; }
        if (pendingDraftOffers(save).length) {
          stoppedReason = 'USER_ON_CLOCK';
          reason = 'A draft-night trade offer needs your decision.';
          break;
        }
      }
      if (mode === 'round' && clock.round !== first.round) { stoppedReason = 'ROUND_COMPLETE'; break; }
      if (selections.length >= limit) { stoppedReason = 'LIMIT'; break; }
      selections.push(commitPick(save, ctx, clock, aiChoice(save, ctx, clock, availableProspectIds(save, ctx.year, slots), slots)));
    }
    if (selections.length) {
      const head = selections[0]!;
      const userPicks = mode === 'automate' ? selections.filter(s => s.teamId === ctx.userTeamId) : [];
      const formatPick = (s: DraftSelection) => `${s.overall}. ${teamName(save, s.teamId)}: ${s.playerName}`;
      save.db.insert(inboxMessage).values({
        id: `draft-sim-${ctx.year}-${head.pickId}`, date: ctx.date, category: 'LEAGUE', from: 'League office',
        subject: `${ctx.year} draft: ${selections.length} pick${selections.length === 1 ? '' : 's'} made`,
        body: (userPicks.length ? `Your selections\n${userPicks.map(formatPick).join('\n')}\n\nLeague selections\n` : '')
          + selections.slice(0, 12).map(formatPick).join('\n')
          + (selections.length > 12 ? `\n…and ${selections.length - 12} more.` : ''),
        actions: [], read: false, resolved: false,
      }).run();
    }
    return { made: selections.length, stoppedReason, reason, selections };
  });
}
