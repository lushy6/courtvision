import type { PlayoffSeriesDto, PlayoffTeamDto } from '@nba/server/api';
import Link from 'next/link';
import { teamPath } from '../lib/api';
import { TeamLogo } from './media';
import { ConferenceMvp } from './conference-mvp';

export function SeriesCard({ s, userTeamId, label }: { s: PlayoffSeriesDto; userTeamId: string | null; label?: string }) {
  const user = [s.high?.teamId, s.low?.teamId].includes(userTeamId ?? undefined);
  const lastFinal = [...s.games].reverse().find((g) => g.status === 'FINAL');
  return <article className={['series-card', user ? 'is-user' : '', s.started ? '' : 'is-pending', s.winnerTeamId ? 'is-done' : ''].join(' ').trim()}>
    {label && <p className="series-label">{label}</p>}
    <TeamLine t={s.high} won={s.winnerTeamId ? s.winnerTeamId === s.high?.teamId : null} showWins={s.started && s.bestOf > 1} />
    <TeamLine t={s.low} won={s.winnerTeamId ? s.winnerTeamId === s.low?.teamId : null} showWins={s.started && s.bestOf > 1}
      pending={s.round === 'R1' ? `Play-In #${s.slot === 1 ? 8 : 7}` : undefined} />
    <p className="series-summary">{lastFinal ? <Link href={`/games/${encodeURIComponent(lastFinal.id)}`}>{s.summary}</Link> : s.summary}</p>
    <ConferenceMvp series={s} />
  </article>;
}

export function TeamLine({ t, won, showWins, pending }: { t: PlayoffTeamDto | null; won: boolean | null; showWins: boolean; pending?: string | undefined }) {
  if (!t) return <div className="series-team tbd"><span className="series-seed" /><span className="whitespace-nowrap">{pending ?? 'TBD'}</span></div>;
  return <div className={`series-team${won === true ? ' won' : won === false ? ' lost' : ''}`}>
    <span className="series-seed">{t.seed ?? ''}</span>
    <Link href={teamPath(t.teamId)} title={`${t.teamId} ${t.name}`}><TeamLogo id={t.teamId} size={26} /><span className="series-name">{t.name}</span></Link>
    {showWins && <strong className="series-wins">{t.wins}</strong>}
  </div>;
}
