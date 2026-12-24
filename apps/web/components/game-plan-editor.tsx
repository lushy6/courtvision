'use client';

import type { GamePlanDto, GamePlanPlayerDto } from '@nba/server/api';
import { OFFENSIVE_SYSTEMS } from '@nba/schema/enums';
import Link from 'next/link';
import { useEffect, useMemo, useState, useTransition } from 'react';
import { saveGamePlanAction } from '../lib/actions';
import { injuryLabel } from '../lib/labels';
import { EXPOSURE_NOTE, SCHEME_GROUPS, schemeTactics, type SchemeKey } from '../lib/tactic-options';
import { PlayerPhoto } from './media';
import { Ovr } from './ui';

type Role = GamePlanPlayerDto['role'];
type Row = GamePlanPlayerDto;
type Tempo = GamePlanDto['tactics']['tempo'];
type Hunt = NonNullable<GamePlanDto['tactics']['pnrHuntPolicy']>;
type Coverage = NonNullable<GamePlanDto['tactics']['pnrCoverageScheme']>;
type Clutch = NonNullable<GamePlanDto['tactics']['clutch']>;
type FoulPolicy = 'ALWAYS' | 'NEVER' | 'UNDER_7_SEC_NO_TIMEOUTS';
/** Segmented value for a hybrid policy: the coach's call, or a locked user value. */
type TwoForOneChoice = 'AUTO' | 'YES' | 'NO';
type FoulChoice = 'AUTO' | FoulPolicy;

export const TEMPOS: { value: Tempo; label: string; hint: string }[] = [
  { value: 'VERY_SLOW', label: 'Grind', hint: 'Milk the clock, fewest possessions' },
  { value: 'SLOW', label: 'Deliberate', hint: 'Half-court first' },
  { value: 'NORMAL', label: 'Balanced', hint: 'League-average pace' },
  { value: 'FAST', label: 'Push', hint: 'Run off misses' },
  { value: 'VERY_FAST', label: 'Seven seconds', hint: 'Fastest pace; tires players sooner' },
];
export const SHOTS: { value: number; label: string; hint: string }[] = [
  { value: -2, label: 'Paint first', hint: 'Attack the rim, few threes' },
  { value: -1, label: 'Inside lean', hint: 'Drive before you kick' },
  { value: 0, label: 'Balanced', hint: 'Take what the defense gives' },
  { value: 1, label: 'Perimeter lean', hint: 'Spacing and spot-ups' },
  { value: 2, label: 'Let it fly', hint: 'Threes whenever open' },
];
export const HUNTS: { value: Hunt; label: string; hint: string }[] = [
  { value: 'NONE', label: 'No hunting', hint: 'Run the action for whoever guards the ball' },
  { value: 'WEAKEST_PERIMETER_DEFENDER', label: 'Weak defender', hint: 'Screen to pull their worst perimeter defender onto the ball' },
  { value: 'SLOW_FOOTED_BIG', label: 'Slow big', hint: 'Drag a slow-footed big into space' },
  { value: 'PLAYER_IN_FOUL_TROUBLE', label: 'Foul trouble', hint: 'Attack whoever has 3+ fouls' },
];
export const COVERAGES: { value: Coverage; label: string; hint: string }[] = [
  { value: 'DROP', label: 'Drop', hint: 'Big sags to protect the rim; concedes pull-ups' },
  { value: 'SWITCH_ALL', label: 'Switch', hint: 'Swap matchups; risks size mismatches, more legwork' },
  { value: 'BLITZ_AND_RECOVER', label: 'Blitz', hint: 'Trap the ball: more turnovers, open rollers and corners, tiring' },
  { value: 'ICE_SIDE_PNR', label: 'Ice', hint: 'Push side screens to the baseline, away from the rim' },
  { value: 'HIGH_HEDGE', label: 'High hedge', hint: 'Meet the ball above the screen; moderate pressure, recovery gaps and fatigue' },
];
const TWO_FOR_ONE: { value: Exclude<TwoForOneChoice, 'AUTO'>; label: string; hint: string }[] = [
  { value: 'YES', label: 'Go for it', hint: 'Shoot early to steal an extra possession' },
  { value: 'NO', label: 'Play it out', hint: 'Run normal offense' },
];
const FOULS: { value: FoulPolicy; label: string; hint: string }[] = [
  { value: 'ALWAYS', label: 'Always', hint: 'Foul before a tying three can go up' },
  { value: 'UNDER_7_SEC_NO_TIMEOUTS', label: 'Under 7s', hint: 'Only inside 7 seconds when they have no timeouts' },
  { value: 'NEVER', label: 'Never', hint: 'Defend straight up' },
];
const COACH_FOUL: Record<FoulPolicy, string> = { ALWAYS: 'Your coach always fouls', UNDER_7_SEC_NO_TIMEOUTS: 'Your coach fouls under 7s', NEVER: 'Your coach defends' };
const ROLE_LABEL: Record<Role, string> = { STARTER: 'Starter', ROTATION: 'Bench', DNP_CD: 'Out of rotation' };

export function GamePlanEditor({ plan }: { plan: GamePlanDto }) {
  const [rows, setRows] = useState<Row[]>(plan.players);
  const [tempo, setTempo] = useState<Tempo>(plan.tactics.tempo);
  const [shot, setShot] = useState(plan.tactics.shotProfile);
  const [offensiveScheme, setOffensiveScheme] = useState(plan.tactics.offensiveScheme ?? null);
  const [hunt, setHunt] = useState<Hunt>(plan.tactics.pnrHuntPolicy ?? 'NONE');
  const [coverage, setCoverage] = useState<Coverage>(plan.tactics.pnrCoverageScheme ?? 'DROP');
  const [clutch, setClutch] = useState<Clutch>(plan.tactics.clutch ?? {});
  const [schemes, setSchemes] = useState(() => schemeTactics(plan.tactics));
  const [message, setMessage] = useState<{ tone: 'positive' | 'danger'; text: string } | null>(null);
  const [pending, start] = useTransition();
  const mode = plan.coachBoard?.config.mode ?? 'NO_COACH_CONTROL';
  const ro = !plan.editable || mode === 'FULL_COACH';
  const rotationReadOnly = ro || mode === 'SEMI_COLLABORATIVE';
  const tacticReadOnly = (key: 'tempo' | 'shotProfile' | 'offensiveScheme' | 'pnrHuntPolicy' | 'pnrCoverageScheme' | 'clutch' | SchemeKey) => ro || (mode === 'SEMI_COLLABORATIVE' && !plan.coachBoard?.config.tacticLocks.includes(key));
  const clutchReadOnly = (key: keyof Clutch) => ro || (mode === 'SEMI_COLLABORATIVE' && !plan.coachBoard?.config.tacticLocks.includes('clutch') && !plan.coachBoard?.config.clutchLocks?.includes(key));

  // Server data changed (saved, or a new day with new injuries): reset the form to it, keep the message.
  useEffect(() => {
    setRows(plan.players);
    setTempo(plan.tactics.tempo);
    setShot(plan.tactics.shotProfile);
    setOffensiveScheme(plan.tactics.offensiveScheme ?? null);
    setHunt(plan.tactics.pnrHuntPolicy ?? 'NONE');
    setCoverage(plan.tactics.pnrCoverageScheme ?? 'DROP');
    setClutch(plan.tactics.clutch ?? {});
    setSchemes(schemeTactics(plan.tactics));
  }, [plan]);

  const total = useMemo(() => rows.reduce((s, r) => s + r.targetMinutes, 0), [rows]);
  const starters = rows.filter((r) => r.role === 'STARTER').length;
  const rotationChanged = JSON.stringify(rows.map((r) => [r.playerId, r.role, r.targetMinutes])) !== JSON.stringify(plan.players.map((r) => [r.playerId, r.role, r.targetMinutes]));
  const tacticsChanged = tempo !== plan.tactics.tempo || shot !== plan.tactics.shotProfile
    || offensiveScheme !== (plan.tactics.offensiveScheme ?? null)
    || hunt !== (plan.tactics.pnrHuntPolicy ?? 'NONE') || coverage !== (plan.tactics.pnrCoverageScheme ?? 'DROP')
    || JSON.stringify(clutch) !== JSON.stringify(plan.tactics.clutch ?? {})
    || JSON.stringify(schemes) !== JSON.stringify(schemeTactics(plan.tactics));

  const coach = plan.coachClutch;
  const twoForOne: TwoForOneChoice = clutch.twoForOnePolicy?.mode === 'USER_LOCKED' ? (clutch.twoForOnePolicy.value ? 'YES' : 'NO') : 'AUTO';
  const foul: FoulChoice = clutch.foulUpThreePolicy?.mode === 'USER_LOCKED' ? clutch.foulUpThreePolicy.value : 'AUTO';
  const ato = clutch.atoPrimaryTargetPlayerId;
  const atoValue = ato?.mode === 'USER_LOCKED' ? (ato.value === 'BEST_CLUTCH_SCORER' ? 'best' : `player:${ato.value}`) : 'coach';
  const atoPlayer = ato?.mode === 'USER_LOCKED' ? rows.find((r) => r.playerId === ato.value) : undefined;
  const atoMissing = ato?.mode === 'USER_LOCKED' && ato.value !== 'BEST_CLUTCH_SCORER' && !atoPlayer;
  const setTwoForOne = (c: TwoForOneChoice) => setClutch((k) => ({ ...k, twoForOnePolicy: c === 'AUTO' ? { mode: 'AUTO_COACH' } : { mode: 'USER_LOCKED', value: c === 'YES' } }));
  const setFoul = (c: FoulChoice) => setClutch((k) => ({ ...k, foulUpThreePolicy: c === 'AUTO' ? { mode: 'AUTO_COACH' } : { mode: 'USER_LOCKED', value: c } }));
  const setAto = (v: string) => setClutch((k) => ({ ...k, atoPrimaryTargetPlayerId: v === 'coach' ? { mode: 'AUTO_COACH' }
    : { mode: 'USER_LOCKED', value: v === 'best' ? 'BEST_CLUTCH_SCORER' : v.slice('player:'.length) } }));
  const problems = [
    starters !== 5 && `Pick exactly five starters (${starters} selected).`,
    Math.abs(total - 240) > 1 && `Minutes must add up to 240 (now ${Math.round(total)}).`,
    rows.some((r) => r.role === 'STARTER' && r.targetMinutes < 10) && 'Starters need at least 10 minutes.',
  ].filter((p): p is string => Boolean(p));

  const update = (id: string, patch: Partial<Row>) => setRows((rs) => rs.map((r) => {
    if (r.playerId !== id) return r;
    const next = { ...r, ...patch };
    if (patch.role === 'DNP_CD') next.targetMinutes = 0;
    if (patch.role && patch.role !== 'DNP_CD' && next.targetMinutes === 0) next.targetMinutes = patch.role === 'STARTER' ? 28 : 12;
    if (patch.targetMinutes !== undefined && patch.targetMinutes > 0 && next.role === 'DNP_CD') next.role = 'ROTATION';
    if (patch.targetMinutes === 0 && next.role === 'ROTATION') next.role = 'DNP_CD';
    return next;
  }));

  /** Scale everyone who has minutes so the total is 240, keeping the cap and whole minutes. */
  const balance = () => setRows((rs) => {
    const sum = rs.reduce((s, r) => s + r.targetMinutes, 0);
    if (!sum) return rs;
    const scaled = rs.map((r) => ({ ...r, targetMinutes: Math.min(42, Math.round((r.targetMinutes * 240) / sum)) }));
    let diff = 240 - scaled.reduce((s, r) => s + r.targetMinutes, 0);
    const order = [...scaled].filter((r) => r.targetMinutes > 0).sort((a, b) => b.targetMinutes - a.targetMinutes);
    for (let i = 0; diff !== 0 && order.length && i < 500; i++) {
      const r = order[i % order.length]!;
      const step = diff > 0 ? 1 : -1;
      if (r.targetMinutes + step >= 1 && r.targetMinutes + step <= 42) { r.targetMinutes += step; diff -= step; }
    }
    return scaled;
  });

  const save = () => start(async () => {
    const body: { tactics?: unknown; rotation?: unknown } = {};
    if (tacticsChanged) body.tactics = { tempo, shotProfile: shot, offensiveScheme, pnrHuntPolicy: hunt, pnrCoverageScheme: coverage, clutch, ...schemes };
    if (rotationChanged || (plan.auto && !tacticsChanged && mode === 'NO_COACH_CONTROL')) body.rotation = rows.map((r) => ({ playerId: r.playerId, role: r.role, targetMinutes: r.targetMinutes }));
    const res = await saveGamePlanAction(plan.teamId, body);
    setMessage('error' in res ? { tone: 'danger', text: res.error } : { tone: 'positive', text: 'Game plan saved. It applies from the next game.' });
  });
  const reset = () => start(async () => {
    const res = await saveGamePlanAction(plan.teamId, { rotation: null });
    setMessage('error' in res ? { tone: 'danger', text: res.error } : { tone: 'positive', text: 'The coaching staff will set the rotation.' });
  });

  const s = plan.teamStats;
  return <div className="game-plan">
    <section className="panel">
      <div className="panel-heading"><h2>Team tactics</h2><p>{s.pace !== null ? `Season: ${s.pace} pace · ${(100 * (s.threeRate ?? 0)).toFixed(1)}% of shots from three · ${s.ortg} ORtg / ${s.drtg} DRtg` : 'No games played yet'}</p></div>
      <div className="tactic-groups">
        <div className="tactic-scheme"><label htmlFor="offensive-scheme">Offensive scheme</label>
        <select id="offensive-scheme" value={offensiveScheme ?? ''} disabled={tacticReadOnly('offensiveScheme')} onChange={e => setOffensiveScheme(e.target.value ? e.target.value as NonNullable<typeof offensiveScheme> : null)}>
          <option value="">Follow the coach’s philosophy</option>
          {OFFENSIVE_SYSTEMS.map(scheme => <option key={scheme} value={scheme}>{scheme.replaceAll('_', ' ').toLowerCase()}</option>)}
        </select>
        <p>Choose your team’s offense. A coach with a strong preference may provide a smaller staff bonus outside their preferred system. Coaches with the Adaptable trait avoid this penalty.</p></div>
        <fieldset className="segmented" disabled={tacticReadOnly('tempo')}><legend>Tempo</legend>
          {TEMPOS.map((t) => <label key={t.value} className={tempo === t.value ? 'on' : undefined} title={t.hint}>
            <input type="radio" name="tempo" value={t.value} checked={tempo === t.value} onChange={() => setTempo(t.value)} /><strong>{t.label}</strong><small>{t.hint}</small>
          </label>)}
        </fieldset>
        <fieldset className="segmented" disabled={tacticReadOnly('shotProfile')}><legend>Shot profile</legend>
          {SHOTS.map((t) => <label key={t.value} className={shot === t.value ? 'on' : undefined} title={t.hint}>
            <input type="radio" name="shot" value={t.value} checked={shot === t.value} onChange={() => setShot(t.value)} /><strong>{t.label}</strong><small>{t.hint}</small>
          </label>)}
        </fieldset>
      </div>
    </section>

    <section className="panel">
      <div className="panel-heading"><h2>Pick-and-roll</h2><p>Who you attack with your screens, and how you defend theirs</p></div>
      <div className="tactic-groups">
        <fieldset className="segmented four" disabled={tacticReadOnly('pnrHuntPolicy')}><legend>On offense: hunt a matchup</legend>
          {HUNTS.map((t) => <label key={t.value} className={hunt === t.value ? 'on' : undefined} title={t.hint}>
            <input type="radio" name="hunt" value={t.value} checked={hunt === t.value} onChange={() => setHunt(t.value)} /><strong>{t.label}</strong><small>{t.hint}</small>
          </label>)}
        </fieldset>
        <fieldset className="segmented four" disabled={tacticReadOnly('pnrCoverageScheme')}><legend>On defense: coverage</legend>
          {COVERAGES.map((t) => <label key={t.value} className={coverage === t.value ? 'on' : undefined} title={t.hint}>
            <input type="radio" name="coverage" value={t.value} checked={coverage === t.value} onChange={() => setCoverage(t.value)} /><strong>{t.label}</strong><small>{t.hint}</small>
          </label>)}
        </fieldset>
      </div>
      {hunt !== 'NONE' && <p className="tactic-note muted">Hunting spends 2–3 extra seconds of shot clock setting up the switch.</p>}
    </section>

    <section className="panel">
      <div className="panel-heading"><h2>Schemes and playbook</h2><p>What you run on offense and how your defense is built</p></div>
      <div className="tactic-groups">
        {SCHEME_GROUPS.map((g) => <fieldset key={g.key} className={`segmented${g.options.length === 3 ? ' three' : g.options.length === 5 ? '' : ' four'}`} disabled={tacticReadOnly(g.key)}><legend>{g.label}</legend>
          {g.options.map((t) => <label key={String(t.value)} className={schemes[g.key] === t.value ? 'on' : undefined} title={t.hint}>
            <input type="radio" name={g.key} value={String(t.value)} checked={schemes[g.key] === t.value} onChange={() => setSchemes((s) => ({ ...s, [g.key]: t.value }))} /><strong>{t.label}</strong><small>{t.hint}</small>
          </label>)}
        </fieldset>)}
      </div>
      <p className="tactic-note muted">{EXPOSURE_NOTE}</p>
    </section>

    <section className="panel">
      <div className="panel-heading"><h2>Clutch time</h2><p>Late fourth quarter and overtime · “Coach decides” follows your head coach</p></div>
      <div className="tactic-groups">
        <fieldset className="segmented three" disabled={clutchReadOnly('twoForOnePolicy')}><legend>Two-for-one (29–37 seconds left in a period)</legend>
          <label className={twoForOne === 'AUTO' ? 'on' : undefined}>
            <input type="radio" name="two-for-one" value="AUTO" checked={twoForOne === 'AUTO'} onChange={() => setTwoForOne('AUTO')} /><strong>Coach decides</strong><small>{coach.twoForOne ? 'Your coach goes for it' : 'Your coach plays it out'}</small>
          </label>
          {TWO_FOR_ONE.map((t) => <label key={t.value} className={twoForOne === t.value ? 'on' : undefined} title={t.hint}>
            <input type="radio" name="two-for-one" value={t.value} checked={twoForOne === t.value} onChange={() => setTwoForOne(t.value)} /><strong>{t.label}</strong><small>{t.hint}</small>
          </label>)}
        </fieldset>
        <fieldset className="segmented four" disabled={clutchReadOnly('foulUpThreePolicy')}><legend>Up three in the final seconds: foul?</legend>
          <label className={foul === 'AUTO' ? 'on' : undefined}>
            <input type="radio" name="foul-up-three" value="AUTO" checked={foul === 'AUTO'} onChange={() => setFoul('AUTO')} /><strong>Coach decides</strong><small>{COACH_FOUL[coach.foulUpThree ?? 'NEVER']}</small>
          </label>
          {FOULS.map((t) => <label key={t.value} className={foul === t.value ? 'on' : undefined} title={t.hint}>
            <input type="radio" name="foul-up-three" value={t.value} checked={foul === t.value} onChange={() => setFoul(t.value)} /><strong>{t.label}</strong><small>{t.hint}</small>
          </label>)}
        </fieldset>
        <div className="form-field ato-field">
          <label htmlFor="ato-target">After a late timeout, go to</label>
          <select id="ato-target" value={atoValue} disabled={clutchReadOnly('atoPrimaryTargetPlayerId')} aria-describedby="ato-hint" onChange={(e) => setAto(e.target.value)}>
            <option value="coach">Coach decides (best clutch scorer on the floor)</option>
            <option value="best">Best clutch scorer on the floor</option>
            {atoMissing && <option value={atoValue} disabled>Saved player is no longer on the roster</option>}
            {rows.map((r) => <option key={r.playerId} value={`player:${r.playerId}`}>{r.name}{!r.available ? ' (unavailable)' : r.role === 'DNP_CD' ? ' (out of rotation)' : ''}</option>)}
          </select>
          <p id="ato-hint" className={atoMissing || (atoPlayer && !atoPlayer.available) ? 'warning' : 'muted'}>
            {atoMissing ? 'That player left the roster. Pick someone else or let the coach decide.'
              : atoPlayer && !atoPlayer.available ? 'Unavailable tonight: the best clutch scorer on the floor takes it.'
                : atoPlayer ? 'Applies when they are on the floor; otherwise the best clutch scorer.'
                  : 'Called when tied or down five or less in the last two minutes.'}
          </p>
        </div>
      </div>
    </section>

    <section className="panel" id="rotation">
      <div className="panel-heading"><h2>Rotation</h2><p>{plan.auto ? 'Set by the coaching staff (auto) · edit to take control' : 'Your rotation · injured players are covered automatically on game night'}</p></div>
      <div className="table-scroll" role="region" aria-label="Rotation" tabIndex={0}><table className="rotation-table">
        <thead><tr><th scope="col">Role</th><th scope="col">Player</th><th scope="col" className="numeric">OVR</th><th scope="col">Minutes</th><th scope="col" className="numeric"><abbr title="Minutes the engine will target in the next game after injuries">Tonight</abbr></th><th scope="col" className="numeric"><abbr title="Season minutes per game">MPG</abbr></th></tr></thead>
        <tbody>{rows.map((r) => <tr key={r.playerId} className={[r.role === 'STARTER' ? 'starter-row' : '', !r.available ? 'row-dim' : ''].join(' ').trim() || undefined}>
          <td><select aria-label={`Role for ${r.name}`} value={r.role} disabled={rotationReadOnly} onChange={(e) => update(r.playerId, { role: e.target.value as Role })}>
            {(['STARTER', 'ROTATION', 'DNP_CD'] as const).map((v) => <option key={v} value={v}>{ROLE_LABEL[v]}</option>)}
          </select></td>
          <th scope="row"><div className="flex items-center gap-3"><PlayerPhoto id={r.playerId} name={r.name} teamId={plan.teamId} size={32} />
            <div className="min-w-0"><Link href={`/players/${encodeURIComponent(r.playerId)}`}>{r.name}</Link>
              <span className="cell-detail">{r.positions.join('/')}{r.twoWay ? ' · two-way' : ''}{r.injuryStatus !== 'HEALTHY' && <span className={r.available ? 'warning' : 'danger'}> · {injuryLabel(r.injuryStatus)}</span>}</span></div></div></th>
          <td className="numeric"><Ovr value={r.overall} /></td>
          <td className="minutes-cell"><div className="minutes-control">
            <input type="range" min={0} max={42} step={1} value={r.targetMinutes} disabled={rotationReadOnly} aria-label={`Minutes for ${r.name}`} onChange={(e) => update(r.playerId, { targetMinutes: Number(e.target.value) })} />
            <output>{Math.round(r.targetMinutes)}</output>
          </div></td>
          <td className={`numeric ${r.tonightMinutes !== r.targetMinutes ? 'warning' : 'muted'}`}>{r.tonightMinutes ? Math.round(r.tonightMinutes) : '—'}{r.tonightStarter && <span className="starter-mark" title="Starts tonight">S</span>}</td>
          <td className="numeric muted">{r.seasonMpg ?? '—'}</td>
        </tr>)}</tbody>
        <tfoot><tr><th scope="row" colSpan={3}>Total</th><td className={`minutes-total ${Math.abs(total - 240) > 1 ? 'danger' : 'positive'}`}>{Math.round(total)} / 240</td><td colSpan={2} /></tr></tfoot>
      </table></div>
    </section>

    {!ro && <div className="plan-actions">
      <div aria-live="polite">{problems.length > 0 && (rotationChanged || plan.auto) ? <span className="danger">{problems[0]}</span> : message && <span className={message.tone}>{message.text}</span>}</div>
      <button type="button" onClick={balance} disabled={pending || rotationReadOnly}>Balance to 240</button>
      {!plan.auto && !rotationReadOnly && <button type="button" onClick={reset} disabled={pending}>Hand rotation to staff</button>}
      <button type="button" className="primary-button" onClick={save} disabled={pending || (!rotationChanged && !tacticsChanged) || (rotationChanged && problems.length > 0)}>{pending ? 'Saving…' : 'Save game plan'}</button>
    </div>}
  </div>;
}
