import { draftPick, lotteryResult, prospect, season, type SaveHandle } from '@nba/schema';
import { savedSettingsIfAny } from '../save/settingsMemo.js';
import type { CalendarPhase } from '@nba/schema/enums';
import { and, asc, desc, eq } from 'drizzle-orm';
import type { PickRightsReport } from '../season/pickRights.js';
import { championId } from '../season/postseason.js';
import { draftClassState } from './service.js';

/**
 * Read-only draft order and authority model. Positions and owners are CONSUMED from the recovered
 * lottery / pick-rights data and never computed here. Anything unresolved or partial is BLOCKED with a
 * readable reason; the draft never skips a blocked slot.
 *
 * Authority rules:
 *  - Round 1: exactly positions 1..n on live picks (lottery), plus a saved pick-rights report entry per
 *    pick that is not PENDING and whose owner equals the pick's current owner.
 *  - Round 2+: positions 1..n published on every live pick of the round, plus an explicit conveyance
 *    decision (`conveyed` not null). Nothing in this build publishes those yet, so they block.
 *  - Apron-2 "move to end" penalties: pick must be positioned in the penalty slots at the end of the round.
 */

export type SlotStatus = 'MADE' | 'OPEN' | 'BLOCKED';

export interface OrderSlot {
  pickId: string;
  round: number;
  /** Position within the round; null while the round's order is unpublished. */
  number: number | null;
  /** Overall selection number; null unless every earlier round is fully numbered. */
  overall: number | null;
  teamId: string;
  originalTeamId: string;
  status: SlotStatus;
  blockedReason: string | null;
  selectedPlayerId: string | null;
}

/** Phases in which selections may be made. The DRAFT phase dates are reached once offseason time advance exists. */
export const DRAFT_PHASES: readonly CalendarPhase[] = ['POST_FINALS_PRE_DRAFT', 'DRAFT'];

export function currentSeasonRow(save: SaveHandle) {
  return save.db.select().from(season).orderBy(desc(season.season)).get() ?? null;
}

/** Why the draft is not open for the active year, or null when it is. */
export function draftGateReason(save: SaveHandle): string | null {
  const s = currentSeasonRow(save);
  if (!s) return 'There is no active season.';
  const year = s.season + 1;
  // The champion is the Finals series winner; season.champion_team_id is not populated by this build.
  if (!championId(save, s.season)) return `The ${year} draft opens after the Finals.`;
  if (!DRAFT_PHASES.includes(s.phase)) return `The ${year} draft is not open in the ${s.phase.replaceAll('_', ' ').toLowerCase()} phase.`;
  if (!save.db.select().from(lotteryResult).where(eq(lotteryResult.season, s.season)).get()) return `The ${year} draft lottery has not been held.`;
  const state = draftClassState(save, year);
  if (!state.header) return `The ${year} draft class has not been published.`;
  if (!state.intact) return `The ${year} draft class is incomplete; selections are blocked until a verified save is restored.`;
  return null;
}

function rightsReport(save: SaveHandle, s: number): PickRightsReport | null {
  const settings = savedSettingsIfAny(save) ?? {};
  const all = settings.pickRights as Record<string, PickRightsReport> | undefined;
  return all?.[s]?.version === 1 ? all[s]! : null;
}

export function draftOrder(save: SaveHandle, year: number): OrderSlot[] {
  const picks = save.db.select().from(draftPick)
    .where(and(eq(draftPick.draftYear, year), eq(draftPick.extinguished, false)))
    .orderBy(asc(draftPick.round), asc(draftPick.resolvedPickNumber), asc(draftPick.originalOwnerId)).all();
  const report = rightsReport(save, year - 1);
  const transfers = save.sqlite.prepare("SELECT a.ref_id AS id,a.from_team_id AS src,a.to_team_id AS dst FROM trade_asset a JOIN trade t ON t.id=a.trade_id WHERE t.status='EXECUTED' AND t.date>=? AND a.asset_type IN ('PICK','DRAFT_RIGHTS') ORDER BY a.rowid").all(report?.date ?? '9999-12-31') as { id: string; src: string; dst: string }[];
  const rounds = [...new Set(picks.map((p) => p.round))].sort((a, b) => a - b);
  const slots: OrderSlot[] = [];
  let offset: number | null = 0;
  for (const round of rounds) {
    const inRound = picks.filter((p) => p.round === round);
    const numbers = inRound.map((p) => p.resolvedPickNumber);
    const published = numbers.every((n) => n !== null);
    const consistent = published && [...numbers].sort((a, b) => a! - b!).every((n, i) => n === i + 1);
    const roundReason = !published ? `Round ${round} order has not been published.`
      : !consistent ? `Round ${round} order is inconsistent (missing or duplicate positions).` : null;
    for (const p of inRound) {
      let reason = roundReason;
      const label = `Pick ${roundReason ? p.id : round === 1 ? p.resolvedPickNumber : `${round}-${p.resolvedPickNumber}`}`;
      if (!reason && p.penaltyMoveToEnd) {
        const moved = inRound.filter((x) => x.penaltyMoveToEnd);
        if (p.resolvedPickNumber === null || p.resolvedPickNumber <= inRound.length - moved.length) {
          reason = `${label}: an apron penalty moves this pick to the end of the round, but its position is ${p.resolvedPickNumber ?? 'unassigned'}.`;
        }
      }
      if (!reason && round === 1) {
        const entry = report?.entries.find((e) => e.pickId === p.id);
        if (!report) reason = 'First-round pick rights have not been resolved.';
        else if (!entry) reason = `${label}: no rights resolution was recorded for this pick.`;
        else if (entry.status === 'PENDING') reason = `${label} is pending: ${entry.reason}`;
        else if (entry.ownerId !== p.currentOwnerId) {
          let owner = entry.ownerId;
          for (const transfer of transfers.filter(t => t.id === p.id || t.id === p.resolvedPlayerId)) { if (transfer.src !== owner) break; owner = transfer.dst; }
          if (owner !== p.currentOwnerId) reason = `${label}: the recorded owner differs from the rights resolution without an executed trade chain.`;
        }
      }
      if (!reason && round > 1 && p.conveyed === null) reason = `${label}: round ${round} rights have not been resolved.`;
      slots.push({
        pickId: p.id, round, number: p.resolvedPickNumber, teamId: p.currentOwnerId, originalTeamId: p.originalOwnerId,
        overall: offset !== null && consistent ? offset + p.resolvedPickNumber! : null,
        status: p.resolvedPlayerId ? 'MADE' : reason ? 'BLOCKED' : 'OPEN',
        blockedReason: p.resolvedPlayerId ? null : reason,
        selectedPlayerId: p.resolvedPlayerId,
      });
    }
    offset = offset !== null && consistent ? offset + inRound.length : null;
  }
  return slots;
}

/** The first slot without a selection, or null when every live pick is made. */
export function onClockSlot(slots: readonly OrderSlot[]): OrderSlot | null {
  return slots.find((s) => s.status !== 'MADE') ?? null;
}

/** Undrafted, non-withdrawn prospect ids of a class. */
export function availableProspectIds(save: SaveHandle, year: number, slots: readonly OrderSlot[]): Set<string> {
  const taken = new Set(slots.map((s) => s.selectedPlayerId).filter((id): id is string => id !== null));
  const rows = save.db.select({ id: prospect.personId }).from(prospect)
    .where(and(eq(prospect.draftYearEligible, year), eq(prospect.withdrawn, false))).all();
  return new Set(rows.map((r) => r.id).filter((id) => !taken.has(id)));
}
