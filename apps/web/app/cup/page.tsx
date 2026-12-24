import { CupGroupArt, approvedCupGroup } from '../../components/cup-group-art';
import Link from 'next/link';
import type { CupDto } from '@nba/server/api';
import { api } from '../../lib/api';
import { CupLogo, TeamLogo, PlayerPhoto } from '../../components/media';
import { TrophyArt } from '../../components/trophy-art';
import { PillLink } from '../../components/page-links';
export const metadata={title:'League Cup'};
import { CupBracket } from '../../components/cup-bracket';
import { season as seasonName } from '../../lib/format';
export default async function CupPage({searchParams}:{searchParams:Promise<{season?:string; view?:string}>}){
  const query=await searchParams,cup=await api<CupDto>('/cup');
  const bracketView=query.view==='bracket';
  const tabUrl=(view:string)=>`/cup?view=${view}`;
  return <>
    <div className="page-heading"><div className="flex items-center gap-5"><CupLogo height={64} /><div><h1>League Cup</h1><p className="subheading">Group standings and knockout results.</p></div></div><PillLink href="/standings">League standings</PillLink></div>
    {cup.season !== null && <p className="mb-3 text-sm text-muted">{seasonName(cup.season)} season</p>}
    <section aria-label="Cup honors" className="grid gap-3 sm:grid-cols-2">
      <div className="flex items-center gap-4 rounded-xl border border-white/10 bg-white/[.03] p-5"><TrophyArt award="CUP" size={64} /><div><p className="text-xs uppercase tracking-wide text-muted">Champion</p><p className="mt-1 flex items-center gap-2 text-xl font-semibold">{cup.champion?<><TeamLogo id={cup.champion.teamId} size={28} />{cup.champion.name}</>:'To be decided'}</p></div></div>
      <div className="flex items-center gap-4 rounded-xl border border-white/10 bg-white/[.03] p-5"><TrophyArt award="CUP_MVP" size={56} muted={!cup.mvp} />{cup.mvp&&<PlayerPhoto id={cup.mvp.playerId} name={cup.mvp.name} size={56} />}<div><p className="text-xs uppercase tracking-wide text-muted">Cup MVP</p><p className="mt-1 text-xl font-semibold">{cup.mvp?.name??'To be decided'}</p></div></div>
    </section>
    <nav aria-label="League Cup sections" className="tabs mt-5"><Link href={tabUrl('groups')} aria-current={!bracketView?'page':undefined}>Group stage</Link><Link href={tabUrl('bracket')} aria-current={bracketView?'page':undefined}>Bracket</Link></nav>
    {!bracketView&&<section aria-label="Group stage">
    <div className="mt-3 grid gap-4 xl:grid-cols-2">{cup.groups.map(g=>{const reg=g.rows.some(r=>r.pointDiff!==null||r.points!==null),art=approvedCupGroup(g),groupLabel=art?.label??`${g.conference === 'WEST' ? 'West' : 'East'} ${g.id.replace(/^(EAST|WEST|E|W)[-_ ]?/, '')}`;return <section key={g.id} className="overflow-x-auto rounded-xl border border-white/10"><div className="flex min-h-14 flex-wrap items-center justify-between gap-2 px-4 py-3"><h3 className="flex min-w-0 items-center gap-2.5 font-semibold"><span className="sr-only">Group {groupLabel}</span><CupGroupArt group={g} /></h3>{!g.completeRegulationEvidence&&<span className="text-xs text-faint" title="Some group games lack regulation scoring detail">Partial tiebreak data</span>}</div><table className="w-full whitespace-nowrap text-left text-sm tabular-nums"><caption className="sr-only">Group {groupLabel} tiebreaker standings</caption><thead className="bg-white/5 text-xs text-muted"><tr>{['Rank','Team','W–L',...(reg?['DIFF','PTS']:[])].map(h=><th key={h} scope="col" title={h === 'DIFF' ? 'Regulation point differential' : h === 'PTS' ? 'Regulation points scored' : undefined} className="px-4 py-2">{h}</th>)}</tr></thead><tbody>{g.rows.map(r=><tr key={r.teamId} className="border-t border-white/10"><td className="px-4 py-3 text-muted">{r.rank}</td><th scope="row" className="px-4 py-3"><Link href={`/teams/${encodeURIComponent(r.teamId)}/schedule`} className="flex items-center gap-2.5"><TeamLogo id={r.teamId} size={22} />{r.name}</Link></th><td className="px-4 py-3">{r.wins}–{r.losses}</td>{reg&&<><td className="px-4 py-3">{r.pointDiff===null?'—':`${r.pointDiff>=0?'+':''}${r.pointDiff}`}</td><td className="px-4 py-3">{r.points??'—'}</td></>}</tr>)}</tbody></table></section>;})}</div>
    {!cup.groups.length&&<p className="mt-3 text-sm text-muted">No group games are recorded for this season yet.</p>}
    </section>}
    {bracketView&&<section aria-label="Knockout bracket"><h2 className="mt-5 text-lg font-semibold">Knockout bracket</h2>
    <CupBracket bracket={cup.bracket} />
    </section>}
  </>;
}
