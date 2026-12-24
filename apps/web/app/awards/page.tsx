import type { AwardRaceDto, LeagueDto } from '@nba/server/api';
import type { Metadata } from 'next';
import { AwardRace } from '../../components/award-race';
import { api } from '../../lib/api';
import { season } from '../../lib/format';

export const metadata: Metadata = { title: 'Awards race' };

export default async function AwardsPage() {
  const [race, league] = await Promise.all([api<AwardRaceDto>('/mvp-race'), api<LeagueDto>('/league')]);
  return <>
    <div className="page-heading"><div><p className="eyebrow">{season(race.season)} regular season</p><h1>Awards race</h1></div></div>
    <AwardRace race={race} userTeamId={league.userTeamId ?? null} />
  </>;
}
