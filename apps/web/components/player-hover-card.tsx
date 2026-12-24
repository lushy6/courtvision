'use client';

import { Fragment, useEffect, useRef, useState } from 'react';
import { money } from '../lib/format';
import { playerPreviewAction, type PalettePlayer } from '../lib/palette-actions';
import { loadPlayerIndex } from './command-palette';
import { PlayerPhoto, TeamLogo } from './media';

type PlayerPreview = NonNullable<Awaited<ReturnType<typeof playerPreviewAction>>>;
type Shown = { player: PlayerPreview; roster?: PalettePlayer; x: number; y: number; above: boolean };

/**
 * App-wide hover card for any link to /players/:id (delegated, so no page needs to opt in).
 * Opens after a short hover delay, never on touch, and stays out of the way of the pointer.
 */
export function PlayerHoverCard() {
  const [shown, setShown] = useState<Shown | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const index = useRef<Map<string, PalettePlayer> | null>(null);

  useEffect(() => {
    let hover = 0;
    const clear = () => { hover++; window.clearTimeout(timer.current); setShown(null); };
    const over = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse' || document.documentElement.dataset.hoverCards === 'off') return;
      const link = (e.target as Element | null)?.closest?.('a[href^="/players/"]') as HTMLAnchorElement | null;
      if (!link) return;
      const id = decodeURIComponent(link.getAttribute('href')!.split('/')[2] ?? '');
      // Never preview the player whose page is already open, or links inside menus/dialogs.
      if (!id || window.location.pathname.startsWith(`/players/${encodeURIComponent(id)}`) || link.closest('[role="dialog"],[role="menu"],[role="listbox"],nav')) return;
      window.clearTimeout(timer.current);
      const request = ++hover;
      timer.current = window.setTimeout(async () => {
        const [preview, rosterIndex] = await Promise.all([
          playerPreviewAction(id).catch(() => null),
          index.current ?? loadPlayerIndex().then((players) => new Map(players.map((p) => [p.id, p]))),
        ]);
        index.current = rosterIndex;
        if (request !== hover || !link.isConnected || !link.matches(':hover')) return;
        const roster = rosterIndex.get(id);
        const player = preview ?? (roster ? { ...roster, bio: [] } : null);
        if (!player) return;
        const r = link.getBoundingClientRect();
        const above = r.bottom + 260 > window.innerHeight && r.top > window.innerHeight - r.bottom;
        setShown({ player, ...(roster ? { roster } : {}), x: Math.max(8, Math.min(r.left, window.innerWidth - 296)), y: above ? r.top - 8 : r.bottom + 8, above });
      }, 380);
    };
    const out = (e: PointerEvent) => {
      const from = (e.target as Element | null)?.closest?.('a[href^="/players/"]');
      const to = (e.relatedTarget as Element | null)?.closest?.('a[href^="/players/"]');
      if (from && from !== to) clear();
    };
    document.addEventListener('pointerover', over);
    document.addEventListener('pointerout', out);
    document.addEventListener('pointerdown', clear, true);
    window.addEventListener('blur', clear);
    window.addEventListener('scroll', clear, true);
    return () => { document.removeEventListener('pointerover', over); document.removeEventListener('pointerout', out); window.removeEventListener('scroll', clear, true); document.removeEventListener('pointerdown', clear, true); window.removeEventListener('blur', clear); hover++; window.clearTimeout(timer.current); };
  }, []);

  if (!shown) return null;
  const p = shown.player;
  const injured = p.injury && p.injury !== 'HEALTHY';
  return <div role="tooltip" className="enter-pop pointer-events-none fixed z-[65] w-72 rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[#1c1c1f] p-3 shadow-[0_0.75rem_2rem_rgb(0_0_0/.55)]"
    style={{ left: shown.x, top: shown.y, transform: shown.above ? 'translateY(-100%)' : undefined, transformOrigin: shown.above ? 'bottom left' : 'top left' }}>
    <div className="flex items-center gap-3">
      <PlayerPhoto id={p.id} name={p.name} teamId={p.teamId} size={44} />
      <div className="min-w-0 flex-1"><p className="truncate text-sm font-semibold text-fg">{p.name}</p>
        <p className="flex items-center gap-1.5 text-xs text-muted">{p.teamId && <TeamLogo id={p.teamId} size={14} />}{p.teamId ?? 'Free agent'} · {p.pos}</p></div>
      {p.ovr !== null && <p className="text-right font-mono text-2xl leading-none tabular-nums text-fg">{p.ovr}<span className="block text-[9px] tracking-wider text-muted">OVR</span></p>}
    </div>
    <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-1.5 border-t border-white/[.06] pt-2.5 text-xs [&_dd]:m-0 [&_dd]:font-sans [&_dd]:text-xs [&_dd]:font-medium [&_dd]:leading-5 [&_dt]:leading-5">
      {shown.roster && <>
        <dt className="text-muted">Salary</dt><dd className="text-right font-mono tabular-nums text-soft">{money(shown.roster.capHit)}</dd>
        <dt className="text-muted">Years left</dt><dd className="text-right font-mono tabular-nums text-soft">{shown.roster.yearsLeft}</dd>
      </>}
      <dt className="text-muted">Status</dt><dd className={`text-right ${injured ? 'text-brick' : 'text-sage'}`}>{injured ? `${p.injury.replaceAll('_', ' ').toLowerCase()}${p.injuryReturn ? ` · back ${p.injuryReturn}` : ''}` : 'Healthy'}</dd>
    </dl>
    {p.bio.length > 0 && <section className="mt-2 border-t border-white/[.06] pt-2">
      <h2 className="text-xs font-semibold text-fg">Bio</h2>
      <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs leading-5">
        {p.bio.map(([label, value]) => <Fragment key={label}>
          <dt className="text-muted">{label}</dt><dd className="m-0 text-right text-soft">{value}</dd>
        </Fragment>)}
      </dl>
    </section>}
  </div>;
}
