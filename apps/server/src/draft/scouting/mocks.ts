import { saveMeta, type SaveHandle } from '@nba/schema';
import { draftOrder } from '../order.js';
import { activeDraftYear, draftClassState } from '../service.js';
import { userBoardView } from './boards.js';
import { classProspects, teamBoard } from './service.js';

export interface MockPickDto {
  pickId: string; round: number; number: number | null; overall: number | null;
  teamId: string | null; provisionalTeamId: string | null;
  status: 'MADE' | 'FORECAST' | 'UNRESOLVED'; prospectId: string | null; prospectName: string | null;
  information: 'COMMITTED_SELECTION' | 'TEAM_ESTIMATES' | 'MEDIA_PRIOR' | 'USER_PREFERENCES' | null;
  reason: string | null; conditional: boolean;
}
export interface MockDraftDto { year: number; date: string; notice: string; picks: MockPickDto[]; reason: string | null }

/**
 * Deterministic, read-only counterfactual forecast. Each picking team uses only its own evidence over the
 * media prior (or the user's explicit preferences). No hidden truth, RNG, inferred ownership or committed picks.
 * Missing order/rights remain unallocated; later forecasts are explicitly conditional on those missing slots.
 */
export function mockDraftView(save: SaveHandle): MockDraftDto {
  const year = activeDraftYear(save); const meta = save.db.select().from(saveMeta).get()!;
  const notice = 'Model forecast, not a draft result or a report of team intentions. Each team uses its own estimates; your team uses your saved preferences. Unresolved slots are not allocated, so later forecasts are conditional. No trades are predicted.';
  const state = draftClassState(save, year);
  if (!state.intact) return { year, date: meta.currentDate, notice, reason: 'An intact published draft class is required.', picks: [] };
  const slots = draftOrder(save, year);
  const prospects = classProspects(save, year); const available = new Set(prospects.map((p) => p.id));
  const names = new Map(classProspects(save, year, true).map((p) => [p.id, p.name]));
  const boards = new Map<string, { ids: string[]; information: MockPickDto['information'] }>();
  for (const teamId of new Set(slots.map((s) => s.teamId))) {
    const estimates = teamBoard(save, teamId, year, prospects);
    const preferences = teamId === meta.userTeamId ? userBoardView(save) : null;
    boards.set(teamId, preferences?.source === 'USER'
      ? { ids: preferences.entries.map((e) => e.prospectId), information: 'USER_PREFERENCES' }
      : { ids: estimates.map((e) => e.prospect.id), information: estimates.some((e) => e.observations > 0) ? 'TEAM_ESTIMATES' : 'MEDIA_PRIOR' });
  }
  let conditional = false;
  const picks = slots.map((s): MockPickDto => {
    const base = { pickId: s.pickId, round: s.round, number: s.number, overall: s.overall, conditional };
    if (s.status === 'MADE') {
      if (s.selectedPlayerId) available.delete(s.selectedPlayerId);
      return { ...base, teamId: s.teamId, provisionalTeamId: null, status: 'MADE', prospectId: s.selectedPlayerId,
        prospectName: names.get(s.selectedPlayerId!) ?? s.selectedPlayerId, information: 'COMMITTED_SELECTION', reason: null, conditional: false };
    }
    if (s.status === 'BLOCKED') {
      conditional = true;
      return { ...base, teamId: null, provisionalTeamId: s.teamId, status: 'UNRESOLVED', prospectId: null,
        prospectName: null, information: null, reason: s.blockedReason, conditional: true };
    }
    const board = boards.get(s.teamId)!; const id = board.ids.find((id) => available.has(id));
    if (!id) {
      conditional = true;
      return { ...base, teamId: s.teamId, provisionalTeamId: null, status: 'UNRESOLVED', prospectId: null, prospectName: null,
        information: null, reason: 'No available prospects remain in this information set.', conditional: true };
    }
    available.delete(id);
    return { ...base, teamId: s.teamId, provisionalTeamId: null, status: 'FORECAST', prospectId: id, prospectName: names.get(id) ?? id,
      information: board.information, reason: null };
  });
  return { year, date: meta.currentDate, notice, picks, reason: slots.length ? null : 'No live draft picks are available.' };
}
