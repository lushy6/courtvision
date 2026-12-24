import type { DraftRightsDto, HistoricalOptionsDto, OffseasonDto, OffseasonReadiness } from '@nba/server/api';
import type { Metadata } from 'next';
import Link from 'next/link';
import { DecisionList, OptionStatusBadge } from '../../components/offseason/decision-list';
import { CalendarControls, FreeAgencyPanel, QualifyingOfferList } from '../../components/offseason/free-agency';
import { HistoricalOptions, ReadinessPanel } from '../../components/offseason/readiness';
import { SeasonTaxPanel } from '../../components/offseason/season-tax';
import { Money, TableScroll } from '../../components/ui';
import { api, playerPath, teamPath } from '../../lib/api';
import { DecisionCenter } from '../../components/offseason/decision-center';
import { AutomatePhase } from '../../components/offseason/automate-phase';
import { OffseasonTaskSection } from '../../components/offseason/task-section';
import { offseasonDecisions } from '../../lib/offseason-decisions';

export const metadata: Metadata = { title: 'Offseason' };

const label = (s: number) => `${s}-${String(s + 1).slice(2)}`;
const DECIDER = { USER: 'Front office', CPU_TEAM: 'Front office', PLAYER: 'Player' } as const;

export default async function OffseasonPage() {
  const [o, readiness, historical, rights] = await Promise.all([
    api<OffseasonDto>('/offseason'), api<OffseasonReadiness>('/offseason/rollover'), api<HistoricalOptionsDto>('/offseason/historical-options'),
    api<DraftRightsDto>('/draft/rights'),
  ]);
  const next = label(o.nextSeason);
  return <>
    <div className="page-heading"><div>
      <p className="eyebrow">Offseason · {label(o.season)} to {next}</p>
      <h1>Offseason</h1>
      <p className="subheading">{o.decisionWindow.open ? `Decide your ${next} options and qualifying offers` : o.freeAgency.open ? `${next} free agency` : o.calendar.canAdvance ? `Prepare for ${next}` : 'Review offseason requirements'} · {o.phase.replaceAll('_', ' ').toLowerCase()}</p>
    </div><div className="offseason-header-actions">
      <Link href="/draft/room" className="button-link offseason-header-action">Draft room</Link>
      <Link href="/offseason/cap-plan" className="button-link offseason-header-action">Cap-space worksheet</Link>
      <AutomatePhase phase={o.calendar.automation} />
    </div></div>

    <DecisionCenter view={offseasonDecisions(o, rights.rights)} canAdvance={o.calendar.canAdvance} done={[
      ...(o.userOptions.length > 0 && o.userOptions.every(x => x.status === 'EXERCISED' || x.status === 'DECLINED') ? [{ label: `${next} options`, detail: `${o.userOptions.length} decided` }] : []),
      ...(o.qualifyingOffers.length > 0 && o.qualifyingOffers.every(x => x.status !== 'PENDING') ? [{ label: 'Qualifying offers', detail: `${o.qualifyingOffers.length} settled` }] : []),
      ...(rights.rights.some(r => r.isUser) && rights.rights.filter(r => r.isUser).every(r => r.status === 'SIGNED') ? [{ label: 'Draft rights', detail: 'all signed' }] : []),
    ]} />

    <section className="panel" aria-labelledby="offseason-calendar">
      <div className="panel-heading"><h2 id="offseason-calendar">Offseason calendar</h2></div>
      <CalendarControls calendar={o.calendar} today={o.date} />
    </section>

    <ReadinessPanel readiness={readiness} userTeamId={o.userTeamId} />
    <SeasonTaxPanel tax={o.seasonTax} />
    <HistoricalOptions data={historical} actorTeamId={o.userTeamId} />

    <OffseasonTaskSection id="your-options" title={`Your ${next} options`}
      complete={o.userOptions.length > 0 && o.userOptions.every(option => option.status === 'EXERCISED' || option.status === 'DECLINED')}
      aside={<p>{o.userTeamId ? <Link href={teamPath(o.userTeamId)}>{o.userTeamId}</Link> : 'No managed team'}</p>}>
      <div className="lottery-copy">
        <p>{o.decisionWindow.open
          ? 'Exercise a team option to keep the player for next season at the listed salary. Declining removes that salary from next season’s books, and the contract ends after this season. Player options are the player’s call.'
          : o.decisionWindow.reason}</p>
      </div>
      {o.userTeamId ? <DecisionList options={o.userOptions} seasonLabel={next} /> : <div className="lottery-copy"><p>This save has no managed team, so there are no decisions to make.</p></div>}
    </OffseasonTaskSection>

    {o.userTeamId && <OffseasonTaskSection id="qualifying-offers" title="Qualifying offers"
      complete={o.qualifyingOffers.length > 0 && o.qualifyingOffers.every(offer => offer.status !== 'PENDING')}>
      <div className="lottery-copy"><p>Tender a qualifying offer to keep restricted rights to an expiring young player. Anyone not tendered by the deadline becomes an unrestricted free agent on July 1; you keep the cap hold and Bird rights until you renounce them.</p></div>
      <QualifyingOfferList offers={o.qualifyingOffers} />
    </OffseasonTaskSection>}

    <section className="panel" aria-labelledby="free-agency">
      <div className="panel-heading"><h2 id="free-agency">Free agency {next}</h2></div>
      <FreeAgencyPanel fa={o.freeAgency} userTeamId={o.userTeamId} />
    </section>

    <section className="panel" aria-labelledby="league-options">
      <div className="panel-heading"><h2 id="league-options">Around the league</h2>
        <p>{o.leagueSummary.pending} pending · {o.leagueSummary.exercised} exercised · {o.leagueSummary.declined} declined · {o.leagueSummary.unresolved} unresolved</p></div>
      <div className="lottery-copy"><p>Other teams’ and players’ decisions are shown for reference. Players and front offices decide on each deadline as the calendar advances.</p></div>
      <details className="pick-rights-detail"><summary>Show all {o.leagueOptions.length} other {next} options</summary>
        <TableScroll><table>
          <caption className="sr-only">{next} contract options on other teams</caption>
          <thead><tr><th scope="col">Team</th><th scope="col">Player</th><th scope="col">Decides</th><th scope="col" className="numeric">Salary</th><th scope="col">Deadline</th><th scope="col">Status</th></tr></thead>
          <tbody>{o.leagueOptions.map((x) => <tr key={x.contractYearId}>
            <td><Link href={teamPath(x.teamId)}>{x.teamId}</Link></td>
            <th scope="row"><Link href={playerPath(x.playerId)}>{x.playerName}</Link></th>
            <td>{DECIDER[x.decider]}</td><td className="numeric"><Money value={x.baseSalary} /></td>
            <td><time dateTime={x.deadline}>{x.deadline}</time></td><td><OptionStatusBadge status={x.status} /></td>
          </tr>)}</tbody>
        </table></TableScroll>
      </details>
    </section>
    <p className="preview-note">Finish your selections and decide rookie rights in the <Link href="/draft/room">Draft room</Link>. Restricted free agents decide qualifying offers and offer sheets as the calendar advances; you match or decline sheets for your own. Starting the next season requires every readiness check above to pass.</p>
  </>;
}
