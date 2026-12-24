'use client';

import type { CpuOfferDto } from '@nba/server/api';
import Link from 'next/link';
import { useState, useTransition } from 'react';
import { respondToOfferAction } from '../../lib/trade-actions';

const STATUS: Record<string, { label: string; tone: string }> = {
  COUNTERED: { label: 'Counteroffer completed', tone: 'positive' },
  PROPOSED: { label: 'Awaiting your answer', tone: 'warning' },
  ACCEPTED: { label: 'Accepted', tone: 'positive' },
  REJECTED: { label: 'Declined', tone: '' },
  EXPIRED: { label: 'Expired', tone: '' },
};

/** One CPU offer: what you receive, what you send, why, and (while pending) Accept / Decline. */
export function OfferCard({ offer, userTeamId, onDecide, pending, message }: {
  offer: CpuOfferDto; userTeamId: string | null; pending?: boolean; message?: string;
  onDecide?: (decision: 'accept' | 'decline') => void;
}) {
  const receive = offer.assets.filter(a => a.to === userTeamId);
  const send = offer.assets.filter(a => a.from === userTeamId);
  const status = STATUS[offer.status] ?? { label: offer.status, tone: '' };
  const open = offer.status === 'PROPOSED';
  return <article className="lottery-copy trade-offer" aria-labelledby={`offer-${offer.id}`}>
    <h3 id={`offer-${offer.id}`}>{offer.proposerName} <span className={`badge ${status.tone}`}>{status.label}</span></h3>
    <p className="muted"><time dateTime={offer.createdDate}>{offer.createdDate}</time> · {open ? <>expires after <time dateTime={offer.expires}>{offer.expires}</time></> : offer.id}</p>
    <div className="trade-offer-legs">
      <div><h4>You receive</h4><ul>{receive.map(a => <li key={a.id}>{a.label}</li>)}</ul>{!receive.length && <p>Nothing</p>}</div>
      <div><h4>You send</h4><ul>{send.map(a => <li key={a.id}>{a.label}</li>)}</ul>{!send.length && <p>Nothing</p>}</div>
    </div>
    <p>{offer.explanation}</p>
    {open && onDecide && <div className="plan-actions">
      <button type="button" disabled={pending} onClick={() => onDecide('accept')}>{pending ? 'Working…' : 'Accept'}</button>
      <button type="button" disabled={pending} onClick={() => onDecide('decline')}>Decline</button>
      <Link href={`/trades?teams=${encodeURIComponent(offer.proposal.teams.join(','))}&counteroffer=${encodeURIComponent(offer.id)}${offer.draft ? '&returnTo=draft' : ''}`}>Review / Counteroffer</Link>
    </div>}
    {message && <p role="status">{message}</p>}
  </article>;
}

/** CPU trade offers to your team (trade AI slice 3). Pending offers first, then the five most recent closed ones. */
export function TradeOffers({ offers, userTeamId }: { offers: CpuOfferDto[]; userTeamId: string | null }) {
  const [messages, setMessages] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [, start] = useTransition();
  const pendingOffers = offers.filter(o => o.status === 'PROPOSED');
  const closed = offers.filter(o => o.status !== 'PROPOSED').slice(0, 5);
  const decide = (id: string, decision: 'accept' | 'decline') => {
    setBusy(id);
    start(async () => {
      try {
        const r = await respondToOfferAction(id, decision);
        setMessages(m => ({ ...m, [id]: r.message }));
      } catch {
        setMessages(m => ({ ...m, [id]: 'The decision could not be sent. Nothing was changed; try again.' }));
      } finally { setBusy(null); }
    });
  };
  return <section className="panel" aria-labelledby="trade-offers">
    <div className="panel-heading"><h2 id="trade-offers">Offers from other teams</h2><p>{pendingOffers.length ? `${pendingOffers.length} awaiting your answer` : 'No pending offers'}</p></div>
    {!offers.length && <div className="lottery-copy"><p>No team has made you an offer yet. CPU teams call during weekly checks and the deadline rush.</p></div>}
    {[...pendingOffers, ...closed].map(o => <OfferCard key={o.id} offer={o} userTeamId={userTeamId} pending={busy === o.id}
      onDecide={d => decide(o.id, d)} {...(messages[o.id] ? { message: messages[o.id] } : {})} />)}
  </section>;
}
