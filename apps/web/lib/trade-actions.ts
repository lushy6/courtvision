'use server';

import type { TradeCommitCommand, TradeProposalDto } from '@nba/server/api';
import { refresh } from 'next/cache';
import { executeProposal, offerOutcome, respondToOffer, validateProposal } from './trade-api';

// Keep structured conflict/rejection details; these are not menu redirects.
export async function validateTradeAction(proposal: TradeProposalDto) { return validateProposal(proposal); }
export async function commitTradeAction(command: TradeCommitCommand) { return executeProposal(command); }

/** Accept or decline a CPU trade offer. The server re-validates and is the authority; this only relays. */
export async function respondToOfferAction(offerId: string, decision: 'accept' | 'decline') {
  if (typeof offerId !== 'string' || !offerId || offerId.length > 200 || (decision !== 'accept' && decision !== 'decline')) {
    return { ok: false, message: 'Invalid decision.' };
  }
  const reply = await respondToOffer(offerId, decision);
  refresh();
  return { ok: !('error' in reply) && reply.data.status !== 'EXPIRED', message: offerOutcome(reply) };
}

/** Roster and owned picks for a team added to the trade board (2–4 teams); null when the team is unknown or the API is down. */
export async function loadTradeTeamAction(teamId: string) {
  if (typeof teamId !== 'string' || !/^[A-Z]{2,4}$/.test(teamId)) return null;
  const { tryApi } = await import('./api');
  const id = encodeURIComponent(teamId);
  const [roster, picks] = await Promise.all([
    tryApi<import('@nba/server/api').TeamRosterDto>(`/teams/${id}/roster`),
    tryApi<import('@nba/server/api').TeamPicksDto>(`/teams/${id}/picks`),
  ]);
  return roster && picks ? { roster, picks } : null;
}

export async function saveCounterofferAction(id: string, proposal: TradeProposalDto) { const { tradeRequest } = await import('./trade-api'); return tradeRequest<import('@nba/server/api').CounterofferDto>(`offers/${encodeURIComponent(id)}/counter/draft`, proposal); }
export async function validateCounterofferAction(id: string, proposal: TradeProposalDto) { const { tradeRequest } = await import('./trade-api'); return tradeRequest<import('@nba/server/api').TradePreview>(`offers/${encodeURIComponent(id)}/counter/validate`, proposal); }
export async function commitCounterofferAction(id: string, command: TradeCommitCommand) { const { tradeRequest } = await import('./trade-api'); return tradeRequest<import('@nba/server/api').TradeCommitResult>(`offers/${encodeURIComponent(id)}/counter/commit`, command); }
export async function prepareDraftOffersAction() {
  const base = (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
  const response = await fetch(`${base}/api/draft/trade-offers/prepare`, { method: 'POST', cache: 'no-store' });
  const body = await response.json();
  if (!response.ok) return { error: body.message ?? 'Draft offers could not be loaded.' };
  return { room: body as import('@nba/server/api').DraftRoomDto };
}
