'use client';

import { useEffect, useState, type ReactNode } from 'react';
import type { LiveCoachingComparison, LiveGameStateView, LivePlayerView, LiveTeamView, PlayEvent } from '@nba/engine';
import { CourtViewer, formatClock } from './court-viewer';
import { Panel, TableScroll } from './ui';
import { label } from '../lib/format';
import { SCHEME_GROUPS, schemeTactics, type SchemeTactics } from '../lib/tactic-options';
import { useDialogFocus } from '../lib/use-dialog-focus';

async function liveResponse(response: Response): Promise<{ active?: boolean; gameId?: string; state?: LiveGameStateView; step?: { newEvents: PlayEvent[] }; message?: string }> {
  const data = await response.json().catch(() => null);
  if (!data || typeof data !== 'object') throw new Error('The live game service did not return game data. Try again shortly.');
  return data;
}

export interface LiveGameProps {
  gameId: string;
  userTeamId?: string;
  initialState?: LiveGameStateView;
  onFinished?: () => void;
  /** Same-origin API base (default: the league live game). The All-Star showcase uses /api/all-star/live. */
  apiBase?: string;
  /** The user's coach has full control: live tactics are view-only. */
  fullCoach?: boolean;
}

export function LiveGame({ gameId, userTeamId, initialState, onFinished, apiBase = '/api/live-game', fullCoach = false }: LiveGameProps) {
  const [state, setState] = useState<LiveGameStateView | null>(initialState ?? null);
  const [loading, setLoading] = useState(!initialState);
  const [actionLoading, setActionLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [steppedEvents, setSteppedEvents] = useState<PlayEvent[]>([]);

  // Substitution modal state
  const [subModalOpen, setSubModalOpen] = useState(false);
  const [selectedSubOut, setSelectedSubOut] = useState<string | null>(null);
  const [selectedSubIn, setSelectedSubIn] = useState<string | null>(null);

  // Tactics form state
  const [tempo, setTempo] = useState<number>(1.0);
  const [threePointBias, setThreePointBias] = useState<number>(0.0);
  const [tacticsModalOpen, setTacticsModalOpen] = useState(false);
  const [schemes, setSchemes] = useState<SchemeTactics>(() => schemeTactics({}));

  const fetchSession = async () => {
    try {
      setLoading(true);
      setError(null);
      setSteppedEvents([]);
      const res = await fetch(apiBase, { cache: 'no-store' });
      const data = await liveResponse(res);
      if (!res.ok) { setError(data.message ?? 'Unable to load the live game.'); return; }
      if (data.active && data.state && (!data.gameId || data.gameId === gameId)) {
        setState(data.state);
        setTempo(data.state.home.id === userTeamId ? data.state.home.tactics.tempo : data.state.away.tactics.tempo);
        setThreePointBias(
          data.state.home.id === userTeamId
            ? data.state.home.tactics.threePointBias
            : data.state.away.tactics.threePointBias,
        );
      } else {
        // Start session for this game
        const startRes = await fetch(`${apiBase}/start`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ gameId }),
        });
        const startData = await liveResponse(startRes);
        if (startRes.ok && startData.state) {
          setState(startData.state);
          const uTeam = startData.state.home.id === userTeamId ? startData.state.home : startData.state.away;
          setTempo(uTeam.tactics.tempo);
          setThreePointBias(uTeam.tactics.threePointBias);
        } else {
          setError(startData.message || 'Failed to start live game session');
        }
      }
    } catch (err: any) {
      setError(err.message || 'Failed to connect to game server');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!initialState) {
      fetchSession();
    }
  }, [gameId]);

  const handleStep = async (steps = 1) => {
    if (actionLoading || !state || state.isGameOver) return;
    try {
      setActionLoading(true);
      setError(null);
      const res = await fetch(`${apiBase}/step`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gameId, steps }),
      });
      const data = await liveResponse(res);
      if (res.ok && data.state) {
        setSteppedEvents(data.step?.newEvents ?? []);
        setState(data.state);
      } else {
        setError(data.message || 'Step failed');
      }
    } catch (err: any) {
      setError(err.message || 'Failed to step live game');
    } finally {
      setActionLoading(false);
    }
  };

  const handleTimeout = async () => {
    if (actionLoading || !state || state.isGameOver || !userTeam) return;
    try {
      setActionLoading(true);
      setError(null);
      const res = await fetch(`${apiBase}/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          gameId,
          command: {
            teamId: userTeam.id,
            type: 'TIMEOUT',
            payload: { timeoutType: 'FULL' },
          },
        }),
      });
      const data = await liveResponse(res);
      if (res.ok && data.state) {
        setState(data.state);
      } else {
        setError(data.message || 'Timeout failed');
      }
    } catch (err: any) {
      setError(err.message || 'Failed to call timeout');
    } finally {
      setActionLoading(false);
    }
  };

  const handleSub = async () => {
    if (!selectedSubIn || !selectedSubOut || !userTeam) return;
    try {
      setActionLoading(true);
      setError(null);
      const res = await fetch(`${apiBase}/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          gameId,
          command: {
            teamId: userTeam.id,
            type: 'SUB',
            payload: { subInId: selectedSubIn, subOutId: selectedSubOut },
          },
        }),
      });
      const data = await liveResponse(res);
      if (res.ok && data.state) {
        setState(data.state);
        setSubModalOpen(false);
        setSelectedSubIn(null);
        setSelectedSubOut(null);
      } else {
        setError(data.message || 'Substitution refused');
      }
    } catch (err: any) {
      setError(err.message || 'Failed to make substitution');
    } finally {
      setActionLoading(false);
    }
  };

  const handleTactics = async () => {
    if (!userTeam) return;
    try {
      setActionLoading(true);
      setError(null);
      const res = await fetch(`${apiBase}/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          gameId,
          command: {
            teamId: userTeam.id,
            type: 'SET_TACTIC',
            payload: { tempo, threePointBias, ...schemes },
          },
        }),
      });
      const data = await liveResponse(res);
      if (res.ok && data.state) {
        setState(data.state);
        setTacticsModalOpen(false);
      } else {
        setError(data.message || 'Failed to update tactics');
      }
    } catch (err: any) {
      setError(err.message || 'Failed to update tactics');
    } finally {
      setActionLoading(false);
    }
  };

  const handleCommit = async () => {
    try {
      setActionLoading(true);
      setError(null);
      const res = await fetch(`${apiBase}/commit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gameId }),
      });
      const data = await liveResponse(res);
      if (res.ok) {
        onFinished?.();
        window.location.reload();
      } else {
        setError(data.message || 'Failed to commit game');
      }
    } catch (err: any) {
      setError(err.message || 'Failed to commit game');
    } finally {
      setActionLoading(false);
    }
  };

  const handleAbandon = async () => {
    if (!window.confirm('Are you sure you want to abandon coaching? Progress will be discarded.')) return;
    try {
      setActionLoading(true);
      const res = await fetch(`${apiBase}/abandon`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gameId }),
      });
      if (res.ok) {
        window.location.reload();
      } else {
        setError((await liveResponse(res)).message ?? 'Failed to abandon game');
      }
    } catch (err: any) {
      setError(err.message || 'Failed to abandon game');
    } finally {
      setActionLoading(false);
    }
  };

  if (loading) {
    return (
      <div className="live-game-loading" role="status" aria-live="polite">
        <p>Loading live match session...</p>
      </div>
    );
  }

  if (!state) {
    return (
      <div className="live-game-error" role="alert">
        <p>{error || 'No active game session found.'}</p>
        <button type="button" onClick={fetchSession} className="button primary">
          Retry
        </button>
      </div>
    );
  }

  const userTeam: LiveTeamView =
    userTeamId && state.away.id === userTeamId ? state.away : state.home;
  const oppTeam: LiveTeamView =
    userTeam === state.home ? state.away : state.home;

  return (
    <div className="live-game-wrapper solid-surfaces" role="region" aria-label="Live Game Court and Coaching Controls">
      {/* Error notification banner */}
      {error && (
        <div className="live-game-alert danger" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} className="alert-close" aria-label="Dismiss error">
            ✕
          </button>
        </div>
      )}

      {/* 2D Court Viewer */}
      <CourtViewer
        homeName={state.home.name}
        awayName={state.away.name}
        homeScore={state.home.score}
        awayScore={state.away.score}
        period={state.period}
        clockDs={state.clockDs}
        shotClockDs={state.shotClockDs}
        possessionTeamId={state.possessionTeamId}
        homeTeamId={state.home.id}
        awayTeamId={state.away.id}
        lastShot={state.lastShot}
        lastEvent={state.lastEvent}
      />

      {/* Coaching Action Controls */}
      <div className="live-coach-bar" role="toolbar" aria-label="Coaching actions">
        {!state.isGameOver ? (
          <>
            <button
              type="button"
              onClick={() => void handleStep()}
              disabled={actionLoading}
              className="button primary coach-btn-step"
              aria-label="Step to next dead ball"
            >
              {actionLoading ? 'Simulating...' : 'Next Play / Dead Ball ▶'}
            </button>
            <button type="button" className="button secondary" disabled={actionLoading} onClick={() => void handleStep(8)}>
              Fast forward 8 stops
            </button>

            <button
              type="button"
              onClick={handleTimeout}
              disabled={actionLoading || !state.atDeadBall || userTeam.timeoutsRemaining <= 0}
              className="button secondary"
              aria-label={`Call Timeout (${userTeam.timeoutsRemaining} remaining)`}
            >
              Call Timeout ({userTeam.timeoutsRemaining} left)
            </button>

            <button
              type="button"
              onClick={() => { setError(null); setSubModalOpen(true); }}
              disabled={actionLoading || !state.atDeadBall}
              className="button secondary"
              aria-label="Substitutions"
            >
              Substitutions
            </button>

            <button
              type="button"
              onClick={() => {
                // Start from what the team is running now, so Cancel discards and Apply never resets a setting.
                setTempo(userTeam.tactics.tempo);
                setThreePointBias(userTeam.tactics.threePointBias);
                setSchemes(schemeTactics(userTeam.tactics));
                setError(null);
                setTacticsModalOpen(true);
              }}
              disabled={actionLoading || !state.atDeadBall}
              className="button secondary"
              aria-label="Tactics"
            >
              Tactics ({userTeam.tactics.tempo.toFixed(2)}x tempo)
            </button>

            <button
              type="button"
              onClick={handleAbandon}
              disabled={actionLoading}
              className="button text danger"
              aria-label="Abandon live game"
            >
              Abandon
            </button>
          </>
        ) : (
          <div className="game-over-actions">
            <span className="game-over-label">Game Final!</span>
            <button
              type="button"
              onClick={handleCommit}
              disabled={actionLoading}
              className="button primary commit-btn"
              aria-label="Commit and finalize game"
            >
              {actionLoading ? 'Saving...' : 'Commit & Finalize Game'}
            </button>
          </div>
        )}
      </div>

      <CoachingSnapshot state={state} team={userTeam} opponent={oppTeam} />
      <CoachingPlayByPlay state={state} teamId={userTeam.id} steppedEvents={steppedEvents} />

      {/* Substitution Modal / Drawer */}
      {subModalOpen && (
        <ModalShell labelledBy="sub-modal-title" onClose={() => setSubModalOpen(false)}>
            <h3 id="sub-modal-title">Make Substitution</h3>
            <p className="modal-desc">Select one player to sub out and one eligible bench player to sub in.</p>

            <div className="sub-selection-grid">
              <div>
                <h4>Sub Out (On Court)</h4>
                <div className="sub-player-radios" role="radiogroup" aria-label="Player to sub out">
                  {userTeam.court.map(p => (
                    <label
                      key={p.playerId}
                      className={`sub-player-option ${selectedSubOut === p.playerId ? 'selected' : ''}`}
                    >
                      <input
                        type="radio"
                        name="subOut"
                        value={p.playerId}
                        checked={selectedSubOut === p.playerId}
                        onChange={() => setSelectedSubOut(p.playerId)}
                      />
                      <span>{p.name} ({p.positions.join('/')}) - {p.pf} fouls</span>
                    </label>
                  ))}
                </div>
              </div>

              <div>
                <h4>Sub In (Bench)</h4>
                <div className="sub-player-radios" role="radiogroup" aria-label="Player to sub in">
                  {userTeam.bench.map(p => {
                    const disabled = !p.available || p.fouledOut;
                    return (
                      <label
                        key={p.playerId}
                        className={`sub-player-option ${selectedSubIn === p.playerId ? 'selected' : ''} ${disabled ? 'disabled' : ''}`}
                      >
                        <input
                          type="radio"
                          name="subIn"
                          value={p.playerId}
                          disabled={disabled}
                          checked={selectedSubIn === p.playerId}
                          onChange={() => !disabled && setSelectedSubIn(p.playerId)}
                        />
                        <span>
                          {p.name} ({p.positions.join('/')})
                          {p.fouledOut ? ' [FOULED OUT]' : !p.available ? ' [INJURED]' : ` - Energy: ${p.energy}%`}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>
            </div>

            {error && <p role="alert" className="text-sm danger">{error}</p>}
            <div className="modal-actions">
              <button
                type="button"
                onClick={handleSub}
                disabled={!selectedSubIn || !selectedSubOut || actionLoading}
                className="button primary"
              >
                Confirm Substitution
              </button>
              <button type="button" onClick={() => setSubModalOpen(false)} className="button secondary">
                Cancel
              </button>
            </div>
        </ModalShell>
      )}

      {/* Tactics Modal */}
      {tacticsModalOpen && <LiveTacticsDialog
        tempo={tempo} onTempo={setTempo} threePointBias={threePointBias} onThreePointBias={setThreePointBias}
        schemes={schemes} onSchemes={setSchemes} readOnly={fullCoach} busy={actionLoading} error={error}
        onApply={handleTactics} onClose={() => setTacticsModalOpen(false)} />}
    </div>
  );
}

function CoachingSnapshot({ state, team, opponent }: { state: LiveGameStateView; team: LiveTeamView; opponent: LiveTeamView }) {
  return <Panel title="On-court matchup" note={state.isGameOver ? 'Final lineups' : `${state.possessionTeamId === team.id ? team.name : opponent.name} has possession`}>
    <div className="grid gap-4 px-4 pb-4 lg:grid-cols-2">
      {[team, opponent].map(side => {
        const tactics = schemeTactics(side.tactics);
        const schemeLabel = (key: 'playbook' | 'defenseScheme') =>
          SCHEME_GROUPS.find(group => group.key === key)?.options.find(option => option.value === tactics[key])?.label;
        return <section key={side.id} aria-label={side.name} className="min-w-0">
          <h3 className="font-semibold">{side.name}</h3>
          <p className="mb-2 text-xs text-muted">
            {schemeLabel('playbook')} offense · {schemeLabel('defenseScheme')} defense · {label(side.tactics.pnrCoverageScheme ?? 'DROP')} pick-and-roll coverage
            {' · '}{side.tactics.tempo.toFixed(2)}× pace · {side.periodFouls ?? 0} team fouls this period
          </p>
          <details className="mb-2 text-xs text-muted">
            <summary className="cursor-pointer">Other active tactics</summary>
            <dl className="grid grid-cols-2 gap-1 py-1">
              <dt>Three-point bias</dt><dd>{(side.tactics.threePointBias * 100).toFixed(0)} pp</dd>
              <dt>Pick-and-roll target</dt><dd>{label(side.tactics.pnrHuntPolicy ?? 'NONE')}</dd>
              {SCHEME_GROUPS.filter(group => group.key !== 'playbook' && group.key !== 'defenseScheme').map(group => (
                <div key={group.key} className="col-span-2 grid grid-cols-2">
                  <dt>{group.label}</dt><dd>{group.options.find(option => option.value === tactics[group.key])?.label}</dd>
                </div>
              ))}
            </dl>
          </details>
          <TableScroll><table className="text-xs">
            <caption className="sr-only">{side.name} on-court players</caption>
            <thead><tr><th scope="col">Player</th><th scope="col">Energy</th><th scope="col">Fouls</th><th scope="col">Points</th></tr></thead>
            <tbody>{side.court.map(p => <tr key={p.playerId}>
              <th scope="row">{p.name} <small className="text-muted">{p.positions.join('/')}</small></th>
              <td className={p.energy <= 65 ? 'text-ochre' : ''}>{p.energy}%</td>
              <td className={p.inFoulTrouble ? 'text-ochre' : ''}>{p.pf}{p.inFoulTrouble && <span className="sr-only">, foul trouble</span>}</td>
              <td>{p.pts}</td>
            </tr>)}</tbody>
          </table></TableScroll>
        </section>;
      })}
    </div>
  </Panel>;
}

function CoachingPlayByPlay({ state, teamId, steppedEvents }: { state: LiveGameStateView; teamId: string; steppedEvents: PlayEvent[] }) {
  const comparisons = (state.coachingComparisons ?? []).filter(c => c.marker.teamId === teamId);
  const current = comparisons.at(-1);
  const events = new Map([...steppedEvents, ...state.recentEvents].map(event => [event.index, event]));
  const latest = [...events.values()].sort((a, b) => a.index - b.index).slice(-12);
  if (current && !latest.some(event => event.index === current.marker.index)) latest.unshift(current.marker);
  const score = (value: { home: number; away: number }) => state.home.id === teamId
    ? `${value.home} scored, ${value.away} allowed` : `${value.away} scored, ${value.home} allowed`;
  const summarize = (c: LiveCoachingComparison) => {
    const after = score(c.after);
    if (c.possessions >= c.targetPossessions) {
      const past = c.before ? `Previous ${c.targetPossessions}: ${score(c.before)}.` : 'The game had too few earlier possessions for comparison.';
      return `First ${c.targetPossessions} possessions after the change: ${after}. ${past}`;
    }
    if (c.superseded) return `Another adjustment followed after ${c.possessions} possessions. Too few to compare · ${after}.`;
    if (state.isGameOver) return `Only ${c.possessions} possessions completed before the final horn. Too few to compare · ${after}.`;
    return `Need ${c.targetPossessions} completed possessions to compare. ${c.possessions} completed · ${after}.`;
  };
  return <section className="panel mt-4" aria-label="Live play-by-play">
    <div className="panel-heading"><h2>Play-by-play</h2></div>
    <ol className="divide-y divide-line px-4 pb-3 text-xs">{latest.map(event => {
      const comparison = comparisons.find(c => c.marker.index === event.index);
      return <li key={event.index} className="py-1.5">
        <span className="mr-3 text-muted">Q{event.period} · {formatClock(event.clockDs)}</span>
        {event.type === 'TACTIC_CHANGE' && <strong className="mr-2 text-ochre">Adjustment</strong>}
        {event.description}
        {event.tactics && <span className="ml-2 text-muted">{event.tactics.tempo.toFixed(2)}× pace</span>}
        {comparison && <p className="mt-1 text-soft">{summarize(comparison)}</p>}
      </li>;
    })}</ol>
  </section>;
}

function ModalShell({ labelledBy, onClose, children }: { labelledBy: string; onClose: () => void; children: ReactNode }) {
  const { ref, onKeyDown } = useDialogFocus(onClose);
  return <div className="modal-backdrop enter-fade" role="dialog" aria-modal="true" aria-labelledby={labelledBy} onKeyDown={onKeyDown}>
    <div className="modal-card enter-pop" ref={ref} tabIndex={-1}>{children}</div>
  </div>;
}

export interface LiveTacticsDialogProps {
  tempo: number; onTempo: (v: number) => void;
  threePointBias: number; onThreePointBias: (v: number) => void;
  schemes: SchemeTactics; onSchemes: (v: SchemeTactics) => void;
  readOnly: boolean; busy: boolean; error: string | null;
  onApply: () => void; onClose: () => void;
}

export function LiveTacticsDialog({ tempo, onTempo, threePointBias, onThreePointBias, schemes, onSchemes, readOnly, busy, error, onApply, onClose }: LiveTacticsDialogProps) {
  return (
    <ModalShell labelledBy="tactics-modal-title" onClose={onClose}>
        <h3 id="tactics-modal-title">{readOnly ? 'Live Tactics' : 'Adjust Live Tactics'}</h3>
        {readOnly && <p className="modal-desc">Your coach has full control, so tactics are view-only. Substitutions and timeouts are still yours. Change this on the Coach’s Board.</p>}
        <fieldset disabled={readOnly} className="m-0 min-w-0 border-0 p-0">
          <legend className="sr-only">Tactics</legend>
          <div className="tactic-slider-group">
            <label htmlFor="tempo-range">
              Pace / Tempo: <strong>{tempo.toFixed(2)}x</strong>
              <span className="tactic-hint">
                {tempo < 0.95 ? ' (Slow / Half-court)' : tempo > 1.05 ? ' (Fast / Run & Gun)' : ' (Standard Pace)'}
              </span>
            </label>
            <input
              id="tempo-range"
              type="range"
              min="0.85"
              max="1.15"
              step="0.01"
              value={tempo}
              onChange={e => onTempo(parseFloat(e.target.value))}
            />
          </div>

          <div className="tactic-slider-group">
            <label htmlFor="bias-range">
              Three-Point Bias: <strong>{(threePointBias > 0 ? '+' : '') + threePointBias.toFixed(2)}</strong>
              <span className="tactic-hint">
                {threePointBias < -0.05
                  ? ' (Attack Interior / Rim)'
                  : threePointBias > 0.05
                    ? ' (More Perimeter Threes)'
                    : ' (Balanced Tendency)'}
              </span>
            </label>
            <input
              id="bias-range"
              type="range"
              min="-0.20"
              max="0.20"
              step="0.01"
              value={threePointBias}
              onChange={e => onThreePointBias(parseFloat(e.target.value))}
            />
          </div>

          <LiveSchemeFields value={schemes} onChange={onSchemes} />
        </fieldset>
        {error && <p role="alert" className="text-sm danger">{error}</p>}

        <div className="modal-actions">
          <button type="button" onClick={onApply} disabled={busy || readOnly} className="button primary">
            Apply Tactics
          </button>
          <button type="button" onClick={onClose} className="button secondary">
            {readOnly ? 'Close' : 'Cancel'}
          </button>
        </div>
    </ModalShell>
  );
}

export function LiveSchemeFields({ value, onChange }: { value: SchemeTactics; onChange: (next: SchemeTactics) => void }) {
  return <>{SCHEME_GROUPS.map(g => <div key={g.key} className="tactic-slider-group">
    <label htmlFor={`live-${g.key}`}>{g.label}</label>
    <select id={`live-${g.key}`} className="w-full" aria-describedby={`live-${g.key}-hint`} value={String(value[g.key])}
      onChange={e => onChange({ ...value, [g.key]: g.options.find(o => String(o.value) === e.target.value)!.value })}>
      {g.options.map(o => <option key={String(o.value)} value={String(o.value)}>{o.label}</option>)}
    </select>
    <span id={`live-${g.key}-hint`} className="tactic-hint">{g.options.find(o => o.value === value[g.key])?.hint}</span>
  </div>)}</>;
}
