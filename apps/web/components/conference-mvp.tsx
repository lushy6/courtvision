import Link from 'next/link';
import type { PlayoffSeriesDto } from '@nba/server/api';
import { playerPath } from '../lib/api';
import { PlayerPhoto } from './media';

export function ConferenceMvp({ series }: { series: Pick<PlayoffSeriesDto,'round'|'winnerTeamId'|'mvp'|'mvpUnavailable'> }) {
  if (series.round !== 'CONF_FINALS' || !series.winnerTeamId) return null;
  const mvp=series.mvp;
  if (!mvp) return <p className="border-t border-line px-2.5 py-2 text-xs text-muted">{series.mvpUnavailable ?? 'Conference Finals MVP unavailable.'}</p>;
  return <Link href={playerPath(mvp.playerId)} title={mvp.label}
    className="flex items-center gap-2 rounded-b-[var(--radius-panel)] border-t border-line bg-white/[.025] px-2.5 py-2 hover:bg-white/[.06]">
    <PlayerPhoto id={mvp.playerId} name={mvp.name} teamId={series.winnerTeamId} size={28} />
    <span className="min-w-0">
      <span className="block text-[10px] font-semibold uppercase tracking-wide text-ochre">{mvp.type === 'ECF_MVP' ? 'East Finals MVP' : 'West Finals MVP'}</span>
      <span className="mt-0.5 block text-xs font-semibold leading-snug text-fg">{mvp.name}</span>
    </span>
  </Link>;
}
