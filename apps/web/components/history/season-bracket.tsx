import type { HistoryArchiveDto } from '@nba/server/api';
import { TeamLine } from '../playoff-series-card';

const columns = [
  ['EAST', 'First Round', 'East · First round'], ['EAST', 'Conference Semifinals', 'East · Semifinals'], ['EAST', 'Conference Finals', 'East · Finals'],
  [null, 'League Finals', 'League Finals'], ['WEST', 'Conference Finals', 'West · Finals'], ['WEST', 'Conference Semifinals', 'West · Semifinals'], ['WEST', 'First Round', 'West · First round'],
] as const;

export function SeasonBracket({ series }: { series: HistoryArchiveDto['bracket'] }) {
  return <div className="panel mt-3"><div className="bracket">{columns.map(([conference, round, label]) => <section key={label} className={`bracket-col bracket-${conference === 'EAST' ? 'east' : conference === 'WEST' ? 'west' : 'finals'}`}>
    <h3>{label}</h3><div className="bracket-stack">{series.filter(s => s.round === round && s.conference === conference).map(s => <ArchivedMatch key={s.id} s={s} />)}</div>
  </section>)}</div>
    {series.some(s => s.round.startsWith('Play-In:')) && <div className="p-4"><h3 className="mb-3 text-xs uppercase tracking-widest text-muted">Play-In Tournament</h3><div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{series.filter(s => s.round.startsWith('Play-In:')).map(s => <div key={s.id}><p className="mb-2 text-xs text-muted">{s.conference} · {s.round}</p><ArchivedMatch s={s} /></div>)}</div></div>}
  </div>;
}

function ArchivedMatch({ s }: { s: HistoryArchiveDto['bracket'][number] }) {
  return <article key={s.id} className={`series-card${s.winner ? ' is-done' : ''}`}>
      {(['high', 'low'] as const).map(side => {
        const name = side === 'high' ? s.highTeam : s.lowTeam, teamId = side === 'high' ? s.highTeamId : s.lowTeamId;
        const wins = side === 'high' ? s.highWins : s.lowWins, seed = side === 'high' ? s.highSeed : s.lowSeed;
        return teamId ? <TeamLine key={side} t={{ teamId, city: '', name, wins, seed }} won={s.winner ? s.winner === name : null} showWins /> : <div key={side} className="series-team"><span className="series-seed">{seed}</span><span>{name}</span><strong>{wins}</strong></div>;
      })}
      <p className="series-summary">{s.highWins}–{s.lowWins}{s.winner ? ` · ${s.winner} advance` : ' · In progress'}</p>
    </article>;
}
