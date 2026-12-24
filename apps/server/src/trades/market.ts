import { eq } from 'drizzle-orm';
import { draftPick, rosterSlot, saveMeta, type SaveHandle } from '@nba/schema';
import { TradeError } from '../transactions/tradeService.js';
import { savedMetaRowIfAny } from '../save/settingsMemo.js';

export interface MarketTag { teamId: string; kind: 'PLAYER' | 'PICK'; assetId: string; status: 'UNTOUCHABLE' | 'ON_THE_BLOCK' }
export interface TradeMarketDto { version: 1; tags: MarketTag[] }
export function parseTradeMarket(raw: unknown): TradeMarketDto {
  const empty: TradeMarketDto = { version: 1, tags: [] };
  if (!raw || typeof raw !== 'object') return empty;
  const value = raw as Partial<TradeMarketDto>;
  if (value.version !== 1 || !Array.isArray(value.tags) || value.tags.length > 900) return empty;
  const seen = new Set<string>(), counts = new Map<string, number>();
  for (const t of value.tags) {
    if (!t || typeof t !== 'object' || typeof t.teamId !== 'string' || !t.teamId || t.teamId.length > 100 || typeof t.assetId !== 'string' || !t.assetId || t.assetId.length > 200
      || !['PLAYER', 'PICK'].includes(t.kind) || !['UNTOUCHABLE', 'ON_THE_BLOCK'].includes(t.status)) return empty;
    const group = `${t.teamId}:${t.kind}`, key = `${group}:${t.assetId}`;
    const count = (counts.get(group) ?? 0) + 1;
    if (seen.has(key) || count > 15) return empty;
    seen.add(key); counts.set(group, count);
  }
  return { version: 1, tags: value.tags.map(t => ({ teamId: t.teamId, kind: t.kind, assetId: t.assetId, status: t.status })) };
}

/** Stale ownership tags never follow an asset to its next franchise. */
export function tradeMarketView(save: SaveHandle): TradeMarketDto {
  const meta = savedMetaRowIfAny(save);
  const market = parseTradeMarket(meta?.settings.tradeMarket);
  if (!market.tags.length) return market;
  const slots = save.db.select().from(rosterSlot).all();
  const picks = save.db.select().from(draftPick).all();
  return { version: 1, tags: market.tags.filter(t => t.teamId === meta?.userTeamId && (t.kind === 'PLAYER'
    ? slots.some(s => s.playerId === t.assetId && s.teamId === t.teamId)
    : picks.some(p => p.id === t.assetId && p.currentOwnerId === t.teamId && !p.extinguished))) };
}

export function setMarketTag(save: SaveHandle, raw: unknown): TradeMarketDto {
  if (!raw || typeof raw !== 'object') throw new TradeError(400, 'INVALID_MARKET_TAG', 'Choose a player or pick and its market status.');
  const input = raw as Record<string, unknown>;
  if ((input.kind !== 'PLAYER' && input.kind !== 'PICK') || typeof input.assetId !== 'string' || !input.assetId || input.assetId.length > 200
    || (input.status !== null && input.status !== 'UNTOUCHABLE' && input.status !== 'ON_THE_BLOCK')) throw new TradeError(400, 'INVALID_MARKET_TAG', 'Invalid asset or market status.');
  return save.sqlite.transaction(() => {
    const meta = save.db.select().from(saveMeta).get();
    const teamId = meta?.userTeamId;
    const owned = teamId && (input.kind === 'PLAYER'
      ? save.db.select().from(rosterSlot).all().some(s => s.playerId === input.assetId && s.teamId === teamId)
      : save.db.select().from(draftPick).all().some(p => p.id === input.assetId && p.currentOwnerId === teamId && !p.extinguished));
    if (!meta || !teamId || !owned) throw new TradeError(409, 'MARKET_ASSET_NOT_OWNED', 'Only assets currently owned by your franchise can be tagged.');
    const market = tradeMarketView(save);
    const tags = market.tags.filter(t => t.kind !== input.kind || t.assetId !== input.assetId);
    if (input.status !== null) {
      if (tags.filter(t => t.teamId === teamId && t.kind === input.kind).length >= 15) throw new TradeError(409, 'MARKET_TAG_LIMIT', 'At most 15 tags per asset kind can be saved.');
      tags.push({ teamId, kind: input.kind as MarketTag['kind'], assetId: input.assetId as string, status: input.status as MarketTag['status'] });
    }
    tags.sort((a, b) => a.kind.localeCompare(b.kind) || a.assetId.localeCompare(b.assetId));
    const next: TradeMarketDto = { version: 1, tags };
    save.db.update(saveMeta).set({ settings: { ...meta.settings, tradeMarket: next } }).where(eq(saveMeta.id, meta.id)).run();
    return next;
  }).immediate();
}
