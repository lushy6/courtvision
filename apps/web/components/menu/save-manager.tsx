'use client';

import type { RestorePoint, SaveSummary } from '@nba/server';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { deleteFranchiseAction, duplicateFranchiseAction, listRestorePointsAction, loadFranchiseAction, renameFranchiseAction, restoreAction } from '../../lib/franchise-actions';
import { gameDate, lastPlayed, playtime, recordLabel } from '../../lib/game-format';
import { TeamLogo } from '../media';
import { button, control, primary } from './gameplay-controls';
import { HoldDelete } from './hold-delete';

export function SaveManager({ saves }: { saves: SaveSummary[] }) {
  // 2K-style save slots: one card per franchise in a grid, plus an empty slot that starts a new one.
  return <div className="mx-auto grid max-w-7xl grid-cols-1 items-start gap-4 px-6 pb-10 sm:px-10 xl:grid-cols-2">
    {saves.length === 0 ? <div className="glass rounded-[var(--radius-panel)] p-8"><h2 className="font-display text-2xl uppercase text-fg">Your story starts here</h2><p className="my-4 text-sm text-muted">No franchises saved yet. Choose a team and build your legacy.</p><Link href="/menu/new" className={primary}>New franchise</Link></div>
      : <>
        {saves.map((save) => <SaveCard key={save.name} save={save} />)}
        <Link href="/menu/new" className="press group grid min-h-[12rem] place-items-center rounded-[var(--radius-panel)] border border-dashed border-white/15 text-muted transition-colors hover:border-white/30 hover:bg-white/[.03] hover:text-fg">
          <span className="flex flex-col items-center gap-2">
            <span aria-hidden="true" className="grid h-11 w-11 place-items-center rounded-full border border-white/15 text-2xl leading-none group-hover:border-white/30">+</span>
            <span className="font-display text-xl font-bold uppercase tracking-[0.04em]">New franchise</span>
            <span className="text-xs">Start another save with any team</span>
          </span>
        </Link>
      </>}
  </div>;
}

function SaveCard({ save }: { save: SaveSummary }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(save.displayName);
  const [points, setPoints] = useState<RestorePoint[] | null>(null);
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [confirmRestore, setConfirmRestore] = useState<string | null>(null);
  const run = async (action: () => Promise<{ ok: boolean; error?: string }>, href?: string) => {
    if (busy) return;
    setBusy(true); setError(null);
    try {
      const result = await action();
      if (!result.ok) setError(result.error ?? 'The action could not be completed.');
      else { setEditing(false); setConfirmRestore(null); if (href) router.push(href); router.refresh(); }
    } catch { setError('The game service is not reachable. Try again.'); }
    finally { setBusy(false); }
  };
  const showPoints = async () => {
    if (restoreOpen) { setRestoreOpen(false); return; }
    setBusy(true); setError(null);
    const result = await listRestorePointsAction(save.name);
    setBusy(false);
    if (result.ok) { setPoints(result.data); setRestoreOpen(true); }
    else setError(result.error);
  };
  return <article aria-label={save.displayName} className="glass rounded-[var(--radius-panel)] p-6">
    <div className="flex flex-wrap items-center gap-4">
      {save.userTeamId && <TeamLogo id={save.userTeamId} size={56} />}
      <div className="min-w-0 flex-1"><h2 className="font-display text-2xl font-semibold uppercase text-fg">{save.displayName} {save.loaded && <span className="ml-2 align-middle font-sans text-[10px] uppercase tracking-wider text-sage">Loaded</span>}</h2><p className="text-sm text-muted">{save.team ? `${save.team.city} ${save.team.name}` : 'League office'}</p></div>
      <button type="button" className={primary} disabled={busy || !!save.error} onClick={() => void run(() => loadFranchiseAction(save.name), '/')}>{busy ? 'Working…' : 'Load franchise'}</button>
    </div>
    {save.error ? <p role="alert" className="mt-4 text-sm text-brick">This save cannot be read: {save.error}</p> : <dl className="my-5 grid grid-cols-2 gap-4 text-sm sm:grid-cols-4">{[['Record', recordLabel(save.record)], ['Date', gameDate(save.currentDate)], ['Played', playtime(save.playtimeMs)], ['Last played', lastPlayed(save.lastPlayedAt)]].map(([label, value]) => <div key={label}><dt className="text-xs uppercase tracking-wider text-muted">{label}</dt><dd className="m-0 mt-1 whitespace-nowrap text-fg">{value}</dd></div>)}</dl>}
    {editing && <form className="my-4 flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); void run(() => renameFranchiseAction(save.name, name)); }}><label className="flex-1"><span className="sr-only">Franchise name</span><input className={control} autoFocus value={name} maxLength={60} required disabled={busy} onChange={(e) => setName(e.target.value)} /></label><button className={button} disabled={busy || !name.trim()}>Save name</button><button type="button" className={button} onClick={() => setEditing(false)}>Cancel</button></form>}
    <div className="mt-4 flex flex-wrap gap-2 border-t border-line pt-4">
      <button type="button" className={button} disabled={busy || !!save.error} onClick={() => { setName(save.displayName); setEditing(true); }}>Rename</button>
      <button type="button" className={button} disabled={busy || !!save.error} onClick={() => void run(() => duplicateFranchiseAction(save.name))}>Duplicate</button>
      <button type="button" className={button} disabled={busy} aria-expanded={restoreOpen} onClick={() => void showPoints()}>Restore points ({save.restorePoints})</button>
      <HoldDelete disabled={busy} onDelete={() => void run(() => deleteFranchiseAction(save.name))} />
    </div>
    {restoreOpen && <section aria-label="Restore points" className="mt-4 rounded-lg border border-line p-4">
      <p className="mb-3 text-xs text-muted">Restoring replaces this franchise’s current progress. Duplicate the franchise first to keep it.</p>
      {points?.length === 0 && <p className="text-sm text-soft">No restore points yet. Use Save game in the pause menu to create one.</p>}
      {points?.map((point) => <div key={point.id} className="flex flex-wrap items-center justify-between gap-3 border-t border-line py-3 text-sm text-soft"><span>{gameDate(point.currentDate)} · {point.record ?? 'No games'}<span className="mt-1 block text-xs text-muted">{new Date(point.createdAt).toLocaleString()}</span></span>
        {confirmRestore === point.id ? <div className="flex gap-2"><button type="button" disabled={busy} className={primary} onClick={() => void run(() => restoreAction(save.name, point.id))}>Confirm restore</button><button type="button" className={button} onClick={() => setConfirmRestore(null)}>Cancel</button></div> : <button type="button" className={button} disabled={busy} onClick={() => setConfirmRestore(point.id)}>Restore</button>}
      </div>)}
    </section>}
    {error && <p role="alert" className="mt-3 text-sm text-brick">{error}</p>}
  </article>;
}
