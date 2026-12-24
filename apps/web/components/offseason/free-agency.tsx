'use client';

import type { FreeAgencyDto, OffseasonAdvanceMode, OffseasonCalendarDto, QualifyingOfferDto } from '@nba/server/api';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { playerPath, teamPath } from '../../lib/api';
import {
  advanceOffseasonAction,
  decideOfferSheetMatchAction,
  makeOfferSheetAction,
  qualifyingOfferAction,
  renounceHoldAction,
  withdrawOfferAction,
  withdrawOfferSheetAction,
  type OffseasonActionResult,
} from '../../lib/offseason-actions';
import { label as displayLabel } from '../../lib/format';
import { useTableView } from '../../lib/use-table-view';
import { PlayerPhoto, TeamLogo } from '../media';
import { ComparePlayerButton, PlayerComparison } from '../player-comparison';
import { SchemeStars } from '../scheme-stars';
import { Money, Ovr, TableScroll } from '../ui';
import { SortButton } from '../war-room/team-table';
import { FaOfferEditor, MECH_LABEL, type FaOfferTarget } from './fa-offer-editor';
import { OffseasonTaskSection } from './task-section';

const label = (s: number) => `${s}-${String(s + 1).slice(2)}`;

type Msg ={ tone: 'positive' | 'danger'; text: string } | null;

function useAction() {
  const [message, setMessage] = useState<Msg>(null);
  const [pending, start] = useTransition();
  const run = (fn: () => Promise<OffseasonActionResult>, ok: (r: unknown) => string) => start(async () => {
    setMessage(null);
    const r = await fn();
    setMessage('error' in r ? { tone: 'danger', text: r.error } : { tone: 'positive', text: ok(r.result) });
  });
  const live = <div className="lottery-copy" aria-live="polite">{message && <p className={message.tone} role={message.tone === 'danger' ? 'alert' : undefined}>{message.text}</p>}</div>;
  return { pending, run, live };
}

/** Offseason calendar: one day or up to a week. Stops early at deadlines, draft night and training camp. */
const shortDate = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** Offseason milestones as a timeline (passed dates filled), with the advance controls beside the current status. */
export function CalendarControls({ calendar, today = null }: { calendar: OffseasonCalendarDto; today?: string | null }) {
  const { pending, run, live } = useAction();
  const router = useRouter();
  const go =(mode: OffseasonAdvanceMode) => run(() => advanceOffseasonAction(mode), (r) => {
    const x = r as { to: string; daysAdvanced: number; stopDetail: string | null; events: { kind: string; summary: string }[] };
    const unavailable = x.events.filter(e => e.kind === 'QO_UNAVAILABLE').map(e => e.summary);
    return `Moved ${x.daysAdvanced} day${x.daysAdvanced === 1 ? '' : 's'} to ${x.to}; ${x.events.length} league event${x.events.length === 1 ? '' : 's'}.${x.stopDetail ? ` ${x.stopDetail}` : ''}${unavailable.length ? ` ${unavailable.join(' ')}` : ''}`;
  });
  const nextIndex = today ? calendar.keyDates.findIndex((k) => k.date > today) : 0;
  const nextMilestone = calendar.keyDates[nextIndex];
  return <div className="space-y-4 p-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      {calendar.canAdvance
        ? <p className="m-0 text-sm text-soft">The calendar is open. Advance to move through the offseason.</p>
        : calendar.retryable
          // Another writer held the save: a transient "busy, retry", not a game blocker.
          ? <p role="status" className="m-0 text-sm text-soft">{calendar.reason ?? 'The save is busy. Retry in a moment.'}{' '}<button type="button" onClick={() => router.refresh()}>Retry</button></p>
          : <p className="m-0 flex items-center gap-2 text-sm text-soft"><span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-ochre" />{calendar.reason}</p>}
      {calendar.canAdvance && <div role="group" aria-label="Advance the offseason calendar" className="flex flex-wrap gap-2">
        <button type="button" className="primary-button" disabled={pending} onClick={() => go('day')}>{pending ? 'Advancing…' : 'Advance one day'}</button>
        <button type="button" disabled={pending} onClick={() => go('week')}>Advance a week</button>
        {nextMilestone && <button type="button" disabled={pending} title={`${nextMilestone.label} · ${shortDate(nextMilestone.date)}`}
          onClick={() => go('milestone')}>Advance to next milestone</button>}
      </div>}
    </div>
    {calendar.keyDates.length > 0 && <ol aria-label="Key offseason dates" className="m-0 grid list-none p-0" style={{ gridTemplateColumns: `repeat(${calendar.keyDates.length}, minmax(0, 1fr))` }}>
      {calendar.keyDates.map((k, i) => {
        const done = today !== null && k.date <= today;
        const isNext = i === nextIndex;
        return <li key={k.label} className="relative pr-3">
          {/* Track segment to the next milestone. */}
          {i < calendar.keyDates.length - 1 && <span aria-hidden="true" className={`absolute left-3 right-0 top-[7px] h-px ${done ? 'bg-sage/60' : 'bg-white/12'}`} />}
          <span aria-hidden="true" className={`relative block h-[15px] w-[15px] rounded-full border-2 ${done ? 'border-sage bg-sage' : isNext ? 'border-fg bg-bg' : 'border-white/25 bg-bg'}`} />
          <p className={`m-0 mt-2.5 font-display text-lg font-bold uppercase leading-none ${isNext ? 'text-fg' : 'text-soft'}`}><time dateTime={k.date}>{shortDate(k.date)}</time></p>
          <p className="m-0 mt-1 text-[11px] text-muted">{k.date.slice(0, 4)}{isNext && <span className="ml-1.5 rounded bg-white/10 px-1 text-[10px] uppercase tracking-wider text-soft">Next</span>}</p>
          <p className="m-0 mt-1.5 text-[13px] leading-snug text-soft">{k.label}</p>
        </li>;
      })}
    </ol>}
    {live}
  </div>;
}

const QO_STATUS: Record<QualifyingOfferDto['status'], { text: string; tone: string }> = {
  PENDING: { text: 'Pending', tone: 'warning' }, TENDERED: { text: 'Tendered', tone: 'positive' }, NOT_TENDERED: { text: 'Not tendered', tone: 'muted' },
};

const exactDollars = (value: number) => '$' + value.toLocaleString('en-US', { maximumFractionDigits: 20 });

function ExactQoTerms({ terms }: { terms: NonNullable<QualifyingOfferDto['offer']>['tenderTerms'] }) {
  return <span className="tabular-nums">
    <span className="whitespace-nowrap"><strong>{exactDollars(terms.baseSalary)}</strong> base</span>
    {terms.likelyBonus !== 0 && ` · ${exactDollars(terms.likelyBonus)} likely bonus`}
    {terms.unlikelyBonus !== 0 && ` · ${exactDollars(terms.unlikelyBonus)} unlikely bonus`}
  </span>;
}

function QualifyingTerms({ offer }: { offer: NonNullable<QualifyingOfferDto['offer']> }) {
  const before = offer.tenderTerms;
  const after = offer.july1Terms;
  const unchanged = before.baseSalary === after.baseSalary && before.likelyBonus === after.likelyBonus && before.unlikelyBonus === after.unlikelyBonus;
  return <div className="space-y-1">
    <p><ExactQoTerms terms={before} /></p>
    <p className="text-xs text-soft">
      {unchanged ? 'Same terms from ' : 'From '}<time dateTime={offer.july1EffectiveOn}>{shortDate(offer.july1EffectiveOn)}</time>
      {!unchanged && <> · <ExactQoTerms terms={after} /></>}
    </p>
  </div>;
}

/** Your QO-eligible expiring players. A decision is final, so it takes a confirm step. */
export function QualifyingOfferList({ offers }: { offers: QualifyingOfferDto[] }) {
  const [confirming, setConfirming] = useState<{ id: string; tender: boolean } | null>(null);
  const { pending, run, live } = useAction();
  if (!offers.length) return <div className="lottery-copy"><p>None of your expiring players is eligible for a qualifying offer.</p></div>;
  return <>
    <TableScroll><table>
      <caption className="sr-only">Your qualifying-offer decisions</caption>
      <thead><tr><th scope="col">Player</th><th scope="col" className="text-center">OVR</th><th scope="col">Contract</th><th scope="col" className="numeric">Years of service</th><th scope="col" className="numeric">Current salary</th><th scope="col">One-year offer</th><th scope="col">Deadline</th><th scope="col">Status</th><th scope="col">Decision</th></tr></thead>
      <tbody>{offers.map((q) => {
        const c = confirming?.id === q.playerId ? confirming : null;
        return <tr key={q.playerId} id={`qo-${q.playerId}`}>
          <th scope="row"><Link href={playerPath(q.playerId)} className="flex min-w-32 items-center gap-2.5"><PlayerPhoto id={q.playerId} name={q.name} size={32} /><span>{q.name}</span></Link></th>
          <td className="text-center"><Ovr value={q.overall ?? null} /></td>
          <td className="whitespace-nowrap">{q.contractType === 'TWO_WAY' ? 'Two-way' : displayLabel(q.contractType)}</td>
          <td className="numeric">{q.nextYos}</td>
          <td className="numeric"><Money value={q.salary} /></td>
          <td className="min-w-44">{q.offer ? <><QualifyingTerms offer={q.offer} />
            <p className="mt-1 text-xs text-muted">{q.offer.evidence.minimumProjected ? 'Projected' : 'Published'} minimum · <span className="whitespace-nowrap">{exactDollars(q.offer.evidence.minimum)}</span></p>
          </> : <span className="muted">{q.unavailableReason ?? '—'}</span>}</td>
          <td><time dateTime={q.deadline}>{q.deadline}</time></td>
          <td><span className={`badge ${QO_STATUS[q.status].tone}`}>{QO_STATUS[q.status].text}</span></td>
          <td>{q.actionable
            ? c
              ? <div className="grid gap-2" role="group" aria-label={`Confirm qualifying offer for ${q.name}`}>
                  <p>{c.tender ? `Make ${q.name} a restricted free agent?` : `Let ${q.name} become an unrestricted free agent?`} This is final.</p>
                  {c.tender && q.offer && <QualifyingTerms offer={q.offer} />}
                  <div className="flex flex-wrap gap-2">
                    <button type="button" className={c.tender ? 'primary-button' : undefined} disabled={pending}
                      onClick={() => run(() => qualifyingOfferAction(q.playerId, c.tender, q.offer), () => { setConfirming(null); return `${q.name}: qualifying offer ${c.tender ? 'tendered' : 'not tendered'}.`; })}>
                      {pending ? 'Saving…' : c.tender ? 'Confirm tender' : 'Confirm no tender'}</button>
                    <button type="button" disabled={pending} onClick={() => setConfirming(null)}>Cancel</button>
                  </div>
                </div>
              : <div role="group" aria-label={`Qualifying offer for ${q.name}`} className="flex flex-wrap items-center gap-2">
                  <button type="button" className="primary-button whitespace-nowrap" disabled={pending || !q.offer} title={q.unavailableReason ?? undefined} onClick={() => setConfirming({ id: q.playerId, tender: true })}>Tender</button>
                  <button type="button" className="whitespace-nowrap" disabled={pending} onClick={() => setConfirming({ id: q.playerId, tender: false })}>Don’t tender</button>
                </div>
            : <span className="muted">{q.status === 'TENDERED' ? 'Restricted free agency'
              : q.status === 'NOT_TENDERED' ? 'Unrestricted free agency' : q.note}</span>}</td>
        </tr>;
      })}</tbody>
    </table></TableScroll>
    {live}
  </>;
}


/** Free agency: projected books, the market, your offers. Players answer on later calendar days. */
function MarketPlayer({ id, name, teamId, age }: { id: string; name: string; teamId?: string | null; age?: number | null }) {
  return <div className="flex min-w-40 items-center gap-2.5">
    <PlayerPhoto id={id} name={name} teamId={teamId} size={34} />
    <div className="min-w-0">
      <Link href={playerPath(id)}>{name}</Link>
      {(age != null || teamId) && <p className="m-0 text-xs font-normal text-muted">
        {age != null && <>Age {age}{teamId && ' · '}</>}{teamId && <Link href={teamPath(teamId)}>{teamId}</Link>}
      </p>}
    </div>
  </div>;
}

function RivalOffers({ offers, history }: {
  offers: FreeAgencyDto['freeAgents'][number]['rivalOffers'];
  history?: FreeAgencyDto['freeAgents'][number]['rivalOfferHistory'];
}) {
  const active = offers?.length ?? 0;
  const past = history?.reduce((sum, entry) => sum + entry.count, 0) ?? 0;
  if (!active && !past) return <span className="text-xs text-muted">{history ? 'No recorded offers' : 'No active offers'}</span>;
  return <details>
    <summary className="cursor-pointer text-sm">{active ? `${active} active ${active === 1 ? 'offer' : 'offers'}` : 'No active offers'}
      {past > 0 && <span className="ml-1 text-xs text-muted">· {past} past</span>}
    </summary>
    {active > 0 && <ul className="mt-2 grid min-w-56 gap-2 p-0">
      {offers.map(offer => <li key={offer.id} className="list-none rounded-lg border border-line bg-white/[.025] p-2.5">
        <Link href={teamPath(offer.teamId)} className="inline-flex items-center gap-1.5 text-sm font-semibold">
          <TeamLogo id={offer.teamId} size={19} />{offer.teamId}
        </Link>
        <p className="m-0 mt-1 text-xs">{offer.salaries.length} {offer.salaries.length === 1 ? 'year' : 'years'} · <Money value={offer.salaries.reduce((sum, amount) => sum + amount, 0)} /> total</p>
        <p className="m-0 mt-1 text-xs text-muted">{offer.kind === 'SIGNED_OFFER_SHEET' ? 'Signed offer sheet' : offer.kind === 'OFFER_SHEET' ? 'Offer sheet' : MECH_LABEL[offer.mechanism] ?? displayLabel(offer.mechanism)}</p>
        <ol className="m-0 mt-1 list-none space-y-0.5 p-0 text-xs tabular-nums text-soft">
          {offer.salaries.map((amount, index) => <li key={index}>Year {index + 1} · {amount.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })}</li>)}
        </ol>
      </li>)}
    </ul>}
    {past > 0 && <ul className="mt-2 grid min-w-56 gap-2 p-0" aria-label="Past rival offers">
      {history?.map(entry => <li key={entry.teamId} className="list-none rounded-lg border border-line bg-white/[.025] p-2.5 text-xs text-soft">
        <Link href={teamPath(entry.teamId)} className="inline-flex items-center gap-1.5 text-sm font-semibold"><TeamLogo id={entry.teamId} size={19} />{entry.teamId}</Link>
        <p className="mt-1">{entry.count} past {entry.count === 1 ? 'offer' : 'offers'} · Latest {shortDate(entry.lastDate)}</p>
        <p>Year one <Money value={entry.lastSalary} /> · {entry.lastStatus === 'REJECTED' ? 'Declined by player' : 'Voided'}</p>
      </li>)}
    </ul>}
  </details>;
}

type MarketRow = FreeAgencyDto['freeAgents'][number];
const marketColumns = [
  { label: 'Player', value: (f: MarketRow) => f.name },
  { label: 'Pos', value: (f: MarketRow) => f.positions.join('/') || null },
  { label: 'Age', value: (f: MarketRow) => f.age, numeric: true },
  { label: 'OVR', value: (f: MarketRow) => f.ovr, numeric: true },
  { label: 'Playstyle fit', value: (f: MarketRow) => f.schemeFit },
  { label: 'Bird rights', value: (f: MarketRow) => f.birdLevel === 'NONE' || f.capHold?.renounced ? null : displayLabel(f.birdLevel) },
  { label: 'Cap hold', value: (f: MarketRow) => f.capHold && !f.capHold.renounced ? f.capHold.amount : null, numeric: true },
  { label: 'Market estimate', value: (f: MarketRow) => f.marketEstimate, numeric: true },
  { label: 'Rival offers', value: (f: MarketRow) => f.signedTeamId ? null : f.rivalOffers.length },
] as const;
type MarketSort = typeof marketColumns[number]['label'];

export function marketRows(rows: MarketRow[], position: string, affordable: boolean, key: MarketSort, dir: 'asc' | 'desc') {
  const value = marketColumns.find(c => c.label === key)!.value;
  return rows.filter(row => (!position || row.positions.some(pos => pos === position)) && (!affordable || row.affordableMechanism !== null))
    .sort((a, b) => {
      const av = value(a), bv = value(b);
      const byValue = typeof av === 'number' && typeof bv === 'number' ? av - bv : String(av).localeCompare(String(bv));
      const byName = a.name.localeCompare(b.name);
      return Number(!!a.signedTeamId) - Number(!!b.signedTeamId)
        || Number(av === null) - Number(bv === null)
        || (dir === 'asc' ? byValue : -byValue) || byName;
    });
}

export function FreeAgencyPanel({ fa, userTeamId }: { fa: FreeAgencyDto; userTeamId: string | null }) {
  const { pending, run, live } = useAction();
  const [draft, setDraft] = useState<FaOfferTarget | null>(null);
  const [sent, setSent] = useState('');
  type View = { position: string; affordable: boolean; sort: { key: MarketSort; dir: 'asc' | 'desc' }; shortlist: string[] };
  const [{ position, affordable, sort, shortlist }, setView, table] = useTableView<View>(`free-agency:${userTeamId}:${fa.financials?.season}`, {
    position: '', affordable: false, sort: { key: 'Market estimate', dir: 'desc' }, shortlist: [],
  });
  const compared = shortlist.flatMap(id => fa.freeAgents.find(p => p.playerId === id) ?? []);
  const toggle = (id: string) => setView(v => ({ ...v,
    shortlist: v.shortlist.includes(id) ? v.shortlist.filter(p => p !== id) : [...compared.map(p => p.playerId), id],
  }));
  const rows = marketRows(fa.freeAgents, position, affordable && fa.open, sort.key, sort.dir);
  const p = fa.projected ? ' (projected)' : '';
  const open = (f: MarketRow) => {
    setSent('');
    const { playerId, name, minimumSalary, marketEstimate, affordableMechanism } = f;
    const ownRights = f.priorTeamId === userTeamId && !f.capHold?.renounced && f.birdLevel !== 'NONE';
    setDraft({ playerId, name, minimumSalary, estimate: marketEstimate, atMarket: affordableMechanism !== null,
      mechanism: affordableMechanism ?? (ownRights ? f.birdLevel : 'MINIMUM') });
  };

  return <>
    {fa.financials && <div className="space-y-2 p-4">
      {fa.team && <div className="flex flex-wrap gap-x-6 gap-y-2 rounded-lg border border-line bg-white/[.025] px-3 py-2.5 text-sm">
        <span className="text-muted">Cap room <strong className="ml-1 text-fg"><Money value={fa.team.capRoom} /></strong></span>
        <span className="text-muted">Salary with holds <strong className="ml-1 text-fg"><Money value={fa.team.salary} /></strong></span>
        <span className="text-muted">Cap holds <strong className="ml-1 text-fg"><Money value={fa.team.holdsTotal} /></strong></span>
        <span className="text-muted"><strong className="text-fg">{fa.team.standardContracts}</strong> standard contracts</span>
      </div>}
      <details className="text-xs text-muted">
        <summary className="cursor-pointer">{label(fa.financials.season)} league figures{p}</summary>
        <p className="mt-2">Salary cap <Money value={fa.financials.cap} /> · Luxury tax <Money value={fa.financials.tax} /> · First apron <Money value={fa.financials.apron1} /> · Non-taxpayer MLE <Money value={fa.financials.ntMle} />{fa.financials.growth != null && <> · {(fa.financials.growth * 100).toFixed(1)}% projected cap growth</>}</p>
      </details>
    </div>}
    {!fa.open && <div className="lottery-copy"><p>{fa.reason}</p></div>}

    {fa.offers.length > 0 && <OffseasonTaskSection id="free-agent-offers" title="Your offers"
      complete={fa.offers.every(offer => offer.status !== 'PENDING')}>
      <TableScroll><table>
      <caption className="sr-only">Your offers</caption>
      <thead><tr><th scope="col">Player</th><th scope="col">Mechanism</th><th scope="col" className="numeric">Year one</th><th scope="col" className="numeric">Years</th><th scope="col">Status</th><th scope="col">Answer</th></tr></thead>
      <tbody>{fa.offers.map((o) => <tr key={o.id}>
        <th scope="row"><MarketPlayer id={o.playerId} name={o.playerName} /></th>
        <td>{MECH_LABEL[o.mechanism] ?? displayLabel(o.mechanism)}</td>
        <td className="numeric"><Money value={o.salaries[0] ?? 0} /></td>
        <td className="numeric">{o.salaries.length}</td>
        <td>{displayLabel(o.status)}</td>
        <td>{o.status === 'PENDING'
          ? <button type="button" disabled={pending} onClick={() => run(() => withdrawOfferAction(o.id), () => 'Offer withdrawn.')}>Withdraw</button>
          : <span className="muted">{o.explanation}</span>}</td>
      </tr>)}</tbody>
    </table></TableScroll></OffseasonTaskSection>}

    {draft && <FaOfferEditor key={draft.playerId} target={draft} mechanisms={fa.mechanisms} onClose={() => setDraft(null)} onSent={(t) => { setDraft(null); setSent(t); }} />}
    {sent && <div className="lottery-copy" aria-live="polite"><p className="positive">{sent}</p></div>}

    {fa.freeAgents.length > 0 && <>
      <div className="panel-heading"><h3>Free-agent market</h3>{fa.offensiveScheme && <p>Playstyle fit · {displayLabel(fa.offensiveScheme)}</p>}</div>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 px-4 py-3 text-sm">
        <label className="flex items-center gap-2">Position
          <select aria-label="Filter free agents by position" value={position} onChange={e => setView(v => ({ ...v, position: e.target.value }))}>
            <option value="">All positions</option>
            {['PG', 'SG', 'SF', 'PF', 'C'].map(pos => <option key={pos}>{pos}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2" title="Shows players you can legally offer their estimated market salary on your current books.">
          <input type="checkbox" checked={affordable && fa.open} disabled={!fa.open} onChange={e => setView(v => ({ ...v, affordable: e.target.checked }))} /> Affordable only
        </label>
      </div>
      <PlayerComparison title="Compare free agents" fields={['Position', 'Age', 'Overall', 'Points per game', 'Rebounds per game', 'Assists per game', 'Playstyle fit', 'Market estimate', 'Minimum salary', 'Bird rights']}
        players={compared.map(f => ({ id: f.playerId, name: f.name, href: playerPath(f.playerId), values: [
          f.positions.join('/') || null, f.age, f.ovr, f.stats?.ppg.toFixed(1), f.stats?.rpg.toFixed(1), f.stats?.apg.toFixed(1),
          <SchemeStars stars={f.schemeFit} scheme={fa.offensiveScheme} />,
          <Money value={f.marketEstimate} />, f.minimumSalary === null ? null : <Money value={f.minimumSalary} />,
          f.birdLevel === 'NONE' || f.capHold?.renounced ? null : displayLabel(f.birdLevel),
        ] }))} onRemove={toggle} />
      <TableScroll ref={table}><table className="market-table">
      <caption className="sr-only">Unrestricted free agents</caption>
      <thead><tr>{marketColumns.map(column => <th key={column.label} scope="col" className={column.label === 'Player' ? 'pinned-player' : 'numeric' in column ? 'numeric' : undefined}
        aria-sort={sort.key === column.label ? sort.dir === 'asc' ? 'ascending' : 'descending' : undefined}>
        <SortButton label={column.label} active={sort.key === column.label} dir={sort.dir} onClick={() => setView(v => ({ ...v, sort: {
          key: column.label, dir: v.sort.key === column.label ? (v.sort.dir === 'asc' ? 'desc' : 'asc') : column.label === 'Player' || column.label === 'Pos' || column.label === 'Bird rights' ? 'asc' : 'desc',
        } }))} />
      </th>)}<th scope="col" className="market-actions">Action</th></tr></thead>
      <tbody>{rows.length === 0 && <tr><td colSpan={marketColumns.length + 1}>No free agents match these filters.</td></tr>}
      {rows.map((f) => <tr key={f.playerId}>
        <th scope="row" className="pinned-player"><MarketPlayer id={f.playerId} name={f.name} teamId={f.priorTeamId} /></th>
        <td>{f.positions.join('/') || '—'}</td>
        <td className="numeric">{f.age ?? '—'}</td>
        <td className="numeric">{f.ovr ?? '—'}</td>
        <td><SchemeStars stars={f.schemeFit} scheme={fa.offensiveScheme} /></td>
        <td>{f.birdLevel === 'NONE' || f.capHold?.renounced ? <span className="text-muted">—</span> : displayLabel(f.birdLevel)}</td>
        <td className="numeric">{f.capHold && !f.capHold.renounced ? <Money value={f.capHold.amount} /> : <span className="text-muted">{f.capHold?.renounced ? 'Renounced' : '—'}</span>}</td>
        <td className="numeric"><Money value={f.marketEstimate} /></td>
        <td>{f.signedTeamId || !fa.open ? <span className="text-muted">—</span> : <RivalOffers offers={f.rivalOffers} history={f.rivalOfferHistory ?? []} />}</td>
        <td className="market-actions"><div className="flex flex-col items-stretch gap-1.5">
          {f.signedTeamId ? <span className="muted">Signed with {f.signedTeamId}</span> : fa.open && <button type="button" disabled={pending} onClick={() => open(f)}>Offer</button>}
          <ComparePlayerButton name={f.name} selected={shortlist.includes(f.playerId)} count={compared.length} onToggle={() => toggle(f.playerId)} />
          {!f.signedTeamId && fa.open && f.priorTeamId === userTeamId && f.capHold && !f.capHold.renounced && <button type="button" disabled={pending}
            onClick={() => run(() => renounceHoldAction(f.playerId), () => `${f.name}: cap hold renounced; Bird rights are gone.`)}>Renounce hold</button>}
        </div></td>
      </tr>)}</tbody>
    </table></TableScroll></>}
    <RestrictedFreeAgentsPanel fa={fa} />
    {live}
  </>;
}

function matchBlockerText(detail: string) {
  const reason = detail.replace(/^Matching team: /, '');
  const birdLimit = /^(FULL_BIRD|EARLY_BIRD|NON_BIRD) allows at most (\d+) in year 1 \(offered (\d+)\)$/.exec(reason);
  if (birdLimit) {
    const [, mechanism, limit, offered] = birdLimit;
    return `${MECH_LABEL[mechanism!]} rights allow up to ${exactDollars(Number(limit))} in year one. The offer starts at ${exactDollars(Number(offered))}.`;
  }
  return reason.replace(/(?<![$\w,])\d{6,}(?![\w,])/g, amount => exactDollars(Number(amount)));
}

/** Decisions on signed offer sheets for the managed team's restricted free agents. */
export function IncomingOfferSheets({ sheets }: { sheets: FreeAgencyDto['incomingOfferSheets'] }) {
  const { pending, run, live } = useAction();
  if (!sheets.length) return null;
  const p = (projected: boolean) => projected ? ' (projected)' : '';
  return <section id="offer-sheets-incoming" aria-label="Offer sheets to match">
    {sheets.map((s) => {
      const blockers = s.match.violations.map(matchBlockerText);
      return <div key={s.sheetId} id={`sheet-${s.sheetId}`} className="lottery-copy offseason-offer">
        <p><strong><Link href={playerPath(s.playerId)}>{s.playerName}</Link></strong> signed an offer sheet with the <Link href={teamPath(s.offeringTeamId)}>{s.offeringTeamName}</Link>.</p>
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-soft">
          <span>Decision due <time dateTime={s.matchDeadline}>{shortDate(s.matchDeadline)}</time></span>
          {s.dueToday && <><span className="badge warning">Today</span><span>Decide before advancing.</span></>}
        </p>
        <p>{s.salaries.length} seasons, fully guaranteed, no bonuses · {s.salaries.map((n, i) => <span key={i}>{i ? ' / ' : ''}<Money value={n} /></span>)}</p>
        {s.match.legal
          ? <p>If you match{p(s.projected)} ({s.match.mechanism?.replaceAll('_', ' ').toLowerCase()} rights): team salary <Money value={s.match.preSalary ?? 0} /> to <Money value={s.match.postSalary ?? 0} />, cap room after <Money value={s.match.capRoomAfter ?? 0} />{s.match.hardCapAfter && s.match.hardCapAfter !== 'NONE' ? <>, hard-capped at the {s.match.hardCapAfter === 'APRON1' ? 'first apron' : s.match.hardCapAfter === 'APRON2' ? 'second apron' : displayLabel(s.match.hardCapAfter)} line (<Money value={s.match.hardCapLine ?? 0} />)</> : ', no hard cap triggered'}.</p>
          : <div className="rounded-lg border border-brick/20 bg-brick/10 px-3 py-2 text-sm">
              <p className="danger font-semibold">Match unavailable</p>
              {blockers.map((blocker, i) => <p key={i} className="mt-1 text-soft">{blocker}</p>)}
            </div>}
        <p>Declining sends him to the {s.offeringTeamName}{s.decline.capHoldReleased !== null ? <> and releases your <Money value={s.decline.capHoldReleased} /> cap hold</> : null}.</p>
        <div className="mt-1 flex flex-wrap gap-2" role="group" aria-label={`Decide ${s.playerName}'s offer sheet`}>
          <button type="button" className="primary-button" disabled={pending || !s.match.legal} title={s.match.legal ? undefined : blockers.join(' ')}
            onClick={() => run(() => decideOfferSheetMatchAction(s.sheetId, true, s.salaries), () => `Matched: ${s.playerName} stays with your team.`)}>Match</button>{' '}
          <button type="button" disabled={pending}
            onClick={() => run(() => decideOfferSheetMatchAction(s.sheetId, false, s.salaries), () => `Declined: ${s.playerName} joins the ${s.offeringTeamName}.`)}>Decline</button>
        </div>
      </div>;
    })}
    {live}
  </section>;
}

const SHEET_OUTCOME: Record<string, string> = { PENDING: 'awaiting the prior team', MATCHED: 'matched by the prior team', NOT_MATCHED: 'not matched: signed with you', WITHDRAWN: 'withdrawn' };

/**
 * Restricted free agents and your offer sheets. A signed sheet binds your team: its year-one
 * salary stays reserved against your cap until the prior team matches or lets it go.
 */
export function RestrictedFreeAgentsPanel({ fa }: { fa: FreeAgencyDto }) {
  const { pending, run, live } = useAction();
  const [draft, setDraft] = useState<{ playerId: string; name: string; years: number; salaryM: string; raisePct: number; mechanism: 'CAP_ROOM' | 'NT_MLE'; scheduleM: string } | null>(null);
  const toDollars = (m: string) => Math.round(Number(m) * 1e6 / 1000) * 1000;
  const submit = () => draft && run(() => makeOfferSheetAction({
    playerId: draft.playerId, years: draft.years, firstYearSalary: toDollars(draft.salaryM), raisePct: draft.raisePct, mechanism: draft.mechanism,
    ...(draft.scheduleM.trim() ? { salaries: draft.scheduleM.split(',').map(x => toDollars(x.trim())) } : {}),
  }), (r) => { setDraft(null); return (r as { applied: boolean }).applied ? 'Offer sheet sent. The player answers on a later day; if he signs, the prior team has until the end of the next day to match.' : 'That offer sheet was already pending.'; });
  if (!fa.held.length && !fa.offerSheets.length && !fa.incomingOfferSheets.length) return null;
  return <>
    <IncomingOfferSheets sheets={fa.incomingOfferSheets} />
    {fa.held.length > 0 && <TableScroll><table>
      <caption>Restricted free agents</caption>
      <thead><tr><th scope="col">Player</th><th scope="col">Playstyle fit</th><th scope="col">Rival offers</th><th scope="col">Offer sheet</th></tr></thead>
      <tbody>{fa.held.map((h) => <tr key={h.playerId}>
        <th scope="row"><MarketPlayer id={h.playerId} name={h.name} teamId={h.priorTeamId} /></th>
        <td><SchemeStars stars={h.schemeFit} scheme={fa.offensiveScheme} /></td>
        <td><RivalOffers offers={h.rivalOffers} /></td>
        <td>{h.offerSheet.allowed
          ? <button type="button" disabled={pending} onClick={() => setDraft({ playerId: h.playerId, name: h.name, years: 2, salaryM: '', raisePct: 0, mechanism: 'CAP_ROOM', scheduleM: '' })}>Offer sheet</button>
          : <span className="muted">{h.offerSheet.reason}</span>}</td>
      </tr>)}</tbody>
    </table></TableScroll>}
    {draft && <form className="lottery-copy offseason-offer" aria-label="New offer sheet" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <p><strong>Offer sheet to {draft.name}</strong> · fully guaranteed, no bonuses. Checked against the CBA now and again when the player signs.</p>
      <label>Funding <select value={draft.mechanism} onChange={(e) => setDraft({ ...draft, mechanism: e.target.value as 'CAP_ROOM' | 'NT_MLE' })}>
        <option value="CAP_ROOM">Cap room</option>
        <option value="NT_MLE">Non-Taxpayer MLE (hard-caps you at the First Apron)</option>
      </select></label>{' '}
      <label>Seasons <select value={draft.years} onChange={(e) => setDraft({ ...draft, years: Number(e.target.value) })}>{[2, 3, 4].map((y) => <option key={y} value={y}>{y}</option>)}</select></label>{' '}
      <label>Year-one salary ($M) <input inputMode="decimal" required value={draft.salaryM} onChange={(e) => setDraft({ ...draft, salaryM: e.target.value })} /></label>{' '}
      <label>Annual raise <select value={draft.raisePct} onChange={(e) => setDraft({ ...draft, raisePct: Number(e.target.value) })}>{[0, 0.05, 0.08].map((r) => <option key={r} value={r}>{r * 100}%</option>)}</select></label>{' '}
      <label>Exact schedule ($M per season, optional) <input name="schedule" placeholder="e.g. 15.044, 15.796, 41.2, 41.2" value={draft.scheduleM} onChange={(e) => setDraft({ ...draft, scheduleM: e.target.value })} /></label>{' '}
      <p className="muted">An exact schedule replaces the seasons, year-one salary and raise above. One- and two-year players: year one at most the NT-MLE; a backloaded (Arenas) sheet needs year one at the NT-MLE, a 5% year two, year three no higher than the 0–6 YOS maximum, year four within 4.5%, and cap room for its average salary (secondary-sourced, user-approved rule).</p>
      <button type="submit" className="primary-button" disabled={pending}>{pending ? 'Sending…' : 'Send offer sheet'}</button>{' '}
      <button type="button" disabled={pending} onClick={() => setDraft(null)}>Cancel</button>
    </form>}
    {fa.offerSheets.length > 0 && <OffseasonTaskSection id="outgoing-offer-sheets" title="Your offer sheets"
      complete={fa.offerSheets.every(sheet => sheet.status !== 'PENDING'
        && (sheet.status !== 'SIGNED' || sheet.sheetStatus === 'MATCHED' || sheet.sheetStatus === 'NOT_MATCHED' || sheet.sheetStatus === 'WITHDRAWN'))}>
      <TableScroll><table>
      <caption className="sr-only">Your offer sheets</caption>
      <thead><tr><th scope="col">Player</th><th scope="col">Prior team</th><th scope="col" className="numeric">Year one</th><th scope="col" className="numeric">Seasons</th><th scope="col">Status</th><th scope="col">Detail</th></tr></thead>
      <tbody>{fa.offerSheets.map((s) => <tr key={s.id}>
        <th scope="row"><Link href={playerPath(s.playerId)}>{s.playerName}</Link></th>
        <td><Link href={teamPath(s.priorTeamId)}>{s.priorTeamId}</Link></td>
        <td className="numeric"><Money value={s.salaries[0] ?? 0} /></td>
        <td className="numeric">{s.salaries.length}</td>
        <td>{s.status === 'SIGNED' && s.sheetStatus ? <>signed · {SHEET_OUTCOME[s.sheetStatus] ?? s.sheetStatus.toLowerCase()}{s.sheetStatus === 'PENDING' && s.matchDeadline ? <> (through <time dateTime={s.matchDeadline}>{s.matchDeadline}</time>)</> : null}</> : s.status.toLowerCase()}</td>
        <td>{s.status === 'PENDING'
          ? <button type="button" disabled={pending} onClick={() => run(() => withdrawOfferSheetAction(s.id), () => 'Offer sheet withdrawn.')}>Withdraw</button>
          : <span className="muted">{s.explanation}</span>}</td>
      </tr>)}</tbody>
    </table></TableScroll></OffseasonTaskSection>}
    {live}
  </>;
}
