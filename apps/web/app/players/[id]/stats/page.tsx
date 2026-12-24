import Link from 'next/link';
import type { PlayerStatsDto, PlayerStatLine } from '@nba/server/api';
import { Panel, TableScroll } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { season as seasonName } from '../../../../lib/format';
const columns=[['pts','PTS'],['reb','REB'],['orb','ORB'],['drb','DRB'],['ast','AST'],['stl','STL'],['blk','BLK'],['tov','TOV'],['pf','PF'],['fgm','FGM'],['fga','FGA'],['fg3m','3PM'],['fg3a','3PA'],['ftm','FTM'],['fta','FTA']] as const;
const num=(v:number|null,digits=1)=>v===null?'Unavailable':v.toFixed(digits);
function BoxLine({line}:{line:PlayerStatLine}){
  const rows=[{label:'Totals',data:line.totals},{label:'Per game',data:line.perGame},{label:'Per 36 minutes',data:line.per36},{label:'Per 100 on-court possessions',data:line.per100}];
  return <TableScroll><table><caption className="sr-only">Recorded box-score totals and normalized production</caption><thead><tr><th scope="col">Basis</th>{columns.map(([key,label])=><th key={key} scope="col" className="numeric">{label}</th>)}</tr></thead><tbody>{rows.map(row=><tr key={row.label}><th scope="row">{row.label}</th>{columns.map(([key])=><td key={key} className="numeric">{num(row.data[key],row.label==='Totals'?0:1)}</td>)}</tr>)}</tbody></table></TableScroll>;
}
export default async function PlayerStatsPage({params,searchParams}:{params:Promise<{id:string}>;searchParams:Promise<{season?:string;split?:string}>}){
  const {id}=await params,query=await searchParams,selection=new URLSearchParams();
  if(query.season)selection.set('season',query.season);if(query.split)selection.set('split',query.split);
  const stats=await api<PlayerStatsDto>(`/players/${encodeURIComponent(id)}/stats${selection.size?`?${selection}`:''}`),line=stats.line;
  return <>
    <div className="page-heading"><div><p className="eyebrow"><Link href={`/players/${encodeURIComponent(id)}`}>Player profile and attributes</Link></p><h1>{stats.name} · Statistics</h1><p className="subheading">Observed performance from recorded box scores · attribute ratings and potential are on the profile</p></div></div>
    <form method="get" className="season-picker"><label htmlFor="stats-season">Season</label><select className="rounded border border-white/20 bg-bg p-2" id="stats-season" name="season" defaultValue={stats.selectedSeason??'career'}><option value="career">Recorded career</option>{stats.seasons.map(s=><option key={s} value={s}>{seasonName(s)}</option>)}</select><label htmlFor="stats-split">Split</label><select className="rounded border border-white/20 bg-bg p-2" id="stats-split" name="split" defaultValue={stats.split}><option value="REGULAR_SEASON">Regular season</option><option value="PLAYOFFS">Playoffs</option></select><button type="submit" className="rounded bg-white/10 px-4 py-2">View statistics</button></form>
    {line?<>
      <Panel title={line.season==='career'?'Recorded career totals':`${seasonName(line.season)} observed production`} note={`${stats.split==='PLAYOFFS'?'Playoffs':'Regular season'} · teams: ${line.teams.join(', ')}`}>
        <dl className="financial-strip"><div><dt>GP</dt><dd>{line.totals.gp}</dd></div><div><dt>GS</dt><dd>{line.totals.gs}</dd></div><div><dt>Total minutes</dt><dd>{num(line.totals.minutes)}</dd></div><div><dt>MPG</dt><dd>{num(line.totals.gp?line.totals.minutes/line.totals.gp:null)}</dd></div></dl>
        <BoxLine line={line}/>{line.notes.map(note=><p className="panel-note" key={note}>{note}</p>)}
      </Panel>
      <Panel title="Efficiency, opportunity rates and on-court outcomes" note="Estimates are labeled; unavailable denominators and samples are never treated as zero">
        <p className="panel-note">Game-log coverage: {line.coverage.matchedGames} / {line.coverage.recordedGames} appearances. On-court offensive / defensive possessions: {line.coverage.onCourtPossessions??'Unavailable'} / {line.coverage.onCourtOpponentPossessions??'Unavailable'}.</p>
        <TableScroll><table><caption className="sr-only">Advanced metric definitions, evidence and display minimums</caption><thead><tr>{['Metric','Value','Denominator (recorded / estimated)','Display minimum','Definition / evidence'].map(h=><th key={h} scope="col">{h}</th>)}</tr></thead><tbody>{line.metrics.map(m=><tr key={m.key}><th scope="row">{m.label}</th><td className="numeric">{num(m.value)}{m.value!==null&&m.unit==='percent'?'%':''}</td><td className="numeric">{num(m.denominator)}</td><td className="numeric">{m.minimum}</td><td><p>{m.definition}</p>{m.reason&&<p className="cell-detail">{m.reason}</p>}</td></tr>)}</tbody></table></TableScroll>
      </Panel>
    </>:<Panel title="Recorded statistics"><p className="panel-note">Unavailable: no recorded totals or game logs for this selection. Missing history is not a zero-stat season.</p></Panel>}
    <Panel title="Recorded season history" note={`${stats.split==='PLAYOFFS'?'Playoffs':'Regular season'} only · all traded-team stints combined`}><TableScroll><table><caption className="sr-only">Season history and cumulative recorded career scope</caption><thead><tr>{['Season','Teams','GP','GS','MPG','PPG','RPG','APG','Total PTS'].map(h=><th key={h} scope="col">{h}</th>)}</tr></thead><tbody>{stats.history.map(r=><tr key={r.season}><th scope="row"><Link href={`?season=${r.season}&split=${stats.split}`}>{seasonName(r.season as number)}</Link></th><td>{r.teams.join(', ')}</td><td>{r.totals.gp}</td><td>{r.totals.gs}</td><td>{num(r.totals.gp?r.totals.minutes/r.totals.gp:null)}</td><td>{num(r.perGame.pts)}</td><td>{num(r.perGame.reb)}</td><td>{num(r.perGame.ast)}</td><td>{r.totals.pts}</td></tr>)}</tbody></table></TableScroll>{!stats.history.length&&<p className="panel-note">No recorded seasons in this split.</p>}</Panel>
    {!!stats.importedHistory?.length && <Panel title="League seasons before this save" note="Regular-season averages across all teams">
      <TableScroll><table><caption className="sr-only">Imported League regular-season statistics</caption>
        <thead><tr>{['Season','GP','MPG','PPG','RPG','APG','SPG','BPG','FG%','3P%','FT%','Source'].map(label=><th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>{stats.importedHistory.map(row=><tr key={row.season}><th scope="row">{seasonName(row.season)}</th>
          <td className="numeric">{row.games}</td>{[row.mpg,row.ppg,row.rpg,row.apg,row.spg,row.bpg,row.fgPct,row.threePct,row.ftPct].map((value,index)=><td key={index} className="numeric">{num(value)}</td>)}
          <td>{row.provider ? <a href={row.source}>{row.provider} · CC BY 4.0</a> : row.source.startsWith('https://') ? <a href={row.source}>Basketball Reference</a> : row.source}</td></tr>)}</tbody>
      </table></TableScroll>
    </Panel>}
    <aside aria-label="Statistics scope" className="space-y-2 text-xs text-muted">{stats.notes.map(note=><p key={note}>{note}</p>)}</aside>
  </>;
}
