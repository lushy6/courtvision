'use client';
import Link from 'next/link';
import { useState } from 'react';
import type { FinderAsset, TradeFinderDto } from '@nba/server/api';
import { findTradeOffers } from '../../app/trades/market-action';
import { loadTradeTeamAction } from '../../lib/trade-actions';
import { money } from '../../lib/format';
import { playerPath } from '../../lib/api';
import { useTableView } from '../../lib/use-table-view';
import { TeamLogo } from '../media';
import { ComparePlayerButton, PlayerComparison } from '../player-comparison';
import { AssetIdentity, type AssetMeta } from './asset-card';

type Choice = FinderAsset & { label: string; meta?: AssetMeta | undefined };
const LIMIT = 8;
export function TradeFinder({ owned, targets, teams, initialAsset, scope = '' }: { initialAsset?: string | undefined; owned: Choice[]; targets: Choice[]; teams: { id: string; name: string }[]; scope?: string }) {
  const [{ shortlist }, setView, table] = useTableView<{ shortlist: AssetMeta[] }>(`trade-finder:${scope}`, { shortlist: [] });
  const toggleCompare = (p: AssetMeta) => setView(v => ({ shortlist: v.shortlist.some(x => x.id === p.id)
    ? v.shortlist.filter(x => x.id !== p.id) : [...v.shortlist, p] }));
  const [mode, setMode] = useState<'SHOP' | 'TARGET'>('SHOP');
  const [selected, setSelected] = useState<string[]>(initialAsset ? [initialAsset] : []);
  const [results, setResults] = useState<TradeFinderDto | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [targetList, setTargetList] = useState(targets);
  const [targetTeam, setTargetTeam] = useState('');
  const choices = mode === 'SHOP' ? owned : targetList;
  const id = (a: FinderAsset) => `${a.kind}:${a.assetId}`;
  async function search() {
    setPending(true); setError(''); setResults(null);
    try {
      const result = await findTradeOffers({ mode, assets: choices.filter(a => selected.includes(id(a))).map(({ kind, assetId }) => ({ kind, assetId })) });
      if ('data' in result) setResults(result.data); else setError(result.error);
    } catch { setError('Trade search is unavailable. Try again.'); }
    finally { setPending(false); }
  }
  async function loadTargets(teamId: string) {
    setTargetTeam(teamId); setPending(true); setError(''); setResults(null); setSelected([]);
    try {
      const side = await loadTradeTeamAction(teamId);
      if (!side) { setTargetList([]); setError('Could not load this franchise.'); return; }
      setTargetList([
        ...side.roster.players.map(p => ({ kind: 'PLAYER' as const, assetId: p.id, label: `${teamId}: ${p.name}`, meta: { id: p.id, name: p.name, teamId, pos: p.positions.join('/'), ovr: p.overall, salary: p.capHit, yearsLeft: p.yearsLeft, stats: p.stats } })),
        ...side.picks.owned.map(p => ({ kind: 'PICK' as const, assetId: p.id, label: `${teamId}: ${p.draftYear} round ${p.round} - ${p.originalOwnerId}` })),
      ]);
    } catch { setError('Could not load this franchise.'); setTargetList([]); }
    finally { setPending(false); }
  }
  const max = mode === 'SHOP' ? LIMIT : 1;
  const toggle = (a: Choice) => { setResults(null); setSelected(old => mode === 'TARGET' ? [id(a)] : old.includes(id(a)) ? old.filter(x => x !== id(a)) : [...old, id(a)]); };
  const card = (a: Choice) => {
    const on = selected.includes(id(a));
    const meta = mode === 'TARGET' ? a.meta : undefined;
    return <div key={id(a)} className="flex min-w-0 flex-col items-stretch gap-1">
      <label className={`press relative flex min-w-0 cursor-pointer items-center gap-3 rounded-[var(--radius-control)] border px-3 py-2.5 transition-colors duration-150 has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-40 ${on ? 'border-fg bg-white/[.09]' : 'border-white/[.08] bg-white/[.025] hover:bg-white/[.06]'}`}>
      <input className="sr-only" type={mode === 'SHOP' ? 'checkbox' : 'radio'} name="finder-target" checked={on} disabled={!on && mode === 'SHOP' && selected.length >= LIMIT} onChange={() => toggle(a)} aria-label={a.label} />
      <AssetIdentity meta={a.meta} label={a.label} pick={a.kind === 'PICK'} showTeam={mode === 'TARGET'} />
      {on && <span aria-hidden="true" className="absolute -right-1.5 -top-1.5 grid h-5 w-5 place-items-center rounded-full bg-fg text-[11px] font-bold text-bg">✓</span>}
      </label>
      {meta && <ComparePlayerButton name={meta.name} selected={shortlist.some(p => p.id === meta.id)} count={shortlist.length} onToggle={() => toggleCompare(meta)} />}
    </div>;
  };
  const players = choices.filter(a => a.kind === 'PLAYER'), picks = choices.filter(a => a.kind === 'PICK');
  const seg = (on: boolean) => `min-h-0 rounded-full border-0 px-4 py-1.5 text-sm font-medium shadow-none ${on ? 'bg-fg text-bg' : 'bg-transparent text-muted hover:text-fg'}`;
  return <details className="glass mb-5 rounded-[var(--radius-panel)] p-4" open={shortlist.length > 0 || undefined}>
    <summary className="cursor-pointer font-display text-xl uppercase tracking-wide">Trade Finder <span className="ml-2 align-middle font-sans text-xs normal-case tracking-normal text-muted">Let the league tell you what your assets are worth</span></summary>
    <div className="mt-4 flex flex-wrap items-center gap-3">
      <div role="radiogroup" aria-label="Search mode" className="inline-flex rounded-full border border-line bg-white/[.03] p-1">
        <button type="button" role="radio" aria-checked={mode === 'SHOP'} disabled={pending} className={seg(mode === 'SHOP')} onClick={() => { setMode('SHOP'); setSelected([]); setResults(null); }}>Shop our package</button>
        <button type="button" role="radio" aria-checked={mode === 'TARGET'} disabled={pending} className={seg(mode === 'TARGET')} onClick={() => { setMode('TARGET'); setSelected([]); setResults(null); }}>Target a rival asset</button>
      </div>
      {mode === 'TARGET' && <label className="flex items-center gap-2 text-sm text-muted">Team <select disabled={pending} value={targetTeam} onChange={e => void loadTargets(e.target.value)} className="w-auto min-w-[12rem]"><option value="" disabled>Choose a franchise</option>{teams.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label>}
    </div>
    <div className="my-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/[.08] bg-white/[.03] px-4 py-3">
      <p className="text-sm text-soft"><span className="font-mono tabular-nums text-fg">{selected.length}/{max}</span> selected{mode === 'SHOP' ? ' · Select up to eight players or picks, then find offers.' : ' · Choose one rival player or pick.'}</p>
      <span className="flex gap-2">{selected.length > 0 && <button type="button" disabled={pending} className="min-h-0 rounded-full btn-glass px-3 py-1.5 text-sm" onClick={() => { setSelected([]); setResults(null); }}>Clear</button>}
        <button type="button" disabled={pending || !selected.length} onClick={() => void search()} className="press min-h-0 rounded-full bg-fg px-4 py-1.5 text-sm font-medium text-bg disabled:opacity-40">{pending ? 'Searching…' : 'Find offers'}</button></span>
    </div>
    <PlayerComparison title="Compare trade targets" fields={['Team', 'Position', 'Overall', 'Cap hit', 'Years left', 'Points per game', 'Rebounds per game', 'Assists per game']}
      players={shortlist.map(p => ({ id: p.id, name: p.name, href: playerPath(p.id), values: [p.teamId, p.pos, p.ovr, money(p.salary), p.yearsLeft,
        p.stats?.ppg.toFixed(1), p.stats?.rpg.toFixed(1), p.stats?.apg.toFixed(1)] }))}
      onRemove={id => setView(v => ({ shortlist: v.shortlist.filter(p => p.id !== id) }))} />
    <div ref={table}><fieldset key={`${mode}:${targetTeam}`} disabled={pending} className="mt-4 max-h-[22rem] min-w-0 overflow-y-auto overscroll-contain rounded-[var(--radius-control)] border border-white/[.05] bg-black/10 p-0"><legend className="sr-only">Finder assets</legend>
      {players.length > 0 && <div className="grid gap-2 p-1.5" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 15rem), 1fr))' }}>{players.map(card)}</div>}
      {picks.length > 0 && <><p className="mt-3 mb-1 px-1.5 text-xs font-semibold uppercase tracking-[0.14em] text-muted">Draft picks</p>
        <div className="grid gap-2 p-1.5" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 13rem), 1fr))' }}>{picks.map(card)}</div></>}
      {!choices.length && <p className="px-1.5 text-sm text-muted">{mode === 'TARGET' ? 'Choose a franchise to see its players and picks.' : 'No owned assets available.'}</p>}
    </fieldset></div>
    {error && <p role="alert" className="mt-3 text-sm text-brick">{error}</p>}
    {results && <FinderResults results={results} teams={teams} choices={[...owned, ...targetList]} />}
  </details>;
}

export function FinderResults({ results, teams, choices }: { results: TradeFinderDto; teams: { id: string; name: string }[]; choices: Choice[] }) {
  const known = new Map(choices.map(choice => [`${choice.kind}:${choice.assetId}`, choice]));
  return <section aria-label="Trade Finder results" className="mt-5 space-y-3 border-t border-line pt-4 text-sm">
      <p role="status" className="font-semibold text-fg">{results.offers.length ? `${results.offers.length} ${results.offers.length === 1 ? 'offer' : 'offers'} found` : 'No accepted offers in this search'}</p>
      <p className="text-soft">Checked {results.inspected} proposals{results.teamsChecked === undefined ? '' : ` across ${results.teamsChecked} teams`}.{results.truncated ? ' Search limit reached; other deals may still be possible.' : ''}</p>
      {!results.offers.length && !!results.rejections?.length && <div className="rounded-xl border border-line bg-white/[.025] p-3">
        <h3 className="font-semibold">What prevented a deal</h3>
        <ul className="mt-2 space-y-2 text-soft">{results.rejections.slice(0, 3).map(reason => <li key={reason.code}>
          {reason.code === 'COUNTERPARTY_REJECTED' ? 'Other teams declined the package at their current valuations.' : reason.code === 'COUNTERPARTY_ACCEPTANCE_UNAVAILABLE' ? 'A player or pick is missing the saved information needed for a trade valuation.' : reason.detail}
          <span className="ml-2 text-xs text-muted">({reason.count} {reason.count === 1 ? 'proposal' : 'proposals'})</span>
        </li>)}</ul>
        <p className="mt-3 text-xs text-muted">Try a different salary match, add another asset, or target a specific rival player. Trade rules and CPU acceptance still apply.</p>
      </div>}
      {results.rosterBlocked ? <p className="text-soft">Every checked deal leaves your team over the standard roster limit. Free a standard roster spot or include more standard players than you take back.</p>
        : results.rosterCapacityBlocked && <p className="text-soft">Every checked deal puts at least one team over its standard roster limit. Free a standard roster spot on your team or try a partner with room.</p>}
      {results.offers.length > 0 && <ul className="grid gap-3 xl:grid-cols-2">{results.offers.map(offer => {
        const partner = teams.find(t => t.id === offer.partnerId)?.name ?? offer.partnerId;
        const groups = [
          { label: 'You receive', assets: offer.proposal.assets.filter(leg => leg.from === offer.partnerId) },
          { label: 'You send', assets: offer.proposal.assets.filter(leg => leg.to === offer.partnerId) },
        ];
        return <li key={offer.partnerId} className="min-w-0 rounded-xl border border-line bg-white/[.03]">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-2.5">
            <h3 className="flex min-w-0 items-center gap-2 text-sm font-semibold"><TeamLogo id={offer.partnerId} size={22} />{partner}</h3>
            <Link className="rounded-md border border-white/15 px-2.5 py-1 text-xs font-semibold hover:bg-white/[.08] focus-visible:outline-2" aria-label={`Review trade with ${partner}`} href={`/trades?teams=${offer.proposal.teams.join(',')}&proposal=${encodeURIComponent(JSON.stringify(offer.proposal))}#trade-board`}>Review trade</Link>
          </div>
          <div className="grid gap-3 p-3 sm:grid-cols-2">
            {groups.map(group => <div key={group.label} className="min-w-0">
              <h4 className="mb-2 text-xs font-semibold text-muted">{group.label}</h4>
              <ul className="space-y-2">{group.assets.map(leg => {
                if (leg.kind === 'CASH') return <li key={`cash:${leg.from}`} className="text-sm text-soft">{money(leg.amount)} cash</li>;
                const id = leg.kind === 'PICK' ? leg.pickId : leg.playerId;
                const assetKey = `${leg.kind}:${id}`;
                const matched = known.get(assetKey);
                const detail = results.assetDetails?.[assetKey];
                const label = detail?.label ?? matched?.label ?? id;
                const meta = matched?.meta ?? (detail?.player ? { id, name: label, teamId: leg.from, pos: detail.player.position, salary: detail.player.salary, ovr: null } : undefined);
                return <li key={assetKey}><AssetIdentity label={label} meta={meta} pick={leg.kind === 'PICK'} /></li>;
              })}</ul>
            </div>)}
          </div>
        </li>;
      })}</ul>}
      <details className="text-xs text-muted">
        <summary className="cursor-pointer">Search details</summary>
        <p className="mt-2">Checked {results.inspected} proposals{results.teamsChecked === undefined ? '' : ` across ${results.teamsChecked} ${results.teamsChecked === 1 ? 'team' : 'teams'}`}{results.truncated ? ' (search limit reached)' : ''}.</p>
        <p className="mt-1">{results.note}</p>
      </details>
    </section>;
}
