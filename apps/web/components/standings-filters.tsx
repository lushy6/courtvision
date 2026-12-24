'use client';

import { useId } from 'react';
import { label } from '../lib/format';

const tabs = [{ id: 'EAST', text: 'East' }, { id: 'WEST', text: 'West' }, { id: 'LEAGUE', text: 'League' }] as const;
export type StandingsView = (typeof tabs)[number]['id'];

export function StandingsFilters({ view, divisionsOpen, divisions, division, onView, onDivision }: {
  view: StandingsView; divisionsOpen: boolean; divisions: string[]; division: string | null;
  onView: (view: StandingsView) => void; onDivision: (division: string | null) => void;
}) {
  const divisionId = useId();
  const showDivisions = view !== 'LEAGUE' && divisionsOpen && divisions.length > 0;
  return <>
    <div className="standings-view"><div role="tablist" aria-label="Standings view" className="inline-flex rounded-[var(--radius-control)] border border-line bg-white/[.03] p-1">
      {tabs.map(t => <button key={t.id} type="button" role="tab" aria-selected={view === t.id} aria-expanded={t.id !== 'LEAGUE' ? view === t.id && showDivisions : undefined} aria-controls={view === t.id && showDivisions ? divisionId : undefined} onClick={() => onView(t.id)}
        className={`min-h-0 rounded-[calc(var(--radius-control)-2px)] border-0 px-4 py-1.5 text-sm font-semibold shadow-none ${view === t.id ? 'bg-fg text-bg' : 'bg-transparent text-muted hover:text-fg'}`}>{t.text}</button>)}
    </div></div>
    {showDivisions && <div id={divisionId} role="group" aria-label={`${label(view)} division filters`} className="flex flex-wrap gap-2 rounded-xl border border-line bg-white/[.02] p-2">
      {[null, ...divisions].map(d => <button key={d ?? 'all'} type="button" aria-pressed={division === d} onClick={() => onDivision(d)}
        className={`min-h-0 rounded-full border px-4 py-1.5 text-xs font-semibold shadow-none ${division === d ? 'border-fg/20 bg-fg text-bg' : 'border-white/10 bg-white/[.03] text-soft hover:bg-white/[.08] hover:text-fg'}`}>{d ? label(d) : 'All teams'}</button>)}
    </div>}
  </>;
}
