'use client';

import type { FreeAgentMarketDto, FreeAgentSigningPreviewDto } from '@nba/server/api';
import Link from 'next/link';
import { useEffect, useMemo, useRef, useState, useTransition } from 'react';
import { playerPath, teamPath } from '../../lib/api';
import { previewMarketSigningAction, signMarketPlayerAction, type MarketTerms } from '../../lib/free-agent-actions';
import { PlayerPhoto } from '../media';
import { Money, Ovr, TableScroll } from '../ui';
import { compareMarketPlayers, MARKET_SORTS, type MarketSort, type SortDirection } from './market-sort';
import { SchemeStars } from '../scheme-stars';
import { label as displayLabel } from '../../lib/format';

type Open = Extract<FreeAgentMarketDto, { open: true }>;
type Row = Open['players'][number];
const POSITIONS = ['PG', 'SG', 'SF', 'PF', 'C'];
const salaryFixed = (m: string) => m === 'MINIMUM' || m === 'TWO_WAY_SLOT';

export function FreeAgentMarket({ market }: { market: FreeAgentMarketDto }) {
  const [position, setPosition] = useState('');
  const [query, setQuery] = useState('');
  const [affordable, setAffordable] = useState(false);
  const [sort, setSort] = useState<MarketSort>('ovr');
  const [direction, setDirection] = useState<SortDirection>('desc');
  const [target, setTarget] = useState<Row | null>(null);
  const [notice, setNotice] = useState('');
  const players = market.open ? market.players : [];
  const rows = useMemo(() => players
    .filter(p => (!position || p.positions.some(pos => pos === position)) && (!affordable || p.route !== null) && (!query || p.name.toLowerCase().includes(query.toLowerCase())))
    .sort(compareMarketPlayers(sort, direction)),
  [players, position, affordable, query, sort, direction]);
  const selectSort = (key: MarketSort) => {
    if (sort === key) setDirection(d => d === 'asc' ? 'desc' : 'asc');
    else { setSort(key); setDirection(['name', 'position', 'age', 'team'].includes(key) ? 'asc' : 'desc'); }
  };
  const sortHeading = (key: MarketSort, label: string, numeric = false) => <th scope="col" className={numeric ? 'numeric' : ''}
    aria-sort={sort === key ? direction === 'asc' ? 'ascending' : 'descending' : 'none'}>
    <button type="button" className="fa-sort-heading" onClick={() => selectSort(key)}>{label}<span aria-hidden="true">{sort === key ? direction === 'asc' ? ' ↑' : ' ↓' : ' ↕'}</span></button>
  </th>;

  if (!market.open) return <section className="panel"><div className="lottery-copy">
    <p role="status">{market.reason}</p>
    <p><Link href="/offseason#free-agency">Go to offseason free agency</Link></p></div></section>;

  const t = market.team;
  return <>
    <section className="panel" aria-label="Your payroll">
      <div className="flex flex-wrap gap-x-6 gap-y-2 p-4 text-sm">
        <span className="text-muted">Payroll <strong className="ml-1 text-fg"><Money value={t.payroll} /></strong></span>
        <span className="text-muted">Cap room <strong className="ml-1 text-fg"><Money value={t.capRoom} /></strong></span>
        <span className="text-muted">Tax threshold <strong className="ml-1 text-fg"><Money value={t.tax} /></strong></span>
        <span className="text-muted"><strong className="text-fg">{t.standardContracts}</strong> standard contracts</span>
        <Link href={`/teams/${t.teamId}/cap-sheet`}>View cap sheet →</Link>
      </div>
    </section>
    {notice && <div className="my-4 flex items-start gap-3 rounded-xl border border-emerald-400/20 bg-emerald-400/[.06] px-4 py-3" role="status">
      <span aria-hidden="true" className="mt-0.5 shrink-0 text-emerald-300">✓</span>
      <div className="min-w-0"><p className="m-0 text-sm font-semibold text-fg">Signing complete</p>
        <p className="m-0 mt-1 text-sm leading-relaxed text-soft">{notice}</p></div>
    </div>}
    {target && <SigningPanel key={target.playerId} row={target} market={market} onClose={() => setTarget(null)}
      onSigned={(text) => { setTarget(null); setNotice(text); }} />}
    <section className="panel" aria-labelledby="fa-market">
      <div className="panel-heading"><h2 id="fa-market">Available players</h2><p>{rows.length} of {players.length} · Playstyle fit: {displayLabel(market.offensiveScheme)}</p></div>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 px-4 py-3 text-sm">
        <label className="flex items-center gap-2">Search <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Player name" /></label>
        <label className="flex items-center gap-2">Position
          <select value={position} onChange={e => setPosition(e.target.value)}><option value="">All positions</option>{POSITIONS.map(p => <option key={p}>{p}</option>)}</select></label>
        <label className="flex items-center gap-2">Sort
          <select value={sort} onChange={e => selectSort(e.target.value as MarketSort)}>{MARKET_SORTS.map(s => <option key={s.key} value={s.key}>{s.label}</option>)}</select></label>
        <label className="flex items-center gap-2">Order<select value={direction} onChange={e => setDirection(e.target.value as SortDirection)}>
          <option value="asc">Ascending ↑</option><option value="desc">Descending ↓</option></select></label>
        <label className="flex items-center gap-2" title="Only players you can legally sign at their asking price right now.">
          <input type="checkbox" checked={affordable} onChange={e => setAffordable(e.target.checked)} /> Signable now</label>
      </div>
      <TableScroll><table>
        <caption className="sr-only">Unsigned free agents</caption>
        <thead><tr>{sortHeading('name', 'Player')}{sortHeading('position', 'Pos')}{sortHeading('age', 'Age', true)}{sortHeading('ovr', 'OVR', true)}
          {sortHeading('potential', 'Potential', true)}{sortHeading('schemeFit', 'Playstyle fit')}{sortHeading('ask', 'Asking', true)}{sortHeading('availability', 'Availability')}<th scope="col">Action</th></tr></thead>
        <tbody>{rows.length === 0 && <tr><td colSpan={9}>{players.length ? 'No free agents match these filters.' : 'The market is empty: every free agent has signed.'}</td></tr>}
        {rows.map(p => <tr key={p.playerId} id={`fa-${p.playerId}`}>
          <th scope="row"><div className="flex min-w-40 items-center gap-2.5"><PlayerPhoto id={p.playerId} name={p.name} teamId={p.priorTeamId} size={34} />
            <div className="min-w-0"><Link href={playerPath(p.playerId)}>{p.name}</Link>
              {p.priorTeamId && <p className="m-0 text-xs font-normal text-muted">Last team <Link href={teamPath(p.priorTeamId)}>{p.priorTeamId}</Link></p>}</div></div></th>
          <td>{p.positions.join('/') || '—'}</td><td className="numeric">{p.age ?? '—'}</td>
          <td className="numeric"><Ovr value={p.ovr} /></td><td className="numeric">{p.potential ?? '—'}</td>
          <td><SchemeStars stars={p.schemeFit} scheme={market.offensiveScheme} /></td>
          <td className="numeric"><Money value={p.ask} /></td>
          <td>{p.route ? <span className="badge positive">Signable</span> : <span className="text-sm text-muted">{p.reason}</span>}</td>
          <td><button type="button" onClick={() => { setNotice(''); setTarget(p); }}>{p.route ? 'Sign' : 'Check offer'}</button></td>
        </tr>)}</tbody>
      </table></TableScroll>
    </section>
  </>;
}

function SigningPanel({ row, market, onClose, onSigned }: { row: Row; market: Open; onClose: () => void; onSigned: (text: string) => void }) {
  const [mechanism, setMechanism] = useState<string>(row.route ?? 'CAP_ROOM');
  const [years, setYears] = useState(1);
  const [salary, setSalary] = useState(String(Math.max(row.ask, row.minimumSalary)));
  const [preview, setPreview] = useState<FreeAgentSigningPreviewDto | null>(null);
  const [previewKey, setPreviewKey] = useState('');
  const [error, setError] = useState('');
  const [pending, start] = useTransition();
  const seq = useRef(0);
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => { headingRef.current?.focus(); }, []);
  const requestKey = `${mechanism}:${years}:${salary}`;
  const currentPreview = previewKey === requestKey ? preview : null;
  const fixed = salaryFixed(mechanism);
  const routeLabel = market.mechanisms.find(m => m.id === mechanism)?.label ?? mechanism;
  const dollars = (amount: number) => amount.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  const terms = (): MarketTerms => ({ mechanism, years: mechanism === 'TWO_WAY_SLOT' ? 1 : years, raisePct: 0,
    firstYearSalary: fixed ? Math.round(row.minimumSalary) : Math.round(Number(salary)) || 0 });

  useEffect(() => {
    const id = ++seq.current;
    setError('');
    const timer = setTimeout(async () => {
      const r = await previewMarketSigningAction(row.playerId, terms());
      if (id !== seq.current) return;
      setPreviewKey(requestKey);
      if (r.ok) { setPreview(r.data); setError(''); } else { setPreview(null); setError(r.error); }
    }, 250);
    return () => { clearTimeout(timer); seq.current++; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mechanism, years, salary, row.playerId]);

  const sign = () => start(async () => {
    const r = await signMarketPlayerAction(row.playerId, terms());
    if ('error' in r) setError(r.error); else onSigned(`${row.name} signed. He is on your roster and your cap sheet is updated.`);
  });
  return <section className="panel" aria-labelledby="fa-sign-title">
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line p-4">
      <div className="flex min-w-0 items-center gap-3"><PlayerPhoto id={row.playerId} name={row.name} teamId={row.priorTeamId} size={48} />
        <div><p className="eyebrow">Contract offer</p><h2 ref={headingRef} tabIndex={-1} id="fa-sign-title" className="text-xl font-semibold">{row.name}</h2>
          <p className="text-sm text-muted">{row.positions.join(' / ')} · {row.age ?? '—'} years old · {row.yos} years of service</p></div></div>
      <button type="button" onClick={onClose} disabled={pending} aria-label={`Close offer for ${row.name}`}>Close</button>
    </div>
    <div className="grid gap-6 p-4 lg:grid-cols-2 lg:p-5">
      <div className="min-w-0 space-y-4">
        <div><h3 className="font-semibold">Build your offer</h3><p className="mt-1 text-sm text-muted">Asking about <Money value={row.ask} /> per full season. You’ll get an immediate answer.</p></div>
        <label className="grid gap-1.5 text-sm">Signing method
          <select value={mechanism} disabled={pending} onChange={e => setMechanism(e.target.value)}>{market.mechanisms.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}</select>
          <span className="text-xs text-muted">{mechanism === 'MINIMUM' ? 'The league sets the minimum rate based on his years of service.' : mechanism === 'TWO_WAY_SLOT' ? 'Uses an available two-way roster spot. Eligibility is checked below.' : 'Your cap, available exceptions and owner budget are checked below.'}</span>
        </label>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="grid content-start gap-1.5 text-sm">Contract length
            <select value={mechanism === 'TWO_WAY_SLOT' ? 1 : years} disabled={pending || mechanism === 'TWO_WAY_SLOT'} onChange={e => setYears(Number(e.target.value))}>
              {[1, 2, 3, 4, 5].map(y => <option key={y} value={y}>{y} {y === 1 ? 'year' : 'years'}</option>)}</select></label>
          {fixed ? <div className="text-sm"><p>{mechanism === 'MINIMUM' ? 'Full-season minimum rate' : 'Salary'}</p>
            <p className="mt-1.5 rounded-lg border border-line bg-white/[.03] px-3 py-3 font-semibold tabular-nums">{mechanism === 'MINIMUM' ? dollars(row.minimumSalary) : 'Set by the league'}</p>
            <p className="mt-1.5 text-xs text-muted">{mechanism === 'MINIMUM' ? 'Actual remaining-season pay is shown in the summary.' : 'The contract preview shows the actual pay.'}</p></div> :
            <label className="grid content-start gap-1.5 text-sm">First-year salary ($)
              <input type="number" step="1000" min="0" value={salary} disabled={pending} onChange={e => setSalary(e.target.value)} />
              <span className="text-xs text-muted">Enter the actual first-year contract amount in dollars.</span></label>}
        </div>
        {years > 1 && mechanism !== 'TWO_WAY_SLOT' && <p className="text-xs text-muted">No annual raises. Minimum contracts follow the league’s minimum schedule.</p>}
      </div>
      <div className="min-w-0 rounded-xl border border-line bg-white/[.025] p-4" aria-live="polite" aria-busy={!currentPreview && !error}>
        <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-semibold">Offer summary</h3><span className="text-xs text-muted">{routeLabel}</span></div>
        {error && <p className="danger mt-3" role="alert">{error}</p>}
        {!currentPreview && !error && <p className="py-5 text-sm text-muted" role="status">Checking contract and payroll…</p>}
        {currentPreview && <>
          <p className="mt-4 text-xs uppercase tracking-wide text-muted">{currentPreview.terms.salaries.length > 1 ? 'Total contract pay' : 'Player receives'}</p>
          <p className="mt-1 text-3xl font-semibold tabular-nums">{dollars(currentPreview.terms.salaries.reduce((sum, amount) => sum + amount, 0))}</p>
          {mechanism === 'MINIMUM' && <p className="mt-1 text-xs text-muted">Prorated for {currentPreview.pricing.remainingDays} of {currentPreview.pricing.totalDays} regular-season days in year one.</p>}
          <dl className="mt-4 space-y-2 border-t border-line pt-3 text-sm">
            {currentPreview.terms.salaries.map((amount, i) => <div className="flex justify-between gap-3" key={i}><dt className="text-muted">Year {i + 1} salary</dt><dd className="font-medium tabular-nums">{dollars(amount)}</dd></div>)}
            <div className="flex justify-between gap-3"><dt className="text-muted">Added to payroll</dt><dd className="tabular-nums">{currentPreview.finance.delta < 0 ? '−' : '+'}{dollars(Math.abs(currentPreview.finance.delta))}</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-muted">Team payroll after signing</dt><dd className="font-medium tabular-nums">{dollars(currentPreview.finance.after)}</dd></div>
          </dl>
          {mechanism === 'MINIMUM' && currentPreview.terms.salaries.length === 1 && currentPreview.terms.salaries[0] !== currentPreview.finance.delta && <p className="mt-3 text-xs text-muted">Veteran minimum reimbursement can make the payroll charge lower than the player’s salary.</p>}
          {currentPreview.blockers.length > 0 ? <div className="mt-4 rounded-lg border border-red-400/25 p-3 text-sm" role="alert"><p className="font-semibold">This offer can’t be completed yet</p><ul className="mt-2 list-disc space-y-1 pl-4">{currentPreview.blockers.map(b => <li key={b.code + b.detail}>{b.detail}</li>)}</ul></div> : <p className="positive mt-4 text-sm">Ready to sign · contract and budget checks passed</p>}
        </>}
        <button type="button" className="primary-button mt-4 w-full" disabled={pending || !currentPreview?.submittable} onClick={sign}>{pending ? 'Signing…' : `Confirm signing · ${row.name}`}</button>
        <p className="mt-2 text-center text-xs text-muted">{pending ? 'Saving the signed contract…' : 'Nothing changes until you confirm.'}</p>
      </div>
    </div>
  </section>;
}
