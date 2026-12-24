import Link from 'next/link';
import type { CupDto } from '@nba/server/api';
import { ConferenceBadge, TeamLogo } from './media';

const ROUNDS = [
  ['CUP_QF', 'Quarterfinals'], ['CUP_SF', 'Semifinals'], ['CUP_FINAL', 'Championship'],
] as const;

export function CupBracket({ bracket }: { bracket: CupDto['bracket'] }) {
  return <div className="cup-bracket">{ROUNDS.map(([round, label], index) =>
    <section key={round} className={`cup-bracket-round cup-bracket-round-${index}`} aria-label={label}>
      <h3 className="cup-round-heading"><span className="text-muted">0{index + 1}</span>{label}</h3>
      <div className="cup-round-matches">{bracket.filter(match => match.round === round).map(match =>
        <article key={match.id} className="cup-match">
          <header className="cup-match-header">{match.conference ? <ConferenceBadge conference={match.conference} size={16} /> : <span className="text-ochre">League Cup Final</span>}<span>Wins</span></header>
          {[match.high, match.low].map(team => <Link key={team.teamId} href={`/teams/${encodeURIComponent(team.teamId)}/schedule`}
            className={`cup-match-team${match.winnerTeamId === team.teamId ? ' is-winner' : ''}`}>
            <TeamLogo id={team.teamId} size={28} />
            <span className="cup-match-name" title={team.name}>{team.name}</span>
            {match.winnerTeamId === team.teamId && <span className="cup-advance" aria-label="Advanced">✓</span>}
            <strong className="cup-match-wins">{team.wins}</strong>
          </Link>)}
          <footer className="cup-match-footer">{match.games.length ? match.games.map(game => <Link key={game.id} href={`/games/${encodeURIComponent(game.id)}`}>
            <time dateTime={game.date}>{game.date}</time><span>{game.status === 'FINAL' ? `Final · ${game.homeScore ?? '—'}–${game.awayScore ?? '—'}` : game.status === 'LIVE' ? 'Live' : 'Scheduled'}</span>
          </Link>) : <span>Matchup pending</span>}</footer>
        </article>)}
        {!bracket.some(match => match.round === round) && <div className="cup-match cup-round-pending">Awaiting qualifiers</div>}
      </div>
    </section>)}</div>;
}
