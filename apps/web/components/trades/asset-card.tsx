'use client';
import type { RosterPlayerDto } from '@nba/server/api';
import { money } from '../../lib/format';
import { PlayerPhoto } from '../media';

export type AssetMeta = { id: string; name: string; teamId: string | null; pos: string; ovr: number | null; salary: number; yearsLeft?: number; stats?: RosterPlayerDto['stats'] };

/** Photo · name · team/position/salary · OVR. Shared by Trade Finder cards and Trading Block rows. */
export function AssetIdentity({ meta, label, pick = true, showTeam = false }: { meta?: AssetMeta | undefined; label: string; pick?: boolean; showTeam?: boolean }) {
  if (!meta) return <span className="flex min-w-0 flex-1 items-center gap-2.5">
    <span aria-hidden="true" className="grid h-9 w-9 flex-none place-items-center rounded-full bg-white/[.06] text-[9px] font-semibold tracking-wider text-muted">{pick ? 'PICK' : '—'}</span>
    <span className="min-w-0 break-words text-sm leading-snug text-soft">{label}</span>
  </span>;
  return <span className="flex min-w-0 flex-1 items-center gap-2.5">
    <PlayerPhoto id={meta.id} name={meta.name} teamId={meta.teamId} size={36} />
    <span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium text-fg">{meta.name}</span>
      <span className="block truncate text-xs text-muted">{showTeam && meta.teamId ? `${meta.teamId} · ` : ''}{meta.pos} · {money(meta.salary)}</span></span>
    {meta.ovr !== null && <span className="flex-none text-right font-mono text-lg leading-none tabular-nums text-fg">{meta.ovr}<span className="block text-[9px] tracking-wider text-muted">OVR</span></span>}
  </span>;
}
