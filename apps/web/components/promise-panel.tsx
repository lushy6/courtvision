import type { PlayerPromisesDto } from '@nba/server/api';
import { Panel } from './ui';

const STATUS: Record<PlayerPromisesDto[number]['status'], string> = { ACTIVE: 'In progress', KEPT: 'Kept', BROKEN: 'Broken', INTERRUPTED: 'Closed without a verdict' };

/** Plan 2: minutes promises made to this player, read from the saved record. */
export function PromisePanel({ promises }: { promises: PlayerPromisesDto | null }) {
  if (!promises?.length) return null;
  return <Panel title="Promises" note="Minutes promises made in his contracts">
    <ul className="grid gap-3">{promises.map((p) => <li key={p.id} aria-label={`Minutes promise: ${STATUS[p.status]}`}>
      <p><strong>{p.minutes}+ minutes a game</strong> · {p.teamId} · {STATUS[p.status]}{p.resolvedDate ? ` on ${p.resolvedDate}` : ''}</p>
      <p className="muted">Made {p.madeDate}. Window: first {p.windowGames} regular-season games from {p.windowStart}; at least {p.minEligible} counted games for a verdict.</p>
      {p.progress && <p className="muted">{p.progress.gamesPlayed} of {p.windowGames} window games played · {p.progress.countedGames} counted{p.progress.average !== null ? ` · ${p.progress.average} minutes a counted game` : ''}{p.progress.unknownGames ? ` · ${p.progress.unknownGames} without a reconciled record` : ''}.</p>}
      {p.result && <p className="muted">{p.result}</p>}
    </li>)}</ul>
  </Panel>;
}
