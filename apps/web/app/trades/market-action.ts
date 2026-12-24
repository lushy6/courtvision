'use server';
import type { MarketTag, TradeMarketDto } from '@nba/server/api';
import { refresh } from 'next/cache';
import { tradeRequest } from '../../lib/trade-api';
import type { OfferDeliveryDto } from '@nba/server/api';
import type { TradeFinderDto, TradeFinderInput, WarRoomDto } from '@nba/server/api';
export async function findTradeOffers(input: TradeFinderInput) { return tradeRequest<TradeFinderDto>('finder', input); }
export async function saveOfferDelivery(enabled: boolean) {
  const result = await tradeRequest<OfferDeliveryDto>('offer-delivery', { enabled });
  if ('data' in result) refresh();
  return result;
}
export async function saveMarketTag(kind: MarketTag['kind'], assetId: string, status: MarketTag['status'] | null) {
  const result = await tradeRequest<TradeMarketDto>('market', { kind, assetId, status });
  if ('data' in result) refresh();
  return result;
}
export async function advanceWarRoom() { return tradeRequest<WarRoomDto>('war-room/tick', {}); }
