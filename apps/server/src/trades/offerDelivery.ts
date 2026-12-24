import { eq } from 'drizzle-orm';
import { inboxMessage, saveMeta, tradeOffer, type SaveHandle } from '@nba/schema';
import { TradeError } from '../transactions/tradeService.js';
import { savedSettingsIfAny } from '../save/settingsMemo.js';

export interface OfferDeliveryDto { enabled: boolean }
function state(save: SaveHandle): { enabled: boolean; mutedOfferIds: string[] } {
  const raw = savedSettingsIfAny(save)?.cpuOfferDelivery;
  if (!raw || typeof raw !== 'object') return { enabled: true, mutedOfferIds: [] };
  const s = raw as { version?: unknown; enabled?: unknown; mutedOfferIds?: unknown };
  if (s.version !== 1) return { enabled: true, mutedOfferIds: [] };
  return { enabled: typeof s.enabled === 'boolean' ? s.enabled : true,
    mutedOfferIds: Array.isArray(s.mutedOfferIds) ? s.mutedOfferIds.filter((id): id is string => typeof id === 'string') : [] };
}
function write(save: SaveHandle, value: ReturnType<typeof state>) {
  const meta = save.db.select().from(saveMeta).get()!;
  save.db.update(saveMeta).set({ settings: { ...meta.settings, cpuOfferDelivery: { version: 1, ...value } } }).where(eq(saveMeta.id, meta.id)).run();
}
export function offerDeliveryView(save: SaveHandle): OfferDeliveryDto { return { enabled: state(save).enabled }; }
export function setOfferDelivery(save: SaveHandle, raw: unknown): OfferDeliveryDto {
  if (!raw || typeof raw !== 'object' || typeof (raw as OfferDeliveryDto).enabled !== 'boolean') throw new TradeError(400, 'INVALID_OFFER_DELIVERY', 'Choose whether CPU offer delivery is enabled.');
  return save.sqlite.transaction(() => {
    const enabled = (raw as OfferDeliveryDto).enabled;
    write(save, { ...state(save), enabled }); return { enabled };
  }).immediate();
}
export function isMutedOffer(save: SaveHandle, id: string): boolean {
  if (state(save).mutedOfferIds.includes(id)) return true;
  // Closed muted offers have no delivery receipt. Preserve their hidden history after pruning.
  const offer = save.db.select().from(tradeOffer).where(eq(tradeOffer.id, id)).get();
  // An ACCEPTED offer was never muted (muted offers cannot be accepted), so its idempotent replay stays allowed.
  return !!offer && offer.status !== 'PROPOSED' && offer.status !== 'ACCEPTED' && !save.db.select({ id: inboxMessage.id }).from(inboxMessage).where(eq(inboxMessage.id, `offer-${id}`)).get();
}
/** Call within the offer lifecycle transaction; only pending offers need settings identity. */
export function pruneMutedOffers(save: SaveHandle): void {
  const s = state(save);
  if (!s.mutedOfferIds.length) return;
  const pending = new Set(save.db.select({ id: tradeOffer.id }).from(tradeOffer).where(eq(tradeOffer.status, 'PROPOSED')).all().map(o => o.id));
  const mutedOfferIds = s.mutedOfferIds.filter(id => pending.has(id));
  if (mutedOfferIds.length !== s.mutedOfferIds.length) write(save, { ...s, mutedOfferIds });
}
/** Called inside the generator's transaction; muted identity is kept outside replay-critical offer receipts. */
export function captureOfferDelivery(save: SaveHandle, id: string): boolean {
  const s = state(save);
  if (s.mutedOfferIds.includes(id)) return false;
  if (s.enabled) return true;
  write(save, { ...s, mutedOfferIds: [...s.mutedOfferIds, id] });
  return false;
}
