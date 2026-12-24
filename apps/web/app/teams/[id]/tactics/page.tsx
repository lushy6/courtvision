import type { GamePlanDto, LeagueDto, TeamRosterDto } from '@nba/server/api';
import { redirect } from 'next/navigation';
import { GamePlanEditor } from '../../../../components/game-plan-editor';
import { CoachBoard } from '../../../../components/coach-board';
import { TeamHeader } from '../../../../components/team-header';
import { api, type EntityPageProps } from '../../../../lib/api';

export default async function TacticsPage({ params }: EntityPageProps) {
  const { id } = await params;
  const teamId = id.toUpperCase();
  if ((await api<LeagueDto>('/league')).userTeamId !== teamId) redirect(`/teams/${encodeURIComponent(teamId)}`);
  const [roster, plan] = await Promise.all([
    api<TeamRosterDto>(`/teams/${encodeURIComponent(teamId)}/roster`),
    api<GamePlanDto>(`/teams/${encodeURIComponent(teamId)}/game-plan`),
  ]);
  return <>
    <TeamHeader team={roster.team} active="Tactics" />
    <div className="tactics-page">
      <CoachBoard plan={plan} />
      <GamePlanEditor plan={plan} />
    </div>
  </>;
}
