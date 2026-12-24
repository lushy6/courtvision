import { TeamBox } from '../../../components/team-box';
import { CoachPortrait } from '../../../components/coach-portrait';
import { label } from '../../../lib/format';
import type { CourtReplayDto, GameDto, GamePlanDto, LeagueDto, PlayByPlayDto, TeamRosterDto } from '@nba/server/api';
import Link from 'next/link';
import { CourtReplay } from '../../../components/court-replay';
import { courtFloor } from '../../../lib/court-floors';
import { verifiedCourtReplay } from '../../../lib/court-replay';
import { GameTabs } from '../../../components/game-tabs';
import { LiveGame } from '../../../components/live-game';
import { TeamLogo } from '../../../components/media';
import type { PlayByPlayState } from '../../../components/play-by-play';
import { Panel, TableScroll } from '../../../components/ui';
import { api, teamPath, tryApi, type EntityPageProps } from '../../../lib/api';

const periodName = (period: number) => (period <= 4 ? `Q${period}` : `OT${period - 4}`);

async function getPlayByPlayState(gameId: string): Promise<PlayByPlayState> {
  const base = process.env.NBA_API_URL ?? 'http://127.0.0.1:4000';
  try {
    const res = await fetch(`${base.replace(/\/$/, '')}/api/games/${encodeURIComponent(gameId)}/play-by-play`, {
      cache: 'no-store',
    });
    if (res.status === 200) {
      const data = (await res.json()) as PlayByPlayDto;
      if (!data.events || data.events.length === 0) {
        return { status: 'empty' };
      }
      return { status: 'success', data };
    }
    const body = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
    if (body.code === 'PLAY_BY_PLAY_UNAVAILABLE' || res.status === 404) {
      return { status: 'unavailable', message: body.message };
    }
    if (body.code === 'REPLAY_MISMATCH' || res.status === 409) {
      return { status: 'mismatch', message: body.message };
    }
    return { status: 'unavailable', message: body.message };
  } catch {
    return { status: 'unavailable' };
  }
}

export default async function GamePage({ params }: EntityPageProps) {
  const { id } = await params;
  const g = await api<GameDto>(`/games/${encodeURIComponent(id)}`);
  const final = g.status === 'FINAL';
  const periods = Math.max(g.home.lineScore.length, g.away.lineScore.length);
  const homeWon = final && g.home.score! > g.away.score!;
  const [pbpState, stored] = final
    ? await Promise.all([getPlayByPlayState(id), tryApi<CourtReplayDto>(`/games/${encodeURIComponent(id)}/court-events`)])
    : [{ status: 'unavailable', message: 'This game has not been played yet.' } as PlayByPlayState, null] as const;
  const [awayRoster, homeRoster, league] = final ? [null, null, null] as const : await Promise.all([
    tryApi<TeamRosterDto>(`/teams/${encodeURIComponent(g.away.teamId)}/roster`),
    tryApi<TeamRosterDto>(`/teams/${encodeURIComponent(g.home.teamId)}/roster`),
    tryApi<LeagueDto>('/league'),
  ]);
  const previewTeams = [awayRoster?.team, homeRoster?.team];
  const userPlan = !final && league?.userTeamId ? await tryApi<GamePlanDto>(`/teams/${encodeURIComponent(league.userTeamId)}/game-plan`) : null;
  const canPlayLive = league?.currentDate === g.date && (!league.userTeamId || [g.home.teamId, g.away.teamId].includes(league.userTeamId));
  const court = stored ?? (pbpState.status === 'success' ? verifiedCourtReplay(pbpState.data) : null);

  return <>
    {g.sourceNote && <p className="mb-4 text-sm text-soft">{g.sourceNote}{g.sourceUrl && <> <a className="underline" href={g.sourceUrl} target="_blank" rel="noreferrer">League.com box score</a></>}</p>}
    {(g.away.coachNote || g.home.coachNote) && <ul className="mb-4 space-y-1 text-xs text-muted" aria-label="Coaching adjustments">
      {[g.away, g.home].filter(t => t.coachNote).map(t => <li key={t.teamId}><span className="font-semibold text-soft">{t.teamId}</span> · {t.coachNote}</li>)}
    </ul>}
    <section className="scoreboard" aria-label="Game score">
      <h1 className="sr-only">{g.away.name} at {g.home.name}</h1>
      <div className="scoreboard-status">{final ? `Final${g.periods && g.periods > 4 ? ` · ${g.periods - 4 > 1 ? g.periods - 4 : ''}OT` : ''}` : 'Scheduled'}<span><time dateTime={g.date}>{g.date}</time> · Regular season</span></div>
      <div className="scoreboard-matchup">
        <div className="scoreboard-team"><TeamLogo id={g.away.teamId} size={52} /><div><small>Away</small><Link href={teamPath(g.away.teamId)}>{g.away.city}<strong>{g.away.name}</strong></Link></div></div>
        <p className="final-score">{final ? <><span className={!homeWon ? 'winning-score' : ''}>{g.away.score}</span><span className="score-divider">@</span><span className={homeWon ? 'winning-score' : ''}>{g.home.score}</span></> : <span className="score-divider">vs</span>}</p>
        <div className="scoreboard-team away-team"><div><small>Home</small><Link href={teamPath(g.home.teamId)}>{g.home.city}<strong>{g.home.name}</strong></Link></div><TeamLogo id={g.home.teamId} size={52} /></div>
      </div>
      {final && <TableScroll><table className="quarter-table"><caption className="sr-only">Score by period</caption>
        <thead><tr><th scope="col">Team</th>{[...Array(periods)].map((_, i) => <th key={i} scope="col" className="numeric">{periodName(i + 1)}</th>)}<th scope="col" className="numeric">Total</th></tr></thead>
        <tbody>{[g.away, g.home].map((t) => <tr key={t.teamId}><th scope="row">{t.teamId}</th>{t.lineScore.map((p, i) => <td key={i} className="numeric">{p}</td>)}<td className="numeric"><strong>{t.score}</strong></td></tr>)}</tbody>
      </table></TableScroll>}
    </section>
    {!final && previewTeams.some(t => t?.headCoach) && <section aria-label="Coaching matchup" className="mb-6 grid gap-3 sm:grid-cols-2">{previewTeams.map(t => t?.headCoach && <div key={t.id} className="flex items-center gap-3 rounded-lg border border-line bg-white/[.03] p-4"><CoachPortrait id={t.headCoach.staffId} name={t.headCoach.headCoachName} teamId={t.id} headshotUrl={t.headCoach.headshotUrl} playerId={t.headCoach.playerId} size={48} /><div><p className="text-xs uppercase tracking-widest text-muted">{t.id} coaching</p><p className="font-semibold">{t.headCoach.headCoachName}</p><p className="text-xs text-soft">{label(t.headCoach.preferredScheme)}</p></div></div>)}</section>}
    {final ? (
      <GameTabs
        boxContent={
          <>
            <div className="section-heading"><h2>Box score</h2><p className="muted">S = starter · DNP = did not play</p></div>
            {[g.away, g.home].map((t) => <TeamBox key={t.teamId} side={t} />)}
          </>
        }
        courtContent={
          <CourtReplay data={court} floor={courtFloor(g.home.teamId, !!g.cupHomeCourt, g.date)} home={{id:g.home.teamId,name:g.home.name}} away={{id:g.away.teamId,name:g.away.name}}
            players={[...g.home.players,...g.away.players].map(p=>({id:p.playerId,name:p.name}))}
            message={pbpState.status==='mismatch'?'Replay verification failed; event history is unavailable.':pbpState.status==='unavailable'?pbpState.message:undefined}/>
        }
        pbpState={pbpState}
      />
    ) : canPlayLive ? (
      <div className="scheduled-live-container">
        <LiveGame gameId={id} fullCoach={userPlan?.coachBoard?.config.mode === 'FULL_COACH'} {...(league?.userTeamId ? { userTeamId: league.userTeamId } : {})} />
      </div>
    ) : <p className="panel-note">The box score will be available after the game is played.</p>}
  </>;
}
