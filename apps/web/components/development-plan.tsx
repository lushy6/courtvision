'use client';

import type { TeamDevelopmentDto } from '@nba/server/api';
import Link from 'next/link';
import { useEffect, useState, useTransition } from 'react';
import { gLeagueAction, saveDevelopmentPlanAction, trainingAction } from '../lib/actions';
import { PlayerPhoto } from './media';
import { Ovr } from './ui';

type Level = TeamDevelopmentDto['practice']['level'];
type Pick = TeamDevelopmentDto['camps']['picks'][number];
type Pair = TeamDevelopmentDto['mentorships']['pairs'][number];

const PRACTICE_TEXT: Record<Level, { label: string; hint: string }> = {
  LIGHT: { label: 'Light', hint: 'Fresher legs, fewer knocks, slower growth' },
  NORMAL: { label: 'Normal', hint: 'Standard practice load' },
  HEAVY: { label: 'Heavy', hint: 'Faster growth, more wear and injury risk' },
};
const FOCUS_LABEL: Record<string, string> = {
  SHOOTING: 'Shooting', FINISHING: 'Finishing', PLAYMAKING: 'Playmaking', DEFENSE: 'Defense',
  REBOUNDING: 'Rebounding & screens', CONDITIONING: 'Conditioning', BASKETBALL_IQ: 'Basketball IQ',
};
const PROGRAM_LABEL: Record<string, string> = {
  CATCH_SHOOT_3: '3PT catch-and-shoot', PNR_PLAYMAKING: 'PnR ball handling & playmaking', PERIMETER_SWITCH_D: 'Perimeter switch defense',
  RIM_PROTECTION: 'Rim protection & verticality', POST_SCORING: 'Post scoring',
  BADGE_MOVEMENT_SHOOTER: 'Badge: Movement Shooter', BADGE_RIM_RUNNING_LOB_THREAT: 'Badge: Rim-Running Lob Threat', BADGE_DROP_COVERAGE_ANCHOR: 'Badge: Drop Coverage Anchor',
  BADGE_POINT_OF_ATTACK_PEST: 'Badge: Point-of-Attack Pest', BADGE_FLOOR_GENERAL: 'Badge: Floor General', BADGE_MICROWAVE_SCORER: 'Badge: Microwave Scorer',
};
const pct = (x: number) => `${x >= 1 ? '+' : '−'}${Math.round(Math.abs(x - 1) * 100)}%`;

/** Practice, camps, mentorship and Development League controls for the roster page (your team edits; others read). */
export function DevelopmentPlan({ dev }: { dev: TeamDevelopmentDto }) {
  const [practice, setPractice] = useState<Level>(dev.practice.level);
  const [camps, setCamps] = useState<Pick[]>(dev.camps.picks);
  const [pairs, setPairs] = useState<Pair[]>(dev.mentorships.pairs);
  const [message, setMessage] = useState<{ tone: 'positive' | 'danger'; text: string } | null>(null);
  const [pending, start] = useTransition();
  const ro = !dev.editable;

  useEffect(() => {
    setPractice(dev.practice.level);
    setCamps(dev.camps.picks);
    setPairs(dev.mentorships.pairs);
  }, [dev]);

  const name = new Map(dev.players.map((p) => [p.id, p.name]));
  const trainingOf = new Map(dev.training.rows.map((r) => [r.playerId, r]));
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const practiceChanged = practice !== dev.practice.level;
  const campsChanged = !same(camps, dev.camps.picks);
  const pairsChanged = !same(pairs, dev.mentorships.pairs);
  const campDupes = new Set(camps.map((c) => c.playerId)).size !== camps.length;
  const used = pairs.flatMap((p) => [p.mentorId, p.menteeId]);
  const pairDupes = new Set(used).size !== used.length;
  const problem = campDupes ? 'A player can hold only one camp slot.' : pairDupes ? 'Each player can be in only one mentor pair.' : null;

  const run = (fn: () => Promise<{ error: string } | { ok: true }>, ok: string) => start(async () => {
    const res = await fn();
    setMessage('error' in res ? { tone: 'danger', text: res.error } : { tone: 'positive', text: ok });
  });
  const save = () => run(() => saveDevelopmentPlanAction(dev.teamId, {
    ...(practiceChanged ? { practice } : {}),
    ...(campsChanged ? { camps } : {}),
    ...(pairsChanged ? { mentorships: pairs } : {}),
  }), 'Development plan saved.');
  const staff = (which: 'camps' | 'mentorships') => run(() => saveDevelopmentPlanAction(dev.teamId, { [which]: null }), 'The staff will choose.');

  const campRow = (i: number) => {
    const c = camps[i];
    const set = (patch: Partial<Pick> | null) => setCamps((cs) => {
      const next = [...cs];
      if (patch === null) next.splice(i, 1);
      else next[i] = { playerId: patch.playerId ?? c?.playerId ?? dev.players[0]!.id, focus: patch.focus ?? c?.focus ?? 'SHOOTING' };
      return next;
    });
    return <tr key={`camp-${i}`}>
      <th scope="row">Slot {i + 1}</th>
      <td><select aria-label={`Camp slot ${i + 1} player`} value={c?.playerId ?? ''} disabled={ro} onChange={(e) => set(e.target.value ? { playerId: e.target.value } : null)}>
        <option value="">Empty</option>
        {dev.players.map((p) => <option key={p.id} value={p.id}>{p.name}{p.age !== null ? ` (${p.age})` : ''}</option>)}
      </select></td>
      <td><select aria-label={`Camp slot ${i + 1} focus`} value={c?.focus ?? 'SHOOTING'} disabled={ro || !c} onChange={(e) => set({ focus: e.target.value })}>
        {dev.camps.foci.map((f) => <option key={f.focus} value={f.focus} title={f.attributes.join(', ')}>{FOCUS_LABEL[f.focus] ?? f.focus}</option>)}
      </select></td>
    </tr>;
  };

  const mentors = dev.players.filter((p) => p.mentorEligible);
  const mentees = dev.players.filter((p) => p.menteeEligible);
  const pairRow = (i: number) => {
    const p = pairs[i];
    const set = (patch: Partial<Pair> | null) => setPairs((ps) => {
      const next = [...ps];
      if (patch === null) next.splice(i, 1);
      else next[i] = { mentorId: patch.mentorId ?? p?.mentorId ?? mentors[0]?.id ?? '', menteeId: patch.menteeId ?? p?.menteeId ?? mentees[0]?.id ?? '' };
      return next;
    });
    return <tr key={`pair-${i}`}>
      <th scope="row">Pair {i + 1}</th>
      <td><select aria-label={`Pair ${i + 1} mentor`} value={p?.mentorId ?? ''} disabled={ro || !mentors.length} onChange={(e) => set(e.target.value ? { mentorId: e.target.value } : null)}>
        <option value="">None</option>
        {mentors.map((m) => <option key={m.id} value={m.id}>{m.name} ({m.age}, {m.yos} yrs)</option>)}
      </select></td>
      <td><select aria-label={`Pair ${i + 1} mentee`} value={p?.menteeId ?? ''} disabled={ro || !p || !mentees.length} onChange={(e) => set({ menteeId: e.target.value })}>
        {mentees.map((m) => <option key={m.id} value={m.id}>{m.name} ({m.age})</option>)}
      </select></td>
    </tr>;
  };

  const gLeague = dev.players.filter((p) => p.gLeagueEligible || p.gLeagueRehabEligible || p.gLeagueAssigned);
  const assignedCount = dev.players.filter((p) => p.gLeagueAssigned).length;

  return <section id="development-plan" className="panel dev-plan">
    <div className="panel-heading"><h2>Development plan</h2>
      <p>{dev.affiliate ? `Development League affiliate: ${dev.affiliate.name} (${dev.affiliate.city})` : 'No Development League affiliate on file'}{ro ? ' · scouting view' : ''}</p></div>

    <div className="dev-plan-body">
      <fieldset className="segmented three" disabled={ro}><legend>Practice load (in season)</legend>
        {dev.practice.options.map((o) => <label key={o.level} className={practice === o.level ? 'on' : undefined} title={PRACTICE_TEXT[o.level].hint}>
          <input type="radio" name="practice" value={o.level} checked={practice === o.level} onChange={() => setPractice(o.level)} />
          <strong>{PRACTICE_TEXT[o.level].label}</strong>
          <small>{o.level === 'NORMAL' ? PRACTICE_TEXT.NORMAL.hint : `Growth ${pct(o.development)} · injury risk ${pct(o.injury)}`}</small>
        </label>)}
      </fieldset>

      <div className="dev-plan-grid">
        <div>
          <h3>Offseason camps <span className="muted">{dev.camps.slots} slots · {dev.camps.auto ? 'staff picks' : 'your picks'}</span></h3>
          <table className="rotation-table"><tbody>{Array.from({ length: dev.camps.slots }, (_, i) => campRow(i))}</tbody></table>
          <p className="panel-note">Applied once, when training camp opens. A camp speeds a player toward his ceiling in one skill group; it never raises the ceiling.</p>
        </div>
        <div>
          <h3>Mentorship <span className="muted">{dev.mentorships.capacity} pairs · {dev.mentorships.auto ? 'staff picks' : 'your picks'}</span></h3>
          <table className="rotation-table"><tbody>{Array.from({ length: dev.mentorships.capacity }, (_, i) => pairRow(i))}</tbody></table>
          <p className="panel-note">Mentors: age 30+ with 8+ years of service. Mentees: 23 or under with 3 or fewer years. One mentee per mentor; a small basketball-IQ boost applies once per season.</p>
        </div>
      </div>

      <div>
        <h3>Development League <span className="muted">{assignedCount}/{dev.gLeague.maxAssigned} on assignment · {dev.gLeague.open ? 'regular season' : `opens ${dev.gLeague.window.start}`}</span></h3>
        {gLeague.length === 0 ? <p className="panel-note">No players eligible for assignment (two-way players, or 3 or fewer years of service).</p>
          : <table className="rotation-table"><thead><tr><th scope="col">Player</th><th scope="col" className="numeric">OVR</th><th scope="col" className="numeric">Weeks</th><th scope="col">Status</th><th scope="col" /></tr></thead>
            <tbody>{gLeague.map((p) => <tr key={p.id} className={p.gLeagueAssigned ? 'row-dim' : undefined}>
              <th scope="row"><span className="flex items-center gap-3"><PlayerPhoto id={p.id} name={p.name} size={36} /><span className="min-w-0"><Link href={`/players/${encodeURIComponent(p.id)}`}>{p.name}</Link><span className="cell-detail">{p.slotType === 'TWO_WAY' ? 'Two-way' : `${p.yos} yrs of service`}{p.injured ? ' · injured' : ''}</span></span></span></th>
              <td className="numeric"><Ovr value={p.overall} /></td>
              <td className="numeric muted">{p.gLeagueWeeks || '—'}</td>
              <td>{p.gLeagueAssigned ? <span className="badge warning">{dev.affiliate?.name ?? 'Development League'}</span> : <span className="muted">With the team</span>}</td>
              <td>{dev.editable && <button type="button" disabled={pending || (!p.gLeagueAssigned && (!dev.gLeague.open || (p.injured && !p.gLeagueRehabEligible)))}
                onClick={() => run(() => gLeagueAction(dev.teamId, p.id, p.gLeagueAssigned ? 'RECALL' : 'ASSIGN', !p.gLeagueAssigned && p.injured), p.gLeagueAssigned ? `${p.name} recalled.` : `${p.name} ${p.injured ? 'on rehab assignment with' : 'assigned to'} ${dev.affiliate?.name ?? 'the Development League'}.`)}>
                {p.gLeagueAssigned ? 'Recall' : p.injured ? 'Rehab assign' : 'Assign'}</button>}</td>
            </tr>)}</tbody></table>}
        <p className="panel-note">Assigned players miss League games and get Development League development minutes; players 23 or under (74 OVR or lower) also develop faster there. Injured standard players can opt into a rehab assignment, logging no minutes until healthy. No Development League games are simulated.</p>
      </div>

      <div>
        <h3>Training programs <span className="muted">{dev.training.rows.length}/{dev.training.slots} in use · weekly during the season</span></h3>
        <p className="panel-note">Targeted training reallocates {Math.round((1 - dev.training.baselineFactor) * 100)}% of general weekly development toward the chosen skills. CPU coaches use the same limits for prospects age 23 or under. Shot Doctor speeds catch-and-shoot training, including free throws, and adds a +1/+2/+3 training ceiling at Bronze/Silver/Gold for those two attributes, capped at 100. The bonus uses potential saved at the player’s first Shot Doctor training session; it never stacks across seasons or coaching changes. Natural potential growth still applies.</p>
        <table className="rotation-table"><thead><tr><th scope="col">Player</th><th scope="col">Program</th><th scope="col" className="numeric">Weeks</th><th scope="col" className="numeric">Gained</th><th scope="col">Goal</th></tr></thead>
          <tbody>{dev.players.filter((p) => dev.editable || trainingOf.has(p.id)).map((p) => {
            const row = trainingOf.get(p.id);
            const full = !row && dev.training.rows.length >= dev.training.slots;
            return <tr key={p.id}>
              <th scope="row"><span className="flex items-center gap-3"><PlayerPhoto id={p.id} name={p.name} size={36} /><span className="min-w-0"><Link href={`/players/${encodeURIComponent(p.id)}`}>{p.name}</Link><span className="cell-detail">{p.age ?? '—'} yrs{p.injured ? ' · injured (paused)' : ''}</span></span></span></th>
              <td><select aria-label={`Training program for ${p.name}`} value={row?.program ?? ''} disabled={ro || pending || full}
                onChange={(e) => { const v = e.target.value; run(() => trainingAction(dev.teamId, p.id, v || null), v ? `${p.name}: ${PROGRAM_LABEL[v] ?? v}.` : `${p.name} off targeted training.`); }}>
                <option value="">{full ? 'All slots in use' : 'None'}</option>
                {dev.training.programs.map((o) => <option key={o.program} value={o.program}>{PROGRAM_LABEL[o.program] ?? o.program}</option>)}
              </select></td>
              <td className="numeric muted">{row ? row.weeks : '—'}</td>
              <td className="numeric muted">{row ? `+${row.points.toFixed(1)}` : '—'}</td>
              <td>{!row ? null : row.badgeMet === null ? <span className="muted">Skill group</span> : row.badgeMet
                ? <span className="badge positive">Unlocked{row.unlockedOn ? ` ${row.unlockedOn}` : ''} · maintaining</span>
                : <span className="muted">Needs {row.missing.map((m) => `${m.key} ${m.have}/${m.need}`).join(', ')}</span>}</td>
            </tr>;
          })}</tbody></table>
        <p className="panel-note">Youngest players (22 and under) gain most; 23–26 moderate; 27+ mostly maintain, with little new athleticism. Gains grow with minutes (Development League counts) and the best development, shooting or big-man coach. Training never raises a player's ceiling; mentees leave basketball IQ to their mentor. Badge goals unlock the badge once every threshold is met.</p>
      </div>

      {dev.lastOffseason && (dev.lastOffseason.camps.length > 0 || dev.lastOffseason.mentorships.length > 0) && <div>
        <h3>Last offseason <span className="muted">{dev.lastOffseason.season}-{String(dev.lastOffseason.season + 1).slice(2)}</span></h3>
        <ul className="dev-results">
          {dev.lastOffseason.camps.map((c) => <li key={`c-${c.playerId}`}>{name.get(c.playerId) ?? c.playerId}: {FOCUS_LABEL[c.focus] ?? c.focus} camp, +{c.points} rating points</li>)}
          {dev.lastOffseason.mentorships.map((m) => <li key={`m-${m.menteeId}`}>{name.get(m.menteeId) ?? m.menteeId} mentored by {name.get(m.mentorId) ?? m.mentorId}, +{m.points} rating points</li>)}
        </ul>
      </div>}
    </div>

    {dev.editable && <div className="plan-actions dev-plan-actions">
      <div aria-live="polite">{problem ? <span className="danger">{problem}</span> : message && <span className={message.tone}>{message.text}</span>}</div>
      {!dev.camps.auto && <button type="button" onClick={() => staff('camps')} disabled={pending}>Staff camp picks</button>}
      {!dev.mentorships.auto && <button type="button" onClick={() => staff('mentorships')} disabled={pending}>Staff mentor picks</button>}
      <button type="button" className="primary-button" onClick={save} disabled={pending || Boolean(problem) || (!practiceChanged && !campsChanged && !pairsChanged)}>{pending ? 'Saving…' : 'Save plan'}</button>
    </div>}
  </section>;
}
