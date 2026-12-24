import type { HardshipViewDto, TwoWayConversionViewDto, LeagueDto, TeamChemistryDto, TeamDevelopmentDto, TeamRosterDto, TeamWaiveOptionsDto } from '@nba/server/api';
import { TeamChemistryPanel } from '../../../components/team-chemistry';
import { DevelopmentPlan } from '../../../components/development-plan';
import { RosterTable } from '../../../components/roster-table';
import { HardshipPanel } from '../../../components/hardship-panel';
import { TwoWayConversionPanel } from '../../../components/two-way-conversion-panel';
import { TeamHeader } from '../../../components/team-header';
import { Panel } from '../../../components/ui';
import { api, tryApi, type EntityPageProps } from '../../../lib/api';

export default async function RosterPage({ params }: EntityPageProps) {
  const { id } = await params;
  const ownTeam = (await api<LeagueDto>('/league')).userTeamId === id.toUpperCase();
  const [{ team, players }, dev, waive, chemistry, hardship, twoWay] = await Promise.all([
    api<TeamRosterDto>(`/teams/${encodeURIComponent(id)}/roster`),
    ownTeam ? api<TeamDevelopmentDto>(`/teams/${encodeURIComponent(id)}/development`) : null,
    ownTeam ? tryApi<TeamWaiveOptionsDto>(`/teams/${encodeURIComponent(id)}/waive-options`) : null,
    ownTeam ? tryApi<TeamChemistryDto>(`/teams/${encodeURIComponent(id)}/chemistry`) : null,
    ownTeam ? tryApi<HardshipViewDto>('/roster/hardship') : null,
    ownTeam ? tryApi<TwoWayConversionViewDto>('/roster/two-way-conversions') : null,
  ]);
  const waiveMap = waive?.isUserTeam ? Object.fromEntries(waive.players.map((p) => [p.playerId, p])) : undefined;
  return <>
    <TeamHeader team={team} active="Roster" />
    <Panel title="First team roster" note={`Click a column to sort · OVR / POT on a 0–99 scale · two-way players dimmed${waiveMap ? ' · Waive shows the dead money before anything changes' : ''}`}>
      <RosterTable players={players} caption={`${team.city} ${team.name} roster`} {...(waiveMap ? { waive: waiveMap } : {})} />
      {players.length === 0 && <p className="panel-note">No players on this roster.</p>}
      <p className="panel-note">Two-way salary is shown for reference and excluded from team salary.</p>
    </Panel>
    {hardship && <HardshipPanel data={hardship} />}
    {twoWay && <TwoWayConversionPanel data={twoWay} />}
    {dev && <DevelopmentPlan dev={dev} />}
    {ownTeam && <TeamChemistryPanel data={chemistry} />}
  </>;
}
