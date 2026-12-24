import type { AllStarViewDto, LeagueDto, TeamRosterDto, TeamScheduleDto } from '@nba/server/api';
import { ScheduleView, type ScheduleRow } from '../../../../components/schedule-view';
import { TeamHeader } from '../../../../components/team-header';
import { api, tryApi, type EntityPageProps } from '../../../../lib/api';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const weekday = (iso: string) => DAYS[new Date(`${iso}T12:00:00Z`).getUTCDay()]!;

export default async function SchedulePage({ params }: EntityPageProps) {
  const { id } = await params;
  const teamId = id.toUpperCase();
  const [roster, sched, league] = await Promise.all([
    api<TeamRosterDto>(`/teams/${encodeURIComponent(teamId)}/roster`),
    api<TeamScheduleDto>(`/teams/${encodeURIComponent(teamId)}/schedule`),
    api<LeagueDto>('/league'),
  ]);
  const star = await tryApi<AllStarViewDto>('/all-star');
  const allStar = star?.available ? {
    start: star.event.weekendStart,
    end: star.event.weekendEnd,
    game: star.event.game,
    label: `All-Star Weekend · ${star.dateLabel}`,
    logoSrc: star.event.season === 2026 && star.event.dateSource.kind === 'OFFICIAL' ? '/league/all-star-2027-phoenix.svg' : null,
  } : null;
  const nextId = sched.games.find((g) => g.status === 'SCHEDULED')?.id;
  const played = sched.games.filter((g) => g.status === 'FINAL').length;
  const home = sched.games.filter((g) => g.homeTeamId === teamId).length;
  let w = 0, l = 0;
  const rows: ScheduleRow[] = sched.games.map((g) => {
    const isHome = g.homeTeamId === teamId, final = g.status === 'FINAL';
    const us = isHome ? g.homeScore! : g.awayScore!, them = isHome ? g.awayScore! : g.homeScore!;
    const won = final && us > them;
    if (final) { if (won) w++; else l++; }
    const ot = g.periods && g.periods > 4 ? ` ${g.periods > 5 ? g.periods - 4 : ''}OT` : '';
    return { id: g.id, date: g.date, month: g.date.slice(0, 7), weekday: weekday(g.date), home: isHome, opp: isHome ? g.awayTeamId : g.homeTeamId,
      result: final ? (won ? 'W' : 'L') : null, score: final ? `${us}–${them}${ot}` : null, record: final ? `${w}-${l}` : null,
      next: g.id === nextId, postponed: !final && g.date < league.currentDate, isCupGame: g.isCupGame, postseason: g.postseason };
  });

  return <>
    <TeamHeader team={roster.team} active="Schedule" />
    <dl className="financial-strip schedule-strip">
      <div><dt>Record</dt><dd>{sched.record}</dd></div>
      <div><dt>Played</dt><dd>{played} / {sched.games.length}</dd></div>
      <div><dt>Home / away</dt><dd>{home} / {sched.games.length - home}</dd></div>
      <div><dt>Back-to-backs</dt><dd>{backToBacks(sched.games.filter((g) => g.homeTeamId === teamId || g.awayTeamId === teamId).map((g) => g.date))}</dd></div>
    </dl>
    <ScheduleView rows={rows} currentDate={league.currentDate} canSim={league.userTeamId === teamId} playInStart={sched.playInStart}
      playoffsStart={sched.playoffsStart} postseasonEnd={sched.postseasonEnd} finalsStart={sched.finalsStart} finalsGames={sched.finalsGames} allStar={allStar} />
  </>;
}

function backToBacks(dates: string[]) {
  let n = 0;
  for (let i = 1; i < dates.length; i++) {
    if ((Date.parse(dates[i]!) - Date.parse(dates[i - 1]!)) / 86_400_000 === 1) n++;
  }
  return n;
}
