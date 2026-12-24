import { inboxMessage, saveMeta, trade, tradeOffer, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { commitTrade, normalizeTradeProposal, TradeError, type TradeCommitCommand } from '../transactions/tradeService.js';
import { readOffer } from '../transactions/cpuTrades.js';
import { isMutedOffer } from './offerDelivery.js';
import type { Trade } from '@nba/cba';
import { savedMetaColumns } from '../save/settingsMemo.js';

export interface CounterofferDto { offerId: string; original: Trade; proposal: Trade; originalStatus: string }
function source(save: SaveHandle, id: string) {
  const row = save.db.select().from(tradeOffer).where(eq(tradeOffer.id, id)).get(), stored = row ? readOffer(row) : null;
  const meta = save.db.select().from(saveMeta).get()!;
  if (!row || !stored || !meta.userTeamId || !row.isUserInvolved || !row.teamIds.includes(meta.userTeamId) || row.proposerTeamId === meta.userTeamId || isMutedOffer(save, id)) throw new TradeError(409, 'COUNTEROFFER_UNAVAILABLE', 'This incoming offer cannot be countered.');
  return { row, stored, meta };
}
function assertOpen(save: SaveHandle, id: string) {
  const value = source(save, id);
  if (value.row.status !== 'PROPOSED' || value.meta.currentDate > value.stored.expires || (value.stored.draft && Date.now() >= value.stored.draft.expiresAt)) throw new TradeError(409, 'OFFER_CLOSED', 'The original offer has closed or expired. Review a fresh proposal.');
  return value;
}
export function counterofferView(save: SaveHandle, id: string): CounterofferDto {
  const { row, stored } = source(save, id);
  const child = save.db.select().from(tradeOffer).where(eq(tradeOffer.id, `counter-${id}`)).get();
  const note = child?.legalityResult?.warnings.find(w => w.code === 'COUNTEROFFER_DRAFT_V1');
  let proposal = normalizeTradeProposal(stored.proposal);
  if (note) { try { proposal = normalizeTradeProposal(JSON.parse(note.detail)); } catch { /* corrupted drafts never execute */ } }
  return { offerId: id, original: normalizeTradeProposal(stored.proposal), proposal, originalStatus: row.status === 'PROPOSED' && (savedMetaColumns(save).currentDate > stored.expires || (stored.draft && Date.now() >= stored.draft.expiresAt)) ? 'EXPIRED' : row.status };
}
/** Draft persistence is not acceptance; the untouched parent remains available until a decision commits. */
export function saveCounteroffer(save: SaveHandle, id: string, raw: unknown): CounterofferDto {
  return save.sqlite.transaction(() => {
    const { row, meta } = assertOpen(save, id), proposal = normalizeTradeProposal(raw);
    if (proposal.teams.length > 4 || !proposal.teams.includes(meta.userTeamId!) || !proposal.teams.includes(row.proposerTeamId)) throw new TradeError(400, 'INVALID_COUNTEROFFER', 'Keep your franchise and the original proposer in a two-to-four-team counteroffer.');
    const values = { id: `counter-${id}`, createdDate: meta.currentDate, proposerTeamId: meta.userTeamId!, teamIds: [...proposal.teams], isUserInvolved: true, status: 'PROPOSED' as const,
      roundNumber: row.roundNumber + 1, parentOfferId: id, legalityResult: { legal: false, violations: [], warnings: [{ code: 'COUNTEROFFER_DRAFT_V1', detail: JSON.stringify(proposal) }] } };
    save.db.insert(tradeOffer).values(values).onConflictDoUpdate({ target: tradeOffer.id, set: values }).run();
    return counterofferView(save, id);
  }).immediate();
}
export function commitCounteroffer(save: SaveHandle, id: string, command: TradeCommitCommand) {
  const outcome = save.sqlite.transaction(() => {
    const child = save.db.select().from(tradeOffer).where(eq(tradeOffer.id, `counter-${id}`)).get();
    if (!command || typeof command !== 'object' || !child) throw new TradeError(400, 'INVALID_COUNTEROFFER', 'Save and validate this counteroffer before committing.');
    if (child.status === 'ACCEPTED') {
      const receipt = child.legalityResult?.warnings.find(w => w.code === 'COUNTEROFFER_RECEIPT_V1');
      if (receipt?.detail !== command.idempotencyKey) throw new TradeError(409, 'OFFER_CLOSED', 'This counteroffer has already executed.');
    } else assertOpen(save, id);
    const draft = counterofferView(save, id);
    if (JSON.stringify(normalizeTradeProposal(command.proposal)) !== JSON.stringify(normalizeTradeProposal(draft.proposal))) throw new TradeError(409, 'STALE_COUNTEROFFER', 'The saved counteroffer changed. Reload and validate it again.');
    let result;
    try { result = commitTrade(save, command); } // authoritative CBA + all CPU acceptance, stale and replay checks
    catch (error) {
      // Preserve standard rejection/cooldown memory without closing the original offer.
      if (error instanceof TradeError && error.code === 'TRADE_REJECTED') return { error };
      throw error;
    }
    if (!result.applied) return result;
    save.db.update(tradeOffer).set({ status: 'COUNTERED' }).where(eq(tradeOffer.id, id)).run();
    save.db.update(tradeOffer).set({ status: 'ACCEPTED', legalityResult: { legal: true, violations: [], warnings: [...(child.legalityResult?.warnings ?? []), { code: 'COUNTEROFFER_RECEIPT_V1', detail: command.idempotencyKey }] } }).where(eq(tradeOffer.id, `counter-${id}`)).run();
    save.db.update(trade).set({ offerId: child.id }).where(eq(trade.id, result.tradeId)).run();
    save.db.update(inboxMessage).set({ resolved: true, read: true }).where(eq(inboxMessage.id, `offer-${id}`)).run();
    return result;
  }).immediate();
  if ('error' in outcome) throw outcome.error;
  return outcome;
}
