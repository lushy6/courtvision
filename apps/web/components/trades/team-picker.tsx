'use client';

import type { TeamSummaryDto } from '@nba/server/api';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { money } from '../../lib/format';
import { TeamLogo } from '../media';
import { useOpenCloseSound } from '../../lib/sound';

/**
 * Searchable team list in a popover: type to filter, arrows to move, Enter to pick, Esc to close.
 * `trigger` is whatever the closed state shows (a team header, or the "+ Add team" slot).
 */
export function TeamPicker({ teams, onPick, disabled, label, trigger, align = 'left' }: {
  teams: TeamSummaryDto[]; onPick: (id: string) => void; disabled?: boolean; label: string; trigger: ReactNode; align?: 'left' | 'center';
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  useOpenCloseSound(open);

  const q = query.trim().toLowerCase();
  const shown = teams
    .filter((t) => !q || `${t.city} ${t.name} ${t.id}`.toLowerCase().includes(q))
    .sort((a, b) => `${a.city} ${a.name}`.localeCompare(`${b.city} ${b.name}`));

  useEffect(() => {
    if (!open) return;
    input.current?.focus();
    const away = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [open]);

  const choose = (id: string | undefined) => { if (!id) return; setOpen(false); setQuery(''); onPick(id); };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); setOpen(false); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); setActive((i) => Math.min(i + 1, shown.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((i) => Math.max(i - 1, 0)); }
    else if (e.key === 'Enter') { e.preventDefault(); choose(shown[active]?.id); }
  };

  return <div ref={root} className="relative min-w-0 flex-1">
    <button type="button" disabled={disabled} aria-haspopup="listbox" aria-expanded={open} aria-label={label}
      onClick={() => { setOpen((o) => !o); setActive(0); }}
      className="w-full min-h-0 border-0 bg-transparent p-0 text-left font-normal shadow-none hover:bg-transparent">{trigger}</button>
    {open && <div onKeyDown={onKey}
      className={`absolute top-full z-50 mt-2 w-72 overflow-hidden rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[#1c1c1f] shadow-2xl ${align === 'center' ? 'left-1/2 -translate-x-1/2' : 'left-0'}`}>
      <div className="border-b border-line p-2">
        <input ref={input} type="search" value={query} placeholder="Search teams…" aria-label="Search teams" aria-controls={listId}
          aria-activedescendant={shown[active] ? `${listId}-${shown[active]!.id}` : undefined}
          onChange={(e) => { setQuery(e.target.value); setActive(0); }}
          className="w-full rounded-[var(--radius-control)] border border-line bg-white/[.04] px-2.5 py-1.5 text-sm" />
      </div>
      <ul id={listId} role="listbox" aria-label={label} className="m-0 max-h-80 list-none overflow-y-auto p-1">
        {shown.map((t, i) => <li key={t.id} id={`${listId}-${t.id}`} role="option" aria-selected={i === active}
          onPointerEnter={() => setActive(i)} onClick={() => choose(t.id)}
          className={`flex cursor-pointer items-center gap-2.5 rounded-[var(--radius-control)] px-2 py-1.5 ${i === active ? 'bg-white/[.08]' : ''}`}>
          <TeamLogo id={t.id} size={22} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm text-fg">{t.city} {t.name}</span>
            <span className="block truncate text-[11px] text-muted">{t.conference} · {money(t.payroll)} payroll</span>
          </span>
          <span className="font-mono text-[11px] text-muted">{t.id}</span>
        </li>)}
        {!shown.length && <li className="px-2 py-3 text-sm text-muted">No team matches “{query}”.</li>}
      </ul>
    </div>}
  </div>;
}
