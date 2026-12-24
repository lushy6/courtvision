'use client';

import type { DraftRoomDto, DraftRoomPick, PublicProspect } from '@nba/server/api';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { OfferCard } from '../trades/offers';
import { TeamLogo } from '../media';
import { prepareDraftOffersAction, respondToOfferAction } from '../../lib/trade-actions';
import { useEffect, useState, useTransition, type ReactNode } from 'react';
import { draftSelectAction, draftSimulateAction } from '../../lib/actions';

const STOP_TEXT: Record<string, string> = {
  USER_ON_CLOCK: 'You are on the clock.',
  ROUND_COMPLETE: 'The round is complete.',
  COMPLETE: 'The draft is complete.',
  LIMIT: 'Simulation paused.',
  BLOCKED: 'The draft is paused at an unresolved pick.',
};
const slotText = (p: DraftRoomPick) => p.number === null ? `Round ${p.round} · position pending` : p.round === 1 ? `No. ${p.number}` : `Round ${p.round}, pick ${p.number}`;
const DRAFT_VIEWS = [
  { id: 'prospects', label: 'Available prospects' },
  { id: 'order', label: 'Pick order' },
  { id: 'contracts', label: 'Rookie contracts' },
] as const;

type DraftView = (typeof DRAFT_VIEWS)[number]['id'];

export function DraftRoom({ room: supplied, rookieContracts, initialView }: { room: DraftRoomDto; rookieContracts: ReactNode; initialView: DraftView }) {
  const [room, setRoom] = useState(supplied);
  const [checkingOffers, setCheckingOffers] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [view, setView] = useState(initialView);
  const [search, setSearch] = useState('');
  const router = useRouter();
  useEffect(() => { setRoom(supplied); }, [supplied]);
  useEffect(() => {
    let active = true;
    setCheckingOffers(true);
    prepareDraftOffersAction().then(result => { if (active) { if ('room' in result) setRoom(result.room); else setMessage({ tone: 'danger', text: result.error }); } }).catch(() => { if (active) setMessage({ tone: 'danger', text: 'Draft offers could not be checked. Reload to retry.' }); }).finally(() => { if (active) setCheckingOffers(false); });
    return () => { active = false; };
  }, [supplied.onClock?.pickId]);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 500); return () => clearInterval(timer); }, []);
  const offers = (room.offers ?? []).filter(o => o.draft && o.draft.expiresAt > now);
  const tradeLink = (kind: 'rights' | 'pick', id: string) => `/trades?${kind}=${encodeURIComponent(id)}&returnTo=draft`;
  const decide = (id: string, decision: 'accept' | 'decline') => start(async () => {
    const result = await respondToOfferAction(id, decision);
    setMessage({ tone: result.ok ? 'positive' : 'danger', text: result.message });
    const refreshed = await prepareDraftOffersAction();
    if ('room' in refreshed) setRoom(refreshed.room);
    router.refresh();
  });
  const [pending, start] = useTransition();
  const [choice, setChoice] = useState<PublicProspect | null>(null);
  const [message, setMessage] = useState<{ tone: 'positive' | 'danger' | 'neutral'; text: string } | null>(null);
  const clock = room.onClock;
  const userOnClock = room.status === 'OPEN' && clock?.isUser === true;
  const canSimulate = room.status === 'OPEN' && !!clock && !userOnClock;
  const interrupted = checkingOffers || offers.length > 0;

  const simulate = (mode: Parameters<typeof draftSimulateAction>[0]) => start(async () => {
    setChoice(null);
    const result = await draftSimulateAction(mode);
    if ('error' in result) setMessage({ tone: 'danger', text: result.error });
    else {
      const pick = mode === 'next-pick' ? result.selections[0] : undefined;
      const summary = pick ? `${pick.playerName} was selected.` : `${result.made} pick${result.made === 1 ? '' : 's'} made.`;
      const stop = mode === 'next-pick' && result.stoppedReason === 'LIMIT' ? '' : STOP_TEXT[result.stoppedReason];
      setMessage({ tone: 'neutral', text: stop ? `${summary} ${stop}` : summary });
    }
  });
  const confirm = () => start(async () => {
    if (!clock || !choice) return;
    const result = await draftSelectAction(clock.pickId, choice.id);
    setMessage('error' in result ? { tone: 'danger', text: result.error } : { tone: 'positive', text: `You selected ${choice.name} at ${slotText(clock)}.` });
    setChoice(null);
  });

  const made = room.picks.filter((p) => p.status === 'MADE');
  const lastPick = made.at(-1);
  const clockIndex = clock ? room.picks.findIndex(p => p.pickId === clock.pickId) : -1;
  const upcoming = clockIndex < 0 ? [] : room.picks.slice(clockIndex, clockIndex + 7);
  const query = search.trim().toLowerCase();
  const prospects = room.available.filter(p => p.name.toLowerCase().includes(query));
  return <div className="draft-night">
    <div className="draft-night-toolbar">
      <p>{room.year} League Draft <span>· {made.length} of {room.picks.length} picks made</span></p>
      <Link href="/draft">Media board <span aria-hidden="true">↗</span></Link>
    </div>
    <section className="draft-night-stage" aria-labelledby="draft-night-title">
      <div className="draft-night-lead">
        <h1 id="draft-night-title">Draft Night</h1>
        <div className="draft-night-update" aria-live="polite">
          {message ? <span className={message.tone}>{message.text}</span>
            : lastPick?.player && <>Last pick · {lastPick.teamName} selected <strong>{lastPick.player.name}</strong></>}
        </div>
        <div className="draft-night-actions">
          {room.tradesEnabled && userOnClock && clock && <Link href={tradeLink('pick', clock.pickId)}>Trade / shop this pick</Link>}
          {room.status === 'COMPLETE' ? <Link href="/offseason#offseason-calendar">Continue to the offseason →</Link> : <>
            <button type="button" className="primary-button" onClick={() => simulate('next-pick')} disabled={pending || !canSimulate}>Sim next pick</button>
            <button type="button" onClick={() => simulate('to-user')} disabled={pending || !canSimulate}>Sim to my pick</button>
            <button type="button" onClick={() => simulate('round')} disabled={pending || !canSimulate}>Sim round</button>
          </>}
        </div>
      </div>
      <div className="draft-night-showcase">
        {clock && <TeamLogo key={clock.teamId} id={clock.teamId} size={76} className="draft-night-team-mark" />}
        <div>
          <p className="draft-night-label">{room.status === 'BLOCKED' ? 'Draft paused' : userOnClock ? 'Your pick' : clock ? 'On the clock' : 'Draft status'}</p>
          <h2>{clock?.teamName ?? (room.status === 'COMPLETE' ? 'Draft complete' : 'Draft not open')}</h2>
          {clock && <p className="text-muted">{clock.number === null ? `Round ${clock.round} · Position pending` : `Round ${clock.round} · Pick ${clock.number}`}{clock.originalTeamId !== clock.teamId ? ` · Via ${clock.originalTeamId}` : ''}</p>}
        </div>
      </div>
      {room.reason && <div className="draft-night-blocker">
        {room.status === 'BLOCKED' ? <>
          <p className="warning" role="status">Draft paused until this pick is resolved.</p>
          <details key={clock?.pickId} className="text-muted">
            <summary className="cursor-pointer">Why is this pick blocked?</summary>
            <p className="mt-2 max-w-prose text-sm">{room.reason}</p>
          </details>
        </> : <p className="warning" role="status">{room.reason}</p>}
      </div>}
    </section>
    {!!upcoming.length && <ol className="draft-night-ribbon" aria-label="Upcoming picks">
      {upcoming.map(p => <li key={p.pickId} aria-current={p.pickId === clock?.pickId ? 'step' : undefined}>
        <TeamLogo key={p.teamId} id={p.teamId} size={22} />
        <span title={p.teamName}>{p.overall === null ? '—' : `#${p.overall}`} <strong>{p.teamId}</strong>{p.isUser && <span className="draft-night-label">You</span>}</span>
      </li>)}
    </ol>}

    {offers.length > 0 && <section className="panel" aria-label="Draft-night trade proposal"><div className="lottery-copy"><h2>Rival GM calling</h2><p>Your pick is paused while this offer is open. Decline or let the saved timer expire to resume choosing a prospect.</p></div>
      {offers.map(o => <div key={o.id}><p className="px-4" role="timer">{Math.max(0, Math.ceil((o.draft!.expiresAt - now) / 1000))} seconds remaining</p><OfferCard offer={o} userTeamId={room.userTeamId} pending={pending} onDecide={decision => decide(o.id, decision)} /></div>)}
    </section>}
    {userOnClock && !interrupted && choice && clock && <section className="panel" aria-labelledby="confirm-title">
      <div className="panel-heading"><h2 id="confirm-title">Confirm selection</h2></div>
      <div className="lottery-copy"><p>Select <strong>{choice.name}</strong> ({choice.position}, age {choice.age}, est. OVR {choice.estimatedOverall}, range {choice.estimatedRangeLow}–{choice.estimatedRangeHigh}) with {slotText(clock)}? This cannot be undone.</p></div>
      <div className="plan-actions"><div />
        <button type="button" onClick={() => setChoice(null)} disabled={pending}>Cancel</button>
        <button type="button" className="primary-button" onClick={confirm} disabled={pending}>{pending ? 'Submitting…' : `Draft ${choice.name}`}</button>
      </div>
    </section>}

    <div className="panel draft-night-workspace">
      <div className="draft-night-tabs" role="group" aria-label="Draft Room views">
        {DRAFT_VIEWS.map(tab => <button key={tab.id} type="button" aria-pressed={view === tab.id} aria-controls={`draft-view-${tab.id}`}
          onClick={() => { setView(tab.id); setChoice(null); }}>{tab.label}</button>)}
      </div>
      <section className="draft-night-view" id="draft-view-prospects" hidden={view !== 'prospects'} aria-label="Available prospects">
      <div className="panel-heading draft-night-board-heading">
        <p>{room.available.length} remaining · Media estimates</p>
        <input type="search" aria-label="Search prospects" placeholder="Search prospects" value={search} onChange={e => setSearch(e.target.value)} />
      </div>
      <div className="table-scroll"><table>
        <caption className="sr-only">Undrafted prospects in media board order</caption>
        <thead><tr><th scope="col" className="numeric">Rank</th><th scope="col">Prospect</th><th scope="col">Pos</th><th scope="col" className="numeric">Age</th><th scope="col" className="numeric">Est. OVR</th><th scope="col">Range</th><th scope="col"><span className="sr-only">Action</span></th></tr></thead>
        <tbody>{prospects.map((p) => <tr key={p.id}>
          <td className="numeric muted">{p.rank}</td><th scope="row">{p.name}</th><td>{p.position}</td><td className="numeric">{p.age}</td>
          <td className="numeric strong">{p.estimatedOverall}</td><td className="muted">{p.estimatedRangeLow}–{p.estimatedRangeHigh}</td>
          <td>{userOnClock && <button type="button" onClick={() => setChoice(p)} disabled={pending || interrupted} aria-label={`Choose ${p.name}`}>Choose</button>}</td>
        </tr>)}</tbody>
      </table></div>
      {!prospects.length && <p className="lottery-copy text-muted">{query ? 'No matching prospects.' : 'No prospects available.'}</p>}
    </section>

    <section className="draft-night-view" id="draft-view-order" hidden={view !== 'order'} aria-label="Pick order">
      <div className="table-scroll"><table>
        <caption className="sr-only">Every pick with its owner and selection</caption>
        <thead><tr><th scope="col">Pick</th><th scope="col">Team</th><th scope="col">Selection</th><th scope="col">Status</th><th scope="col">Trade</th></tr></thead>
        <tbody>{room.picks.map((p) => <tr key={p.pickId} aria-current={p.status === 'ON_CLOCK' ? 'step' : undefined}>
          <td>{slotText(p)}</td><td><span className="draft-night-order-team"><TeamLogo id={p.teamId} size={20} /><span>{p.teamName}{p.isUser ? ' (you)' : ''}{p.originalTeamId !== p.teamId ? <span className="muted"> · via {p.originalTeamId}</span> : null}</span></span></td>
          <td>{p.player ? `${p.player.name} · ${p.player.position}` : '—'}</td>
          <td className={p.status === 'BLOCKED' ? 'warning' : p.status === 'ON_CLOCK' ? 'positive' : 'muted'} title={p.blockedReason ?? undefined}>{p.status.replace('_', ' ').toLowerCase()}</td>
          <td>{p.isUser && room.tradesEnabled && (p.status === 'ON_CLOCK' || p.status === 'UPCOMING') && <Link href={tradeLink('pick', p.pickId)}>Trade pick</Link>}{p.player && room.unsignedRights?.some(r => r.playerId === p.player!.id) && <Link href={tradeLink('rights', p.player.id)}>Trade rights</Link>}</td>
        </tr>)}</tbody>
      </table></div>
    </section>
    <section className="draft-night-view draft-night-contracts" id="draft-view-contracts" hidden={view !== 'contracts'} aria-label="Rookie contracts">
      {rookieContracts ?? <p className="lottery-copy text-muted">Your drafted players will appear here.</p>}
      {!!room.unsignedRights?.length && <div className="lottery-copy"><h2>Trade unsigned rights</h2><ul>{room.unsignedRights.map(r => <li key={r.playerId}><Link href={tradeLink('rights', r.playerId)}>{r.name} · Round {r.round}, pick {r.number}</Link></li>)}</ul></div>}
    </section>
    </div>
  </div>;
}
