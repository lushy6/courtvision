import type { LeagueDto, PickRulingViewDto, TeamSummaryDto } from '@nba/server/api';
import type { Metadata } from 'next';
import { PickRulings } from '../../../components/draft/pick-rulings';
import { api } from '../../../lib/api';
import { PageLinks } from '../../../components/page-links';

export const metadata: Metadata = { title: 'Pick rulings' };

export default async function PickRulingsPage() {
  const [view, league, teams] = await Promise.all([
    api<PickRulingViewDto>('/pick-rulings'), api<LeagueDto>('/league'), api<TeamSummaryDto[]>('/teams'),
  ]);
  return <>
    <div className="page-heading"><div><p className="eyebrow">{view.season + 1} League Draft · League office</p>
      <h1>Pick rulings</h1><p className="subheading">Review unresolved source conditions and record your explicit decision.</p>
    </div><PageLinks links={[{ href: '/draft-lottery', label: 'Lottery & rights' }]} /></div>
    <PickRulings key={view.expectedState} view={view} actorTeamId={league.userTeamId} teams={teams} />
  </>;
}
