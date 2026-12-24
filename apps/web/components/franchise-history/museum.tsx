import Link from 'next/link';
import type { FranchiseMuseumDto } from '@nba/server/api';
import { playerPath } from '../../lib/api';
import { TrophyArt } from '../trophy-art';
import { RetiredJerseyArt } from './retired-jersey-art';
import { formatAverages, formatRole, formatSpan, formatTeamRecord, retiredJerseyStat } from './retired-jersey-stats';

type Props = { data: FranchiseMuseumDto; teamId: string; decade?: string | undefined };
const stats = ['points', 'rebounds', 'assists', 'steals', 'blocks'] as const;
const season = (year: number) => `${year}-${String(year + 1).slice(-2)}`;
const readable = (text: string) => text.replaceAll('_', ' ').toLowerCase();
const panel = 'rounded-lg border border-line bg-white/[.03] p-4 sm:p-5';
const note = 'mt-2 text-sm text-muted';
const cell = 'px-3 py-3';
function Person({ id, data }: { id: string; data: FranchiseMuseumDto }) {
  const person = data.people[id];
  return person?.isPlayer ? <Link className="broadcast-link" href={playerPath(id)} title="Player career and accolades">{person.name}</Link> : <span>{person?.name ?? `${id} (name unavailable)`}</span>;
}
function Honoree({ name, data }: { name: string; data: FranchiseMuseumDto }) {
  const matches = Object.entries(data.people).filter(([, p]) => p.isPlayer && p.name.toLocaleLowerCase() === name.toLocaleLowerCase());
  return matches.length === 1 ? <Person id={matches[0]![0]} data={data} /> : <span>{name}</span>;
}
function HonoreeCard({ name, teamId, scope, data }: { name: string; teamId: string; scope: string; data: FranchiseMuseumDto }) {
  // Stats exist only for FRANCHISE honorees and OKC's Seattle LEGACY honorees; other scopes show the name only.
  const stat = scope === 'FRANCHISE' || scope === 'LEGACY' ? retiredJerseyStat(teamId, name) : undefined;
  if (stat?.role === 'FANS') return <div className="mb-1 last:mb-0"><p className="font-medium">The Fans</p><p className="text-xs text-muted">Honoring the Sixth Man</p>{stat.statsTeamName && <p className="text-xs text-muted">{stat.statsTeamName} fans</p>}</div>;
  const role = stat && formatRole(stat);
  const averages = stat && formatAverages(stat);
  const detail = stat && (stat.role === 'PLAYER' ? formatSpan(stat) : formatTeamRecord(stat));
  return <div className="mb-1 last:mb-0"><p className="font-medium"><Honoree name={name} data={data} /></p>
    {role && <p className="text-xs text-muted">{role}</p>}
    {averages && <p className="text-xs text-muted tabular-nums">{averages}</p>}
    {detail && <p className="text-xs text-muted tabular-nums">{detail}</p>}</div>;
}
function Coverage({ value }: { value: { status: string; reason?: string }; data: FranchiseMuseumDto }) {
  return value.status === 'VERIFIED' ? null : <p className={note}>Unavailable: {value.reason ?? 'Historical record unavailable.'}</p>;
}
export function Museum({ data, teamId, decade }: Props) {
  const { baseline, baselineContext, history } = data;
  const archived = Object.values(history.seasons).sort((a, b) => b.season - a.season);
  const nbaTitles = archived.filter(s => s.playoffFinish === 'CHAMPION').map(s => s.season);
  const conferenceTitles = archived.filter(s => s.playoffEvidence.some(p => p.round === 'CONF_FINALS' && p.winnerTeamId === teamId)).map(s => s.season);
  const records = archived.filter(s => s.record && s.record.wins + s.record.losses > 0);
  const winPct = (s: typeof records[number]) => s.record!.wins / (s.record!.wins + s.record!.losses);
  function Banners({ title, banner = title, award, years, origin, linked = true, showHeading = true }: { title: string; banner?: string; award: string; years: number[]; origin: string; linked?: boolean; showHeading?: boolean }) {
    return <div>{showHeading && <><h4 className="font-semibold">{title}</h4><p className="text-xs text-muted">{origin}</p></>}{years.length ? <ul className="mt-3 flex flex-wrap gap-3">{[...new Set(years)].sort((a, b) => b - a).map(y => <li key={y} className="flex w-28 flex-col items-center gap-2 border-x border-t border-line bg-white/5 px-2 py-4 text-center" style={{ clipPath: 'polygon(0 0,100% 0,100% 90%,50% 100%,0 90%)' }}><TrophyArt award={award} size={40} /><span className="text-xs font-semibold">{banner}</span>{linked ? <Link href={`/history?season=${y}`} className="broadcast-link">{season(y)}</Link> : <span>{season(y)}</span>}</li>)}</ul> : <p className={note}>{linked ? `No ${title} recorded in save.` : 'None in verified coverage.'}</p>}</div>;
  }
  return <div className="space-y-7">


    <section id="rafters" aria-labelledby="rafters-title"><h2 id="rafters-title" className="mb-3 text-xl font-semibold">The Rafters</h2>
      <div className={panel}><h3 className="mb-4 text-sm uppercase tracking-wide text-muted">Championship banners</h3>
        {baseline ? <div className="mb-6 space-y-4">{([['League championships', baseline.championships], ['Conference titles', baseline.conferenceTitles], ['Finals appearances', baseline.finalsAppearances]] as const).map(([label, count]) => {
          return <div key={String(label)}><h4 className="font-semibold">{count.status === 'VERIFIED' ? `${count.value} ${label}` : `${label}: unavailable`}</h4>{label === 'Finals appearances' && <p className={note}>{count.seasons.map(season).join(', ') || (count.status === 'VERIFIED' ? 'None in verified coverage.' : 'No verified seasons.')}</p>}<Coverage value={count} data={data} />{label !== 'Finals appearances' && count.status === 'VERIFIED' && <Banners title={label} banner={label === 'League championships' ? 'League championship' : 'Conference title'} award={label === 'League championships' ? 'CHAMPION' : 'CONFERENCE'} years={count.seasons} origin="Sourced baseline" linked={false} showHeading={false} />}</div>;
        })}</div> : <p className="mb-5 text-sm text-muted">Historical championship and conference-title counts unavailable.</p>}
        <div className="grid gap-6 lg:grid-cols-3"><Banners title="League champions" banner="League champion" award="CHAMPION" years={nbaTitles} origin="Save archive" /><Banners title="Conference champions" banner="Conference champion" award="CONFERENCE" years={conferenceTitles} origin="Save archive" /><Banners title="League Cup" award="CUP" years={data.cupTitles} origin="Recorded in save; historical Cup baseline unavailable" /></div>
      </div>
      <div className={`${panel} mt-4`}><h3 className="text-lg font-semibold">Retired jerseys &amp; Hall of Fame</h3><p className={note}>Franchise honorees and retirement ceremonies. This honors wall is separate from Basketball Hall of Fame induction.</p>
        {baseline && <><Coverage value={baseline.retiredJerseys} data={data} /><ul className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">{baseline.retiredJerseys.entries.flatMap((j, i) => j.honorees.map(name => <li key={`${j.scope}:${j.number}:${i}:${name}`} data-retired-card className="flex items-center gap-4 rounded-md border border-line p-4"><RetiredJerseyArt teamId={teamId} number={j.number} honorees={[name]} scope={j.scope} /><div className="min-w-0">{j.scope !== 'FRANCHISE' && j.scope !== 'LEGACY' && <p className="text-xs uppercase text-muted">League honor</p>}<HonoreeCard name={name} teamId={teamId} scope={j.scope} data={data} /></div></li>))}</ul>
          {baseline.announcedJerseys.map(j => <p key={`${j.number}:${j.honoree}`} className={note}>Announced honor: #{j.number} {j.honoree}; retirement ceremony not yet held. </p>)}</>}
        {!baseline && <p className={note}>Real retired-number coverage unavailable.</p>}
        <ul className="mt-4 space-y-3">{data.rafters.map(j => <li className="rounded-md border border-line p-4" key={j.id}>{j.status === 'COMPLETED' && j.number !== null && <RetiredJerseyArt teamId={teamId} number={j.number} honorees={[j.name]} scope="SIMULATED" />}<p className="text-xs uppercase text-muted">Simulated ceremony / {season(j.season)}</p><p className="font-semibold">{j.status === 'COMPLETED' ? `Retired #${j.number}` : 'Jersey number unavailable'} - <Person id={j.playerId} data={data} /></p><p className={note}>{j.reason}</p><details className="mt-2 text-sm"><summary className="cursor-pointer">Eligibility evidence</summary><p className={note}>Franchise seasons: {j.tenureSeasons.map(season).join(', ')}. All-League: {j.allNbaSeasons.map(season).join(', ') || 'None'}. Championships: {j.championshipSeasons.map(season).join(', ') || 'None'}.</p><p className={note}>{j.rule}</p></details></li>)}</ul>{!data.rafters.length && <p className={note}>No simulated jersey retirement ceremonies recorded.</p>}
      </div>
    </section>
    <section id="record-books" aria-labelledby="records-title"><h2 id="records-title" className="mb-3 text-xl font-semibold">Record Books</h2>
      <div className={panel}><h3 className="font-semibold">Career and single-season leaders</h3><p className={note}>Simulated-only records cover archived save seasons. Sourced all-time career totals are listed separately; no combined all-time claim is made.</p>
        <div className="mt-4 overflow-x-auto"><table className="w-full text-left text-sm"><caption className="sr-only">Franchise statistical record holders and source coverage</caption><thead><tr>{['Stat', 'Real League career baseline', 'Simulated career', 'Simulated single season'].map(h => <th scope="col" key={h} className={cell}>{h}</th>)}</tr></thead><tbody>{stats.map(stat => {
          const leader = baseline?.allTimeTotals[stat];
          return <tr className="border-t border-line align-top" key={stat}><th scope="row" className={`${cell} capitalize`}>{stat}</th><td className={cell}>{baseline ? (leader?.status === 'VERIFIED' && leader.holder ? <div><p className="font-semibold">{leader.holder}</p><strong className="tabular-nums">{leader.total?.toLocaleString('en-US')}</strong><p className="text-xs text-muted">{leader.sourceUrl ? <a href={leader.sourceUrl} target="_blank" rel="noreferrer" className="hover:underline" title="Basketball-Reference franchise career leaders">Sourced {leader.retrievedOn}</a> : `Sourced ${leader.retrievedOn}`}</p></div> : <Coverage value={leader ?? { status: 'UNAVAILABLE', reason: 'Unavailable: no baseline.' }} data={data} />) : 'Unavailable: no baseline.'}</td>{(['CAREER', 'SINGLE_SEASON'] as const).map(kind => {
          const record = history.records[`${teamId}:${kind}:${stat}`];
          return <td key={kind} className={`${cell} min-w-44`}>{record?.holders.length ? <><p className="text-xs text-muted">Simulated-only{record.holders.length > 1 ? ' / Tied' : ''}</p><ul className="mt-2 space-y-2">{record.holders.map((h, i) => <li key={`${h.playerId}:${i}`}><Person id={h.playerId} data={data} /><strong className="ml-2 tabular-nums">{h.value.toLocaleString('en-US')}</strong><p className="text-xs text-muted">{[...new Set(h.seasons)].sort((a,b) => a-b).map(y => (data.inProgressSeason !== null && data.inProgressSeason !== undefined && y === data.inProgressSeason) ? `${season(y)} (in progress)` : season(y)).join(', ')}</p></li>)}</ul></> : 'Unavailable: no archived production.'}</td>;
        })}</tr>;
        })}</tbody></table></div>
        <div className="mt-5 grid gap-4 sm:grid-cols-2">{(['Best', 'Worst'] as const).map(label => {
          const extreme = records.length ? (label === 'Best' ? Math.max : Math.min)(...records.map(winPct)) : null;
          const tied = records.filter(s => winPct(s) === extreme).sort((a, b) => (a.inProgress ? 1 : 0) - (b.inProgress ? 1 : 0) || b.season - a.season);
          return <div key={label}><h4 className="font-semibold">{label} regular-season record</h4><p className="text-xs text-muted">Save archive / by win percentage{tied.length > 1 ? ' / Tied' : ''}</p>{tied.length ? <ul>{tied.map(s => <li key={s.key}>{season(s.season)}{s.inProgress ? ' (in progress)' : ''}: {s.record!.wins}-{s.record!.losses} ({(winPct(s)*100).toFixed(1)}%)</li>)}</ul> : <p className={note}>Unavailable: no complete W-L evidence.</p>}{baseline && <Coverage value={label === 'Best' ? baseline.bestRecord : baseline.worstRecord} data={data} />}</div>;
        })}</div>

      </div>
    </section>


  </div>;
}
