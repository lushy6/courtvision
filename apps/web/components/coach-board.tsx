'use client';
import { useEffect, useState, useTransition } from 'react';
import { PlayerPhoto } from './media';
import { CoachPortrait } from './coach-portrait';
import { COVERAGES, HUNTS, SHOTS, TEMPOS } from './game-plan-editor';
import { label } from '../lib/format';
import { SCHEME_GROUPS, SCHEME_LABELS } from '../lib/tactic-options';
import type { GamePlanDto } from '@nba/server/api';
import { saveCoachingControlAction } from '../lib/coaching-actions';
import { applyCoachSuggestionAction } from '../lib/actions';

const coachNote = (note: string) => note
  .replace('Full GM control. Your coach does not overwrite your saved tactics or rotation.', 'You manage tactics and rotations. Your coach keeps your saved choices.')
  .replace('The chosen scheme causes no high-ego philosophy conflict.', 'Your coach is comfortable with this offensive system.')
  .replace('Adaptable: no scheme friction.', 'Your coach can adapt to this offensive system without a penalty.')
  .replace(/Active scheme: (.+)\./, (_, scheme: string) => `Current offense: ${scheme.replaceAll('pnr', 'pick-and-roll').replace(/^./, c => c.toUpperCase())}.`);

const cap = (t: string) => t.replace(/^./, c => c.toUpperCase());
const sentences = (t: string) => t.split(/(?<=\.)\s+/).map(x => x.trim()).filter(Boolean);
/** Structure a coach note as a short label, a headline and supporting points (the stored text is unchanged). */
export function coachNoteParts(raw: string): { label: string | null; lead: string; points: string[] } {
  const note = coachNote(raw);
  const plan = note.match(/^(.+?): (.+) sets the shot mix; (.+) sets the pace\.$/);
  if (plan) return { label: 'Philosophy', lead: `${cap(plan[2]!)} offense · ${plan[3]} pace`, points: [`Head coach ${plan[1]}`] };
  const age = note.match(/^Automatic rotation age preference: (youth trust|veteran bias); (.+)$/);
  if (age) return { label: 'Minutes', lead: age[1] === 'youth trust' ? 'Leans on young players' : 'Leans on veterans', points: sentences(cap(age[2]!)) };
  const rotation = note.match(/^Rotation preference: (\d+) players\. (.+)$/);
  if (rotation) return { label: 'Rotation', lead: `${rotation[1]}-player rotation`, points: sentences(rotation[2]!) };
  if (note.startsWith('PnR hunting')) { const [first, ...rest] = sentences(note.replace('PnR', 'Pick-and-roll')); return { label: 'Tactics', lead: first!, points: rest }; }
  if (note.startsWith('Coach’s Board is read-only')) { const [first, ...rest] = sentences(note); return { label: 'Control', lead: first!, points: rest }; }
  const colon = note.match(/^([A-Z][A-Za-z ’']{2,24}): (.+)$/);
  const [first, ...rest] = sentences(colon ? colon[2]! : note);
  return { label: colon ? colon[1]! : null, lead: first ?? note, points: rest };
}

const labels = { NO_COACH_CONTROL: 'Full GM control', FULL_COACH: 'Coach takes full control', SEMI_COLLABORATIVE: 'Shared control / GM guardrails' } as const;
const locks = ['tempo', 'shotProfile', 'offensiveScheme', 'pnrHuntPolicy', 'pnrCoverageScheme', 'clutch', 'defenseScheme', 'helpPolicy', 'playbook', 'isoHunt', 'transitionPolicy', 'reboundPolicy', 'foulTroublePolicy'] as const;
const lockLabels = { tempo: 'Tempo', shotProfile: 'Shot profile', offensiveScheme: 'Offensive scheme', pnrHuntPolicy: 'Matchup hunting', pnrCoverageScheme: 'PnR coverage', clutch: 'Clutch policies', ...SCHEME_LABELS };
const clutchLocks = { twoForOnePolicy: 'Two-for-one', foulUpThreePolicy: 'Foul up three', atoPrimaryTargetPlayerId: 'After-timeout target' } as const;
type Cadence = NonNullable<NonNullable<GamePlanDto['coachBoard']>['config']['cadence']>;
const CADENCES: Record<Cadence, { label: string; hint: string }> = {
  COACH_DECIDES: { label: 'Coach decides', hint: 'How often depends on how adaptable your coach is.' },
  EVERY_GAME: { label: 'Every game', hint: 'Reacts before each game; frequent changes take getting used to.' },
  WEEKLY: { label: 'Weekly', hint: 'One review a week.' },
  MONTHLY: { label: 'Monthly', hint: 'Slower to react, more settled.' },
  HOLD: { label: 'Hold the plan', hint: 'No scheduled tactical changes.' },
};
export function CoachBoard({ plan }: { plan: GamePlanDto }) {
  const board = plan.coachBoard;
  const [config, setConfig] = useState(board?.config);
  const [pending, start] = useTransition();
  const [message, setMessage] = useState('');
  const [historyId, setHistoryId] = useState('');
  useEffect(() => { setConfig(board?.config); }, [board]);
  if (!board || !config) return null;
  const historyEntry = board.history?.find(entry => entry.id === historyId) ?? board.history?.[0];
  return <section className="panel" aria-labelledby="coach-board-title">
    <div className="coach-board-heading flex flex-wrap items-center justify-between gap-3"><h2 id="coach-board-title">Coach’s Board</h2>{board.coach && <div className="flex items-center gap-3"><CoachPortrait id={board.coach.staffId} name={board.coach.headCoachName} teamId={plan.teamId} headshotUrl={board.coach.headshotUrl} playerId={board.coach.playerId} size={40} /><div><p className="text-sm font-semibold text-fg">{board.coach.headCoachName}</p><p className="text-xs text-muted">{label(board.coach.preferredScheme)}</p></div></div>}</div>
    <div className="coach-board-body">
    {plan.editable && <fieldset className="coach-board-controls" disabled={pending}>
      <legend>Who manages the game plan?</legend>
      <label>Coaching control <select value={config.mode} onChange={e => setConfig({ ...config, mode: e.target.value as typeof config.mode })}>
        {Object.entries(labels).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
      </select></label>
      <label htmlFor="coach-cadence">Adjustment cadence <select id="coach-cadence" aria-describedby="coach-cadence-hint" value={config.cadence ?? 'WEEKLY'} onChange={e => setConfig({ ...config, cadence: e.target.value as Cadence })}>
        {(Object.keys(CADENCES) as Cadence[]).map(value => <option value={value} key={value}>{CADENCES[value].label}</option>)}
      </select></label>
      <p id="coach-cadence-hint" className="text-xs text-muted">{CADENCES[config.cadence ?? 'WEEKLY'].hint}</p>
      {config.mode === 'SEMI_COLLABORATIVE' && <>
        <p>Checked tactics use your settings in the editor below. Your coach controls all unchecked tactics. Save these locks first, then edit the locked settings.</p>
        <div className="coach-lock-grid">{locks.map(key => <label key={key}><input type="checkbox" checked={config.tacticLocks.includes(key)} onChange={e => setConfig({ ...config, tacticLocks: e.target.checked ? [...config.tacticLocks, key] : config.tacticLocks.filter(k => k !== key) })} />{lockLabels[key]}</label>)}</div>
        <p>Or lock individual clutch calls, leaving the other calls to your coach.</p>
        <div className="coach-lock-grid">{(Object.keys(clutchLocks) as (keyof typeof clutchLocks)[]).map(key => <label key={key}><input type="checkbox" disabled={config.tacticLocks.includes('clutch')} checked={config.clutchLocks?.includes(key) ?? false} onChange={e => setConfig({ ...config, clutchLocks: e.target.checked ? [...(config.clutchLocks ?? []), key] : (config.clutchLocks ?? []).filter(k => k !== key) })} />{clutchLocks[key]}</label>)}</div>
        <p>Lock exactly five starters, or none. Minute floors apply only when a player is available. Starter/minute guardrails take precedence over playoff rotation trimming.</p>
        <div className="table-scroll"><table><thead><tr><th>Player</th><th>Lock starter</th><th>Minimum MPG</th></tr></thead><tbody>
          {plan.players.map(p => <tr key={p.playerId}><th scope="row">{p.name}</th><td><input type="checkbox" aria-label={`Lock starter ${p.name}`} checked={config.startingFive.includes(p.playerId)} onChange={e => setConfig({ ...config, startingFive: e.target.checked ? [...config.startingFive, p.playerId] : config.startingFive.filter(id => id !== p.playerId) })} /></td><td><input type="number" min={0} max={42} step={1} aria-label={`Minimum minutes for ${p.name}`} value={config.minimumMinutes[p.playerId] ?? 0} onChange={e => {
            const minimumMinutes = { ...config.minimumMinutes }, value = Number(e.target.value);
            if (value) minimumMinutes[p.playerId] = value; else delete minimumMinutes[p.playerId];
            setConfig({ ...config, minimumMinutes });
          }} /></td></tr>)}
        </tbody></table></div>
      </>}
      <button type="button" className="primary-button" onClick={() => start(async () => { const result = await saveCoachingControlAction(config); setMessage(result.ok ? 'Coaching controls saved. The board now shows your active plan.' : result.error); })}>{pending ? 'Saving…' : 'Save coaching controls'}</button>
      <p role="status">{message}</p>
    </fieldset>}
    <div className="coach-board-columns"><ul className="coach-board-notes">{board.explanations.map(note => { const n = coachNoteParts(note); return <li key={note} className="coach-note">
      {n.label && <span className="coach-note-label">{n.label}</span>}<div><p className="coach-note-lead">{n.lead}</p>{n.points.length > 0 && <ul className="coach-note-points">{n.points.map(pt => <li key={pt}>{pt}</li>)}</ul>}</div></li>; })}</ul>
    <NextGamePlan next={board.nextGamePlan} fullGm={board.config.mode === 'NO_COACH_CONTROL'} />
    {board.adjustments && <CoachAdjustments adjustments={board.adjustments} teamId={plan.teamId} editable={plan.editable} cadence={board.config.cadence} />}</div>
    {!!board.conflicts?.length && <div role="alert">{board.conflicts.map(conflict => <p key={conflict}>{conflict}</p>)}</div>}
    <section aria-label="Coaching decision history" className="rounded-xl border border-white/10 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3"><h3 className="text-sm font-semibold">Coaching history</h3>{historyEntry && <label className="flex items-center gap-2 text-xs text-muted">Game plan<select className="w-auto" value={historyEntry.id} onChange={e => setHistoryId(e.target.value)}>{board.history?.map(entry => <option key={entry.id} value={entry.id}>{entry.date} · {entry.kind === 'PLAYOFF' ? 'Playoff plan' : 'Weekly plan'}</option>)}</select></label>}</div>
      {!historyEntry ? <p className="mt-3 text-sm text-muted">No coaching decisions yet. Your saved game plan is still in place.</p> : <>
        <p className="mt-3 text-sm font-semibold">{historyEntry.coachName}</p>
        <div className="my-3 flex flex-wrap gap-2 text-xs"><span className="badge">{label(historyEntry.tactics.pnrCoverageScheme ?? 'DROP')}</span><span className="badge">Tempo {historyEntry.tactics.tempo.toFixed(2)}×</span></div>
        <div className="table-scroll"><table><caption className="sr-only">Rotation for {historyEntry.date}</caption><thead><tr><th scope="col">Player</th><th scope="col">Role</th><th scope="col" className="numeric">Minutes</th></tr></thead><tbody>{historyEntry.rotation.map(p => <tr key={p.playerId}><th scope="row"><span className="flex items-center gap-2"><PlayerPhoto id={p.playerId} name={p.name} teamId={plan.teamId} size={26} />{p.name}</span></th><td className="text-xs text-muted">{p.starter ? 'Starter' : 'Bench'}</td><td className="numeric tabular-nums">{p.targetMinutes.toFixed(1)}</td></tr>)}</tbody></table></div>
        {historyEntry.conflicts.map(conflict => <p key={conflict} className="mt-2 text-sm warning">{conflict}</p>)}
      </>}
    </section>
    </div>
  </section>;
}

type NextPlan = NonNullable<GamePlanDto['coachBoard']>['nextGamePlan'];
const settingLabel = (setting: string) => (lockLabels as Record<string, string>)[setting] ?? label(setting);
// Name each value as the game plan editor does, so a suggestion can be found there.
const valueLabel = (setting: string, to: string) => {
  const options: Record<string, { value: string | number | boolean; label: string }[]> = { tempo: TEMPOS, shotProfile: SHOTS, pnrHuntPolicy: HUNTS, pnrCoverageScheme: COVERAGES };
  return (options[setting] ?? SCHEME_GROUPS.find(g => g.key === setting)?.options)?.find(o => String(o.value) === to)?.label ?? label(to);
};
/** The one-game overlay for the next opponent. It never replaces the base game plan. */
export function NextGamePlan({ next, fullGm }: { next: NextPlan; fullGm: boolean }) {
  // Full GM control is suggestion-only, whatever the plan says.
  const suggest = fullGm || next?.mode === 'SUGGEST';
  return <section aria-labelledby="next-game-plan-title" className="coach-adjustments">
    <div className="coach-adjustments-heading"><h3 id="next-game-plan-title">Next game plan</h3>
      {next && <p><time dateTime={next.date}>{next.date}</time> vs. {next.opponentTeamId} · {suggest ? 'Suggestion only: nothing changes unless you edit your game plan.' : 'Your coach applies this for one game. Your base plan stays as it is.'}</p>}</div>
    {!next ? <p className="coach-adjustments-empty">No opponent plan for your next game.</p> : <>
      {next.changes.length > 0 ? <ul className="coach-adjustment-list">{next.changes.map(c => <li key={c.setting} className="coach-note">
        <span className="coach-note-label">{settingLabel(c.setting)}</span><div><p className="coach-note-lead">{suggest ? 'Consider' : 'Switching to'}: {valueLabel(c.setting, c.to)}</p><ul className="coach-note-points"><li>{c.reason}</li></ul></div>
      </li>)}</ul> : <p className="coach-adjustments-empty">No changes: play the base game plan.</p>}
      <p className="coach-adjustments-empty">{next.unfamiliarity > 0 ? `Unfamiliarity ${Math.round(next.unfamiliarity * 100)}%: new looks can mean more turnovers and easier opponent shots.` : 'Unfamiliarity 0%: the team knows this plan.'}</p>
    </>}
  </section>;
}

type Adjustments = NonNullable<NonNullable<GamePlanDto['coachBoard']>['adjustments']>;
const KIND: Record<Adjustments['history'][number]['kind'], string> = { APPLY: 'Adjusted', FLIP: 'Changed course', REVERT: 'Reverted', SUGGEST: 'Suggested', ACCEPT_SUGGESTION: 'GM applied', FREEZE: 'Postseason', COACH_CHANGE: 'New coach' };
/** In-season adjustments: what the coach changed and why, or (full GM control) what he recommends. */
export function CoachAdjustments({ adjustments: a, teamId, editable, cadence = 'WEEKLY' }: { adjustments: Adjustments; teamId: string; editable: boolean; cadence?: Cadence | undefined }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState('');
  return <section aria-labelledby="coach-adjustments-title" className="coach-adjustments">
    <div className="coach-adjustments-heading"><h3 id="coach-adjustments-title">Adjustments</h3>
      <p>{a.frozenOn ? `Postseason baseline since ${a.frozenOn}. Series adjustments are made game to game.` : cadence !== 'WEEKLY' ? `${a.mode === 'SUGGEST' ? 'You control the game plan. Your coach only recommends changes.' : 'Your coach adjusts the plan.'} Cadence: ${CADENCES[cadence].label.toLowerCase()}.` : a.mode === 'SUGGEST' ? 'You control the game plan. Your coach reviews it weekly and recommends one change.' : 'Your coach reviews the plan weekly: at most one tactical and one rotation change, each kept at least two weeks unless the roster changes.'}</p></div>
    {a.suggestion && <div className="coach-suggestion" role="status">
      <div><p className="coach-note-label">Coach recommends · {a.suggestion.suggestedOn}</p><p className="coach-note-lead">{a.suggestion.label}: {a.suggestion.change}</p><p className="coach-suggestion-reason">{a.suggestion.reason}</p></div>
      {editable && <button type="button" className="coach-suggestion-apply" disabled={pending} onClick={() => start(async () => { const r = await applyCoachSuggestionAction(teamId); setError('error' in r ? r.error : ''); })}>{pending ? 'Applying…' : 'Apply to my game plan'}</button>}
    </div>}
    {a.active.length > 0 ? <ul className="coach-adjustment-list">{a.active.map(x => <li key={x.lever} className="coach-note">
      <span className="coach-note-label">{x.label}</span><div><p className="coach-note-lead">{x.change}</p><ul className="coach-note-points"><li>{x.reason}</li><li>Since {x.appliedOn} · {x.gamesSince} {x.gamesSince === 1 ? 'game' : 'games'}</li></ul></div>
    </li>)}</ul> : !a.suggestion && <p className="coach-adjustments-empty">{a.mode === 'SUGGEST' ? 'No recommendation this week.' : 'Playing the base game plan: no adjustments in effect.'}</p>}
    {a.history.length > 0 && <details className="coach-adjustment-history"><summary>Adjustment history ({a.history.length})</summary><ol>{a.history.map(h => <li key={`${h.date}:${h.kind}:${h.label}`}>
      <time dateTime={h.date}>{h.date}</time><span className="badge">{KIND[h.kind]}</span><span><strong>{h.label}{h.change ? ` · ${h.change}` : ''}</strong> — {h.reason}</span></li>)}</ol></details>}
    {error && <p role="alert" className="text-sm danger">{error}</p>}
  </section>;
}
