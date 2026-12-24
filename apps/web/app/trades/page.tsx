import { TradeFinder } from '../../components/trades/finder';
import type { TradeProposalDto } from '@nba/server/api';
import { OfferDelivery } from '../../components/trades/offer-delivery';
import type { OfferDeliveryDto } from '@nba/server/api';
import { TradeMarket } from '../../components/trades/market';
import { WarRoom } from '../../components/trades/war-room';
import type { WarRoomDto } from '@nba/server/api';
import type { TradeMarketDto } from '@nba/server/api';
import type { CpuOfferDto, LeagueDto, RosterPlayerDto, TeamPicksDto, TeamRosterDto, TeamSummaryDto, TransactionHistoryDto } from '@nba/server/api';
import type { Metadata } from 'next';
import { BelowBoardTabs } from '../../components/trades/below-board-tabs';
import { TradeOffers } from '../../components/trades/offers';
import { TradeProposal } from '../../components/trades/proposal';
import { TransactionHistory } from '../../components/trades/history';
import { api, tryApi } from '../../lib/api';

export const metadata: Metadata = { title: 'Trades & transactions' };

const MAX_TEAMS = 4;

/** Card details for the finder / trading block. */
const playerMeta = (p: RosterPlayerDto, teamId: string | null) => ({ id: p.id, name: p.name, teamId, pos: p.positions.join('/'), ovr: p.overall, salary: p.capHit, yearsLeft: p.yearsLeft, stats: p.stats });

export default async function TradesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const [teams, league, history, offers, query] = await Promise.all([
    api<TeamSummaryDto[]>('/teams'), api<LeagueDto>('/league'), api<TransactionHistoryDto>('/transactions'),
    tryApi<{ offers: CpuOfferDto[] }>('/trades/offers'), searchParams,
  ]);
  const counter = typeof query.counteroffer === 'string' ? await tryApi<import('@nba/server/api').CounterofferDto>(`/trades/offers/${encodeURIComponent(query.counteroffer)}/counter`) : null;
  const rightsInventory = await tryApi<import('@nba/server/api').TradeRightsInventoryDto>('/trades/rights');
  const known = (id: unknown): id is string => typeof id === 'string' && teams.some((t) => t.id === id);
  // ?teams=BOS,LAL,MIA opens a 3-team board; ?from/&to (league table "Trade" links) still work.
  const asked = [
    ...(typeof query.teams === 'string' ? query.teams.split(',') : []),
    ...(counter?.proposal.teams ?? []), query.from, query.to,
  ].filter(known);
  const user = league.userTeamId ?? null;
  const ordered = [...new Set([user ?? teams[0]?.id, ...asked].filter(known))];
  if (ordered.length < 2) { const other = teams.find((t) => !ordered.includes(t.id)); if (other) ordered.push(other.id); }
  const selected = ordered.slice(0, MAX_TEAMS);
  const [rosters, picks] = await Promise.all([
    Promise.all(selected.map((id) => api<TeamRosterDto>(`/teams/${encodeURIComponent(id)}/roster`))),
    Promise.all(selected.map((id) => api<TeamPicksDto>(`/teams/${encodeURIComponent(id)}/picks`))),
  ]);
  const offerList = offers?.offers ?? [];
  const [market, delivery, warRoom] = await Promise.all([tryApi<TradeMarketDto>('/trades/market'), tryApi<OfferDeliveryDto>('/trades/offer-delivery'), tryApi<WarRoomDto>('/trades/war-room')]);
  const mine = rosters.find(r => r.team.id === user);
  const myPicks = picks.find(p => p.teamId === user);
  const marketAssets = [
    ...(mine?.players.map(p => ({ kind: 'PLAYER' as const, id: p.id, label: p.name, meta: playerMeta(p, user) })) ?? []),
    ...(myPicks?.owned.map(p => ({ kind: 'PICK' as const, id: p.id, label: `${p.draftYear} round ${p.round} - ${p.originalOwnerId}` })) ?? []),
  ];
  const finderOwned = marketAssets.map(a => ({ kind: a.kind, assetId: a.id, label: a.label, meta: 'meta' in a ? a.meta : undefined }));
  const finderTargets = [
    ...rosters.filter(r => r.team.id !== user).flatMap(r => r.players.map(p => ({ kind: 'PLAYER' as const, assetId: p.id, label: `${r.team.id}: ${p.name}`, meta: playerMeta(p, r.team.id) }))),
    ...picks.filter(p => p.teamId !== user).flatMap(p => p.owned.map(k => ({ kind: 'PICK' as const, assetId: k.id, label: `${p.teamId}: ${k.draftYear} round ${k.round} - ${k.originalOwnerId}` }))),
  ];
  let initialProposal: TradeProposalDto | undefined;
  if (typeof query.proposal === 'string' && query.proposal.length < 10000) {
    try {
      const parsed = JSON.parse(query.proposal) as TradeProposalDto;
      if (Array.isArray(parsed.teams) && parsed.teams.length === selected.length && parsed.teams.every(t => selected.includes(t))
        && Array.isArray(parsed.assets) && parsed.assets.length <= 20 && parsed.assets.every(a => a && (a.kind === 'PLAYER' || a.kind === 'PICK' || a.kind === 'DRAFT_RIGHTS' || a.kind === 'CASH') && selected.includes(a.from) && selected.includes(a.to))) initialProposal = parsed;
    } catch { /* Ignore invalid board links. All proposals still require authoritative validation. */ }
  }
  if (counter) initialProposal = counter.proposal;
  if (!initialProposal && typeof query.rights === 'string') { const right = rightsInventory?.rights.find(r => r.playerId === query.rights && selected.includes(r.owner)); if (right) initialProposal = { teams: selected, assets: [{ kind: 'DRAFT_RIGHTS', playerId: right.playerId, from: right.owner, to: selected.find(t => t !== right.owner)! }] }; }
  if (!initialProposal && typeof query.pick === 'string') { const owner = picks.find(p => p.owned.some(k => k.id === query.pick)); if (owner) initialProposal = { teams: selected, assets: [{ kind: 'PICK', pickId: query.pick, from: owner.teamId, to: selected.find(t => t !== owner.teamId)! }] }; }
  const rightsAssets = (rightsInventory?.rights ?? []).filter(r => r.owner === user).map(r => ({ kind: 'DRAFT_RIGHTS' as const, assetId: r.playerId, label: `${r.name} - unsigned rights` }));
  return <div className="trade-machine">
    <div className="page-heading"><div><h1>Trade machine</h1><p className="subheading">Build a deal with up to four teams. Every team is checked against the salary, apron, hard-cap and roster rules.</p></div></div>
    {warRoom?.open && user && <WarRoom initial={warRoom} labels={Object.fromEntries(marketAssets.map(a => [a.id, a.label]))} />}
    {delivery && user && <OfferDelivery enabled={delivery.enabled} />}
    <div className="trade-machine-tools">{user && <TradeFinder scope={`${league.saveName}:${user}:${league.season}`} initialAsset={typeof query.rights === 'string' ? `DRAFT_RIGHTS:${query.rights}` : typeof query.pick === 'string' ? `PICK:${query.pick}` : undefined} owned={[...finderOwned, ...rightsAssets]} targets={finderTargets} teams={teams.filter(t => t.id !== user)} />}
    {market && user && <TradeMarket initial={market} assets={marketAssets} />}
    </div>
    {selected.length >= 2
      ? <TradeProposal key={`${selected.join(':')}:${typeof query.counteroffer === 'string' ? query.counteroffer : ''}:${typeof query.rights === 'string' ? query.rights : ''}:${typeof query.pick === 'string' ? query.pick : ''}:${typeof query.proposal === 'string' ? query.proposal : ''}`} initialProposal={initialProposal} counteroffer={counter ?? undefined} rights={rightsInventory?.rights ?? []} returnToDraft={query.returnTo === 'draft'} rosters={rosters} picks={picks} allTeams={teams} userTeamId={user} />
      : <p>Two saved teams are required to build a proposal.</p>}
    <div className="mt-6">
      <BelowBoardTabs tabs={[
        { id: 'offers', label: 'CPU offers', count: offerList.length, content: offers ? <TradeOffers offers={offerList} userTeamId={user} /> : <p className="text-sm text-muted">Offers are unavailable right now.</p> },
        { id: 'history', label: 'Transaction history', content: <TransactionHistory history={history} /> },
      ]} />
    </div>
  </div>;
}
