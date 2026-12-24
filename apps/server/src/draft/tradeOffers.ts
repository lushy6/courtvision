import { inboxMessage, saveMeta, tradeOffer, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { cpuOfferLegality, listCpuOffers, readOffer } from '../transactions/cpuTrades.js';
import { captureOfferDelivery, offerDeliveryView } from '../trades/offerDelivery.js';
import { searchOffers } from '../trades/finder.js';
import { readNamespace, writeNamespace } from '../save/namespaceStore.js';
import { DRAFT_PHASES, draftGateReason, draftOrder, onClockSlot } from './order.js';
import { activeDraftYear } from './service.js';
import { currentSeasonRow } from './order.js';
import { seasonFinancials } from '../save/financials.js';
import { settlePendingPickRightsInTransaction } from '../season/pickRights.js';

export const DRAFT_OFFER_TTL_MS = 90000;
/** Pure read: timers are absolute saved instants, never restarted by opening/reloading the screen. */
export function pendingDraftOffers(save: SaveHandle, now = Date.now()) {
  if (draftGateReason(save)) return [];
  const clock = onClockSlot(draftOrder(save, activeDraftYear(save)));
  return listCpuOffers(save).filter(o => o.status === 'PROPOSED' && o.draft && o.draft.pickId === clock?.pickId && o.draft.expiresAt > now);
}

/** Explicit draft boundary only; no daily/week hook, no generation or writes in GET readers. */
export function prepareDraftTradeOffers(save: SaveHandle): void {
  // Most selection/validation callers are outside draft night: do not acquire a writer at all there.
  const current = currentSeasonRow(save);
  if (!current || !DRAFT_PHASES.includes(current.phase)) return;
  save.sqlite.transaction(() => {
    if (draftGateReason(save)) return;
    const season = currentSeasonRow(save);
    if (!season) return;
    settlePendingPickRightsInTransaction(save, season.season);
    if (season.phase !== 'DRAFT' || !offerDeliveryView(save).enabled) return;
    const meta = save.db.select().from(saveMeta).get()!, year = activeDraftYear(save);
    if (!seasonFinancials(save, meta.currentDate >= `${year}-07-01` ? year : year - 1).ok) return;
    const clock = onClockSlot(draftOrder(save, year));
    if (!clock || clock.teamId !== meta.userTeamId || clock.status === 'BLOCKED' || clock.round !== 1 || clock.number === null || (clock.number > 14 && clock.number < 21)) return;
    const seen = readNamespace(save, 'draftTradeOffers') as Record<string, true> | undefined;
    if (seen?.[clock.pickId]) return;
    writeNamespace(save, 'draftTradeOffers', { ...seen, [clock.pickId]: true });
    const result = searchOffers(save, { mode: 'SHOP', assets: [{ kind: 'PICK', assetId: clock.pickId }] });
    for (const [index, found] of result.offers.slice(0, 1).entries()) {
      const id = `draft-offer-${year}-${clock.pickId}-${index}`;
      const stored = { proposal: found.proposal, expires: meta.currentDate, window: 'DRAFT' as const, motive: 'BUY' as const, proposer: found.partnerId,
        proposerUtility: found.preview.acceptance?.utility ?? 0, userUtility: null, draft: { pickId: clock.pickId, expiresAt: Date.now() + DRAFT_OFFER_TTL_MS } };
      save.db.insert(tradeOffer).values({ id, createdDate: meta.currentDate, proposerTeamId: found.partnerId, teamIds: [...found.proposal.teams], isUserInvolved: true,
        status: 'PROPOSED', roundNumber: 1, legalityResult: cpuOfferLegality(stored, { model: 'DRAFT_OFFERS_V1', pickId: clock.pickId }) }).run();
      if (captureOfferDelivery(save, id)) save.db.insert(inboxMessage).values({ id: `offer-${id}`, date: meta.currentDate, category: 'TRADE', from: `${found.partnerId} front office`,
        subject: `Draft-night offer for pick ${clock.number}`, body: 'Review this offer in the Draft Room. Accept to transfer the pick; decline or wait for expiry to resume your selection. The draft will not choose a player automatically.', actions: [], read: false, resolved: false }).run();
    }
  }).immediate();
}
