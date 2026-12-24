import { TeamLogo } from '../../components/media';
import { LotteryReveal } from '../../components/draft/lottery-reveal';
import type { DraftLotteryDto, StandingsDto } from '@nba/server/api';
import { LotterySimulator } from '../../components/draft/lottery-simulator';
import { projectField } from '../../lib/lottery-sim';
import type { Metadata } from 'next';
import Link from 'next/link';
import { api, teamPath, tryApi } from '../../lib/api';
import { PageLinks } from '../../components/page-links';

export const metadata: Metadata = { title: 'Draft lottery' };

const RIGHTS_LABEL = { OWNED: 'Own pick', CONVEYED: 'Conveyed', RETAINED: 'Protected · retained', PENDING: 'Pending conditions' } as const;

export default async function DraftLotteryPage() {
  const lottery = await api<DraftLotteryDto>('/draft-lottery');
  const complete = lottery.status === 'COMPLETE';
  const standings = complete ? null : await tryApi<StandingsDto>('/standings');
  const field = standings ? projectField(standings.conferences.map((c) => ({ rows: c.rows.map((r) => ({ teamId: r.teamId, name: `${r.city} ${r.name}`, wins: r.wins, losses: r.losses, conference: r.conference })) }))) : [];
  const first = lottery.firstRound[0];
  return <>
    <div className="page-heading"><div>
      <p className="eyebrow">Offseason · {lottery.draftYear} League Draft</p>
      <h1>Draft lottery</h1>
      <p className="subheading">{complete ? 'The first-round order is set' : 'The next generation starts here'}</p>
    </div><PageLinks links={[{ href: '/draft/room', label: 'Draft room' }]} /></div>

    {!complete ? <><section className="panel" aria-labelledby="lottery-status">
      <div className="panel-heading"><h2 id="lottery-status">{lottery.status === 'WAITING_FOR_FIELD' ? 'Waiting for the playoff field' : 'Lottery scheduled'}</h2></div>
      <div className="lottery-copy">
        <p>{lottery.status === 'WAITING_FOR_FIELD'
          ? 'The 14 teams that miss the playoffs enter the lottery. Finish the regular season and play-in to confirm the field.'
          : `The field is confirmed. Continue the season to ${lottery.lotteryDate} to draw the first four positions.`}</p>
        <p>The lottery runs automatically on the franchise calendar. Its result is saved with your franchise.</p>
      </div>
    </section>
    {!complete && field.length === 14 && <LotterySimulator field={field} userTeamId={lottery.userTeamId} />}
    </> : <>
      <LotteryReveal seeds={lottery.seeds} />
      {first && <section className="panel" aria-labelledby="lottery-winner">
        <div className="panel-heading"><h2 id="lottery-winner">No. 1 draft position</h2><span className="badge positive">Lottery complete</span></div>
        <div className="flex flex-wrap items-start gap-x-8 gap-y-4 px-4 py-4">
          <div className="grid gap-1.5">
            <p className="text-xs text-muted">Original team</p>
            <Link href={teamPath(first.originalOwnerId)} className="flex items-center gap-2.5 font-semibold">
              <TeamLogo id={first.originalOwnerId} size={24} />{first.originalTeamName}
            </Link>
          </div>
          <div className="grid gap-1.5">
            <p className="text-xs text-muted">{first.rightsStatus === 'PENDING' ? 'Provisional pick holder' : 'Selecting team'}</p>
            <Link href={teamPath(first.currentOwnerId)} className="flex items-center gap-2.5 font-semibold">
              <TeamLogo id={first.currentOwnerId} size={24} />{first.currentTeamName}
            </Link>
          </div>
        </div>
      </section>}
      <section className="panel" aria-labelledby="lottery-odds">
        <div className="panel-heading"><h2 id="lottery-odds">Lottery results & odds</h2><p>Four positions drawn · 1,000 combinations</p></div>
        <div className="table-scroll"><table>
          <caption className="sr-only">{lottery.draftYear} draft lottery seeds, original odds and results</caption>
          <thead><tr><th scope="col" className="numeric">Seed</th><th scope="col">Original team</th><th scope="col" className="numeric">Record</th><th scope="col" className="numeric">No. 1 odds</th><th scope="col" className="numeric">Position</th><th scope="col" className="numeric">Movement</th></tr></thead>
          <tbody>{lottery.seeds.map((s) => {
            const movement = s.seed - s.pickNumber;
            return <tr key={s.teamId} className={s.teamId === lottery.userTeamId ? 'user-team' : undefined}>
              <td className="numeric">{s.seed}</td><th scope="row"><Link href={teamPath(s.teamId)} className="standings-team"><TeamLogo id={s.teamId} size={24} /><span>{s.name}</span></Link></th>
              <td className="numeric">{s.wins}–{s.losses}</td><td className="numeric">{(s.combinations / 10).toFixed(1)}%</td>
              <td className="numeric"><strong>{s.pickNumber}</strong></td><td className={`numeric ${movement > 0 ? 'positive' : movement < 0 ? 'danger' : 'muted'}`}>{movement > 0 ? `↑ ${movement}` : movement < 0 ? `↓ ${-movement}` : '—'}</td>
            </tr>;
          })}</tbody>
        </table></div>
      </section>
      <section className="panel" aria-labelledby="draft-order">
        <div className="panel-heading"><h2 id="draft-order">First-round draft order</h2><p>{lottery.rights.resolved} resolved · {lottery.rights.pending} pending</p></div>
        <div className="lottery-copy"><p>{lottery.rights.status === 'MISSING_SOURCE'
          ? 'The original pick conditions are missing or do not match this save. Holders remain provisional until those conditions can be recovered.'
          : lottery.rights.status === 'COMPLETE' ? 'All first-round rights are resolved. The holders below make the selections.'
          : 'Supported protections and conveyances have been applied. Pending picks keep their recorded holder until linked swaps, pools or fallback conditions can be resolved. Open “Why pending?” for the original condition.'}</p></div>
        <div className="table-scroll"><table>
          <caption className="sr-only">{lottery.draftYear} first-round positions, pick holders and resolution status</caption>
          <thead><tr><th scope="col" className="numeric">Position</th><th scope="col">Original team</th><th scope="col">Pick holder</th><th scope="col">Protection</th><th scope="col">Rights status</th></tr></thead>
          <tbody>{lottery.firstRound.map((p) => <tr key={p.pickNumber} className={p.originalOwnerId === lottery.userTeamId || p.currentOwnerId === lottery.userTeamId ? 'user-team' : undefined}>
            <td className="numeric"><strong>{p.pickNumber}</strong></td><th scope="row"><Link href={teamPath(p.originalOwnerId)} className="standings-team"><TeamLogo id={p.originalOwnerId} size={24} /><span>{p.originalTeamName}</span></Link></th>
            <td><Link href={teamPath(p.currentOwnerId)} className="standings-team"><TeamLogo id={p.currentOwnerId} size={24} /><span>{p.currentTeamName}</span></Link></td><td>{p.protection ?? '—'}</td>
            <td><span className={`badge ${p.rightsStatus === 'PENDING' ? 'warning' : 'positive'}`}>{RIGHTS_LABEL[p.rightsStatus]}</span>
              {p.rightsStatus === 'PENDING' ? <details className="pick-rights-detail"><summary>Why pending?</summary><p>{p.rightsReason}</p></details> : <p className="pick-rights-note">{p.rightsReason}</p>}</td>
          </tr>)}</tbody>
        </table></div>
      </section>
    </>}
    <p className="preview-note">Draft selection, remaining linked pick conditions, free agency and the next season are still to come.</p>
  </>;
}
