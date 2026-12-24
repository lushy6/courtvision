'use client';

import type { AdvanceProgressDto, AdvanceResultDto } from '@nba/server/api';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, useTransition } from 'react';
import { advanceWithProgress } from '../lib/advance-progress';
import type { AdvanceMode } from '../lib/actions';
import { play } from '../lib/sound';
import { TeamLogo } from './media';

export function LastGameResult({ game, won }: { game: AdvanceResultDto['userGames'][number]; won: boolean | null }) {
  const outcome = won === null ? 'Final' : won ? 'Win' : 'Loss';
  return <Link href={`/games/${encodeURIComponent(game.gameId)}`} className="continue-score"
    aria-label={`${outcome}: ${game.away} ${game.awayScore} at ${game.home} ${game.homeScore}. Open box score.`}>
    <span className={`continue-outcome ${won === null ? '' : won ? 'is-win' : 'is-loss'}`}>{won === null ? 'FT' : won ? 'W' : 'L'}</span>
    <span className="continue-score-team"><TeamLogo id={game.away} size={16} /><span className="team-code">{game.away}</span><b>{game.awayScore}</b></span>
    <span className="continue-score-at" aria-hidden="true">at</span>
    <span className="continue-score-team"><TeamLogo id={game.home} size={16} /><span className="team-code">{game.home}</span><b>{game.homeScore}</b></span>
  </Link>;
}

function AdvanceIcon() {
  return <svg aria-hidden="true" viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M4 10h11m-4-4 4 4-4 4" /></svg>;
}

const OPTIONS: { mode: AdvanceMode; label: string; hint: string }[] = [
  { mode: 'next-game', label: 'To next game', hint: 'Play through your next game' },
  { mode: 'day', label: 'One day', hint: 'Play tonight’s slate' },
  { mode: 'week', label: 'One week', hint: 'Seven days, including a development tick' },
  { mode: 'month', label: 'One month', hint: 'Thirty days' },
  { mode: 'next-event', label: 'To next event', hint: 'Trade deadline, All-Star, Play-In' },
];

/** Header "Continue" control: the primary action advances to the next game; the menu picks a span. */
const shortDate = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

export function WeekAdvanceRecap({ result, teamId }: { result: AdvanceResultDto; teamId: string }) {
  const recap = result.weekRecap;
  if (!recap) return null;
  const planPath = `/teams/${encodeURIComponent(teamId)}/tactics`;
  return <details className="relative text-xs">
    <summary aria-label="Open week simulation recap" className="cursor-pointer whitespace-nowrap">Week recap</summary>
    <section aria-label="Week simulation recap" className="continue-menu max-h-[min(34rem,72vh)] w-[min(23rem,80vw)] space-y-3 overflow-y-auto whitespace-normal p-3!">
      <p className="text-xs text-muted">{shortDate(result.from)} to {shortDate(result.to)} · {result.gamesPlayed} league games</p>
      <div><h3 className="font-semibold">Results</h3>
        {result.userGames.length ? <ul>{result.userGames.map(g => <li key={g.gameId} className="py-1">
          <LastGameResult game={g} won={g.home === teamId ? g.homeScore > g.awayScore : g.awayScore > g.homeScore} />
        </li>)}</ul> : <p className="text-xs text-muted">No team games played.</p>}
      </div>
      <div><h3 className="font-semibold">Injuries</h3>
        {recap.injuries.length ? <ul>{recap.injuries.map(i => <li key={i.id}>
          <Link className="text-xs hover:underline" href={`/games/${encodeURIComponent(i.gameId)}`}>{i.headline}</Link>
        </li>)}</ul> : <p className="text-xs text-muted">No new game injuries.</p>}
      </div>
      <div><h3 className="font-semibold">Rotation</h3>
        {recap.rotation.length || recap.coachChanges.length ? <>
          <ul className="space-y-1 text-xs">
            {recap.rotation.map(p => <li key={p.playerId}>{p.name}: {p.before} → {p.after} target minutes</li>)}
            {recap.coachChanges.map(c => <li key={c.id}>{c.reason}</li>)}
          </ul>
          <div className="flex flex-wrap gap-3 text-xs">
            {!!recap.rotation.length && <Link className="hover:underline" href={`${planPath}#rotation`}>Open rotation</Link>}
            {!!recap.coachChanges.length && <Link className="hover:underline" href={`${planPath}#coach-board-title`}>Open Coach’s Board</Link>}
          </div>
        </> : <p className="text-xs text-muted">No rotation changes.</p>}
      </div>
    </section>
  </details>;
}

export function ContinueButton({ userTeamId, seasonOver, nextEvent }: { userTeamId: string | null; seasonOver: boolean; nextEvent?: { date: string; label: string } | null | undefined }) {
  const router = useRouter();
  const [advancing, setAdvancing] = useState(false);
  const [stoppable, setStoppable] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const pending = advancing || refreshing;
  const [progress, setProgress] = useState<AdvanceProgressDto | null>(null);
  const [stopping, setStopping] = useState(false);
  useEffect(() => { if (!advancing) setStopping(false); }, [advancing]);
  const running = useRef(false);
  const [open, setOpen] = useState(false);
  const [last, setLast] = useState<AdvanceResultDto | { error: string } | null>(null);
  const group = useRef<HTMLDivElement>(null);
  // Close the advance menu on any click outside it, on Esc, or when another menu takes focus.
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => { if (!group.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); setOpen(false); } };
    document.addEventListener('pointerdown', away); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', esc); };
  }, [open]);

  const run = async (mode: AdvanceMode) => {
    if (running.current || refreshing) return;
    running.current = true;
    setOpen(false);
    setProgress(null);
    setStoppable(mode !== 'day'); // one day is a single commit: nothing to stop between days
    setAdvancing(true);
    try {
      const r = await advanceWithProgress(mode, setProgress);
      setLast(r);
      startRefresh(() => router.refresh());
      if ('error' in r) { play('error'); return; }
      const g = r.userGames.at(-1);
      if (g && userTeamId) play((g.home === userTeamId ? g.homeScore > g.awayScore : g.awayScore > g.homeScore) ? 'win' : 'loss');
    } finally {
      running.current = false;
      setAdvancing(false);
    }
  };

  const game = last && 'userGames' in last ? last.userGames.at(-1) : undefined;
  const won = game && userTeamId ? (game.home === userTeamId ? game.homeScore > game.awayScore : game.awayScore > game.homeScore) : null;
  const percent = progress?.targetDays ? Math.min(99, Math.floor(100 * progress.daysCompleted / progress.targetDays)) : undefined;
  const progressLabel = percent !== undefined ? `Sim ${percent}%` : progress?.daysCompleted ? `Sim · ${progress.daysCompleted}d` : 'Simulating…';

  return <div className="continue">
    <div className="continue-result" aria-live="polite">
      {pending ? <span className="muted">Simulating…</span>
        : last && 'error' in last ? <span className="danger">{last.error}</span>
        : last && 'stoppedByUser' in last && last.stoppedByUser ? <span className="muted">Stopped after {last.daysAdvanced} day{last.daysAdvanced === 1 ? '' : 's'} · progress saved</span>
        : last && 'stoppedReason' in last && last.stoppedReason === 'USER_DECISIONS_PENDING' ? <Link href="/inbox" className="warning" title="Review the contract deadline in the Inbox" aria-label="Contract deadline. Open the Inbox.">Contract deadline <span aria-hidden="true">›</span></Link>
        : last && 'stoppedReason' in last && last.stoppedReason === 'REGULAR_SEASON_END' ? <Link href="/playoffs" className="positive">Regular season over · see the postseason field</Link>
        : last && 'stoppedReason' in last && last.stoppedReason === 'SEASON_COMPLETE' ? <Link href="/playoffs" className="positive">Champions crowned · see the bracket</Link>
        : game ? <LastGameResult game={game} won={won} />
        : last && 'gamesPlayed' in last ? <span className="muted">{last.gamesPlayed} games around the league</span>
        : seasonOver ? <span className="muted">Season complete · <Link href="/draft-lottery">Draft lottery</Link></span> : null}
    </div>
    {!pending && userTeamId && last && 'weekRecap' in last && <WeekAdvanceRecap key={last.from} result={last} teamId={userTeamId} />}
    <div ref={group} className="continue-group" data-pending={pending || undefined}
      onBlur={(e) => { if (open && !group.current?.contains(e.relatedTarget as Node | null)) setOpen(false); }}>
      {seasonOver
        // Season over: Continue leads into the offseason hub (lottery, draft, options, free agency, start next season).
        ? <Link href="/offseason" className="continue-main" title="Draft, contracts, free agency, then start the next season">Offseason<AdvanceIcon /></Link>
        : <button type="button" data-sound="advance" className="continue-main" disabled={pending} onClick={() => run(userTeamId ? 'next-game' : 'day')}>
          {pending ? progressLabel : <>Continue<AdvanceIcon /></>}
        </button>}
      {pending && !seasonOver && <div className="continue-progress" role="progressbar" aria-label="Simulation progress" aria-valuenow={percent}
        aria-valuetext={progress?.targetDays ? `${progress.daysCompleted} of ${progress.targetDays} days processed`
          : progress ? `${progress.daysCompleted} days processed` : 'Starting simulation'}>
        <span data-indeterminate={percent === undefined || undefined} style={percent === undefined ? undefined : { width: `${percent}%` }} />
      </div>}
      {advancing && stoppable && !seasonOver && <button type="button" className="continue-stop" disabled={stopping} aria-label="Stop the simulation after the current day"
        onClick={() => { setStopping(true); void fetch('/api/advance/stop', { method: 'POST' }).catch(() => setStopping(false)); }}>{stopping ? 'Stopping…' : 'Stop'}</button>}
      {!seasonOver && <button type="button" className="continue-more" aria-label="Choose how far to advance" aria-expanded={open} disabled={pending} onClick={() => setOpen((v) => !v)}><svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="m4 6 4 4 4-4" /></svg></button>}
      {open && <ul className="continue-menu" role="menu">
        {OPTIONS.filter((o) => userTeamId || o.mode !== 'next-game').map((o) => <li key={o.mode} role="none">
          <button type="button" role="menuitem" data-sound="advance" onClick={() => run(o.mode)}><strong>{o.label}</strong><small>{o.mode === 'next-event' && nextEvent ? `${nextEvent.label} · ${shortDate(nextEvent.date)}` : o.hint}</small></button>
        </li>)}
      </ul>}
    </div>
  </div>;
}
