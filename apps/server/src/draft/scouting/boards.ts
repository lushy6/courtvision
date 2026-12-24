import { createHash } from 'node:crypto';
import { bigBoard, inboxMessage, saveMeta, type SaveHandle } from '@nba/schema';
import { and, desc, eq } from 'drizzle-orm';
import { currentSeasonRow } from '../order.js';
import { DraftActionError, immediate } from '../select.js';
import { activeDraftYear } from '../service.js';
import { boardEntryDto, scoutingGateReason, teamBoard, type ScoutingBoardEntryDto } from './service.js';
import { savedMetaColumns } from '../../save/settingsMemo.js';

export interface UserBoardDto {
  teamId: string | null; year: number; expectedState: string; source: 'USER' | 'ESTIMATES';
  canEdit: boolean; reason: string | null; entries: ScoutingBoardEntryDto[];
}
export interface SaveBoardInput { teamId: string; year: number; expectedState: string; prospectIds: string[] }

function latestUserBoard(save: SaveHandle, teamId: string, year: number) {
  return save.db.select().from(bigBoard).where(and(eq(bigBoard.teamId, teamId), eq(bigBoard.draftYear, year)))
    .orderBy(desc(bigBoard.date), desc(bigBoard.id)).all().find((b) => b.id.startsWith('user-board-'));
}

/** User preference order, followed by newly available prospects in estimated order. No hidden data. */
export function userBoardView(save: SaveHandle): UserBoardDto {
  const meta = save.db.select().from(saveMeta).get()!;
  const year = activeDraftYear(save); const teamId = meta.userTeamId;
  const reason = scoutingGateReason(save) ?? (!teamId ? 'No user team is set.' : null);
  const estimates = teamId ? teamBoard(save, teamId, year) : [];
  const saved = teamId ? latestUserBoard(save, teamId, year) : undefined;
  const index = new Map(estimates.map((e) => [e.prospect.id, e]));
  const savedIds = [...(saved?.entries ?? [])].sort((a, b) => a.rank - b.rank).map((e) => e.prospectId).filter((id) => index.has(id));
  const pinned = new Set(savedIds);
  const ids = [...savedIds, ...estimates.map((e) => e.prospect.id).filter((id) => !pinned.has(id))];
  // Date, authority, phase, availability and the previous immutable snapshot all participate in optimistic checks.
  const expectedState = createHash('sha256').update(JSON.stringify([year, teamId, meta.currentDate,
    currentSeasonRow(save)?.phase, saved?.id ?? null, ids])).digest('hex');
  return { teamId, year, expectedState, source: saved ? 'USER' : 'ESTIMATES', canEdit: !reason, reason,
    entries: ids.map((id, i) => boardEntryDto(index.get(id)!, i + 1)) };
}

/** Atomic immutable preference snapshot and inbox result. Never writes settings or media/foreign boards. */
export function saveUserBoard(save: SaveHandle, input: SaveBoardInput): UserBoardDto {
  return immediate(save, () => {
    const current = userBoardView(save);
    if (!current.teamId || input.teamId !== current.teamId) throw new DraftActionError(403, 'NOT_USER_SCOUT', 'Only your own board can be edited.');
    if (!current.canEdit) throw new DraftActionError(409, 'SCOUTING_NOT_OPEN', current.reason!);
    if (input.year !== current.year || input.expectedState !== current.expectedState) {
      throw new DraftActionError(409, 'BOARD_CONFLICT', 'The board changed. Reload before editing your ranking.');
    }
    const available = new Set(current.entries.map((e) => e.prospectId));
    if (input.prospectIds.length !== available.size || new Set(input.prospectIds).size !== available.size || input.prospectIds.some((id) => !available.has(id))) {
      throw new DraftActionError(409, 'INVALID_BOARD', 'Rank each available prospect exactly once.');
    }
    if (input.prospectIds.every((id, i) => id === current.entries[i]!.prospectId)) return current;
    const date = savedMetaColumns(save).currentDate;
    const count = save.db.select().from(bigBoard).where(and(eq(bigBoard.teamId, current.teamId), eq(bigBoard.draftYear, current.year)))
      .all().filter((b) => b.id.startsWith('user-board-')).length;
    const id = `user-board-${current.teamId}-${current.year}-${String(count + 1).padStart(8, '0')}`;
    const entries = new Map(current.entries.map((e) => [e.prospectId, e]));
    save.db.insert(bigBoard).values({ id, teamId: current.teamId, draftYear: current.year, date,
      entries: input.prospectIds.map((prospectId, i) => ({ prospectId, rank: i + 1, score: entries.get(prospectId)!.composite.estimate, tier: 0 })) }).run();
    save.db.insert(inboxMessage).values({ id, date, category: 'SCOUTING', from: 'Scouting office', subject: 'Your draft board ranking was updated',
      body: 'Your preference order was saved. Estimates still reflect your scouts’ evidence; this ranking does not commit a draft selection.',
      actions: [], read: false, resolved: false }).run();
    return userBoardView(save);
  });
}
