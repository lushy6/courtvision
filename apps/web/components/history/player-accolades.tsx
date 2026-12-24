import type { PlayerAccoladesDto } from '@nba/server/api';
import Link from 'next/link';
import { tryApi } from '../../lib/api';
import { TrophyArt } from '../trophy-art';

export async function PlayerAccolades({ playerId, history: supplied }: { playerId: string; history?: PlayerAccoladesDto | null }) {
  const history = supplied === undefined ? await tryApi<PlayerAccoladesDto>(`/history/players/${encodeURIComponent(playerId)}`) : supplied;
  if (!history) return <section className="panel" aria-label="Accolades and awards"><div className="panel-heading"><h2>Accolades &amp; Awards</h2></div><p className="panel-note">Award history is currently unavailable.</p></section>;
  const number = (n: number | null) => n === null ? 'Unavailable' : n.toFixed(1);
  return <section className="panel" aria-label="Accolades and awards">
    <div className="panel-heading"><h2>Accolades &amp; Awards</h2><p>Recorded honors</p></div>
    <p className="px-4 pt-3 text-sm text-muted">Draft: {history.pedigree?.label ?? 'Draft history unavailable'}</p>
    <div className="grid grid-cols-2 gap-3 p-4 lg:grid-cols-3">{history.trophies.map(t => <div key={t.label} className="rounded-lg border border-white/10 bg-white/[.03] p-3">
      {(t.label === 'League Cup champion' || t.label === 'League Cup MVP') && <TrophyArt award={t.label === 'League Cup champion' ? 'CUP' : 'CUP_MVP'} size={48} muted={!t.count} />}
      {(t.label === 'Eastern Conference Finals MVP' || t.label === 'Western Conference Finals MVP') && <TrophyArt award={t.label === 'Eastern Conference Finals MVP' ? 'ECF_MVP' : 'WCF_MVP'} size={48} muted={!t.count} />}
      <p className="text-xl font-semibold tabular-nums">{t.count === null ? 'Unavailable' : `${t.count}×`}</p><p className="mt-1 text-xs text-muted">{t.label}</p>
    </div>)}</div>
    <div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-left text-sm tabular-nums">
      <caption className="px-4 py-2 text-left text-sm text-muted">Career seasons · recorded regular-season averages</caption>
      <thead><tr>{['Season', 'GP', 'PTS', 'REB', 'AST', 'Stats source', 'Award tags'].map(h => <th key={h} scope="col" className="px-4 py-2">{h}</th>)}</tr></thead>
      <tbody>{history.seasons.map(s => <tr key={s.season} className="border-t border-white/10">
        <th scope="row" className="px-4 py-3"><Link href={`/history?season=${s.season}`}>{s.season}–{String(s.season + 1).slice(-2)}</Link></th>
        <td className="px-4 py-3">{s.games ?? 'Unavailable'}</td><td className="px-4 py-3">{number(s.ppg)}</td><td className="px-4 py-3">{number(s.rpg)}</td><td className="px-4 py-3">{number(s.apg)}</td>
        <td className="px-4 py-3">{s.statsSource === 'IMPORTED' ? 'League history' : s.statsSource === 'SIMULATED' ? 'Franchise' : 'Unavailable'}</td>
        <td className="px-4 py-3">{s.awards.length ? <ul className="flex flex-wrap gap-2">{s.awards.map(a => <li key={`${a.type}-${a.provenance}`} className="rounded border border-white/15 px-2 py-1 text-xs">{a.label} · {a.provenance === 'IMPORTED' ? 'Imported' : a.provenance === 'STORED' ? 'Stored' : 'Simulated'}</li>)}</ul> : 'None recorded'}</td>
      </tr>)}</tbody>
    </table></div>
    {!history.seasons.length && <p className="panel-note">No season statistics or recognized awards are recorded.</p>}
    <p className="panel-note">{history.coverage}</p>
  </section>;
}
