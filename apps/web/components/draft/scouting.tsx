'use client';

import type { CareerTier, MedicalViewDto, ProspectMedicalDto, ScoutingDto } from '@nba/server/api';
import { useState, useTransition } from 'react';
import { medicalExamAction, scoutingAssignAction, scoutingCancelAction, scoutingPassAction } from '../../lib/actions';

const label = (s: string) => s.replaceAll('_', ' ').toLowerCase();

/** Minimal, additive scouting office (F2). Shows estimates and ranges only; the server rechecks every action. */
export function ScoutingOffice({ scouting, medical = null }: { scouting: ScoutingDto; medical?: MedicalViewDto | null }) {
  const med = new Map((medical?.prospects ?? []).map((m) => [m.prospectId, m]));
  const examsLeft = medical ? medical.examsLimit - medical.examsUsed : 0;
  const [pending, start] = useTransition();
  const [message, setMessage] = useState<{ tone: 'positive' | 'danger'; text: string } | null>(null);
  const [selectedScoutId, setScoutId] = useState('');
  const scoutId = scouting.scouts.some((s) => s.id === selectedScoutId) ? selectedScoutId : scouting.scouts[0]?.id ?? '';
  const [region, setRegion] = useState<string>(scouting.regions[0] ?? '');
  const [selectedPathway, setPathway] = useState('');
  const pathway = scouting.pathways.some((p) => p.id === selectedPathway) ? selectedPathway : scouting.pathways[0]?.id ?? '';
  const run = (ok: string, fn: () => Promise<{ ok: true } | { error: string }>) => start(async () => {
    const result = await fn();
    setMessage('error' in result ? { tone: 'danger', text: result.error } : { tone: 'positive', text: ok });
  });

  if (scouting.status === 'NOT_OPEN') {
    return <section className="panel"><div className="lottery-copy"><p className="warning">{scouting.reason}</p></div></section>;
  }
  const ready = scouting.status === 'READY' && !!scoutId;
  return <>
    <section className="panel" aria-labelledby="staff-title">
      <div className="panel-heading"><h2 id="staff-title">Scouting staff</h2></div>
      <div className="lottery-copy">{scouting.reason && <p className="muted">{scouting.reason}</p>}<p className="muted">{scouting.regionNotice}</p>
        {scouting.scouts.length > 0 && <ul>{scouting.scouts.map((s) => <li key={s.id}>
          <strong>{s.name}</strong>: current {s.judgingCurrent}, potential {s.judgingPotential} · knows {s.strongRegions.map(label).join(', ') || 'no region well'} · {s.activeAssignments} active
        </li>)}</ul>}</div>
      <div className="plan-actions">
        <div aria-live="polite">{message && <span className={message.tone}>{message.text}</span>}</div>
        <button type="button" className="primary-button" disabled={pending} onClick={() => run('Scouting day complete.', scoutingPassAction)}>Run scouting day</button>
      </div>
      {ready && <div className="plan-actions">
        <label>Scout <select value={scoutId} onChange={(e) => setScoutId(e.target.value)}>{scouting.scouts.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
        <label>Region <select value={region} onChange={(e) => setRegion(e.target.value)}>{scouting.regions.map((r) => <option key={r} value={r}>{label(r)}</option>)}</select></label>
        <button type="button" disabled={pending} onClick={() => run('Region assignment added.', () => scoutingAssignAction(scoutId, 'REGION', region))}>Cover region</button>
        <label>Pathway <select value={pathway} onChange={(e) => setPathway(e.target.value)}>{scouting.pathways.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}</select></label>
        <button type="button" disabled={pending || !pathway} onClick={() => run('Pathway assignment added.', () => scoutingAssignAction(scoutId, 'EVENT', pathway))}>Cover pathway</button>
        <button type="button" disabled={pending || !scouting.combineOpen} title={scouting.combineOpen ? undefined : 'The combine opens after the regular season.'}
          onClick={() => run('Combine assignment added.', () => scoutingAssignAction(scoutId, 'EVENT', scouting.combineEventId))}>Attend combine</button>
      </div>}
    </section>

    {scouting.assignments.length > 0 && <section className="panel" aria-labelledby="asg-title">
      <div className="panel-heading"><h2 id="asg-title">Assignments</h2></div>
      <div className="table-scroll"><table>
        <caption className="sr-only">Your scouting assignments</caption>
        <thead><tr><th scope="col">Scout</th><th scope="col">Target</th><th scope="col">Status</th><th scope="col"><span className="sr-only">Action</span></th></tr></thead>
        <tbody>{scouting.assignments.map((a) => <tr key={a.id}>
          <td>{a.scoutName}</td><td>{a.targetLabel}</td><td className="muted">{label(a.status)} · since {a.startDate}</td>
          <td>{a.status === 'ACTIVE' && <button type="button" disabled={pending} onClick={() => run('Assignment cancelled.', () => scoutingCancelAction(a.id))}>Cancel</button>}</td>
        </tr>)}</tbody>
      </table></div>
    </section>}

    <section className="panel" aria-labelledby="sboard-title">
      <div className="panel-heading"><h2 id="sboard-title">Your board</h2><p>Estimates with 90% ranges · uncalibrated · comps are current League veterans by skill shape{medical && <> · medical grades from your staff (rating {medical.staffRating}) · {examsLeft} of {medical.examsLimit} private exams left</>}</p></div>
      <div className="table-scroll"><table>
        <caption className="sr-only">Prospects ranked by your organisation&apos;s estimates</caption>
        <thead><tr><th scope="col" className="numeric">Rank</th><th scope="col">Prospect</th><th scope="col">Region</th><th scope="col">Skills</th><th scope="col">Potential</th><th scope="col">Projection</th><th scope="col">Plays like</th>
          <th scope="col">Medical</th><th scope="col" className="numeric">Knowledge</th><th scope="col" className="numeric">Media</th><th scope="col"><span className="sr-only">Action</span></th></tr></thead>
        <tbody>{scouting.board.map((e) => <tr key={e.prospectId}>
          <td className="numeric">{e.teamRank}</td><th scope="row">{e.name} <span className="muted">{e.position}, {e.age}</span></th><td className="muted">{label(e.region)}</td>
          <td>{e.composite.estimate} <span className="muted">({e.composite.low}–{e.composite.high})</span></td>
          <td>{e.potential.estimate} <span className="muted">({e.potential.low}–{e.potential.high})</span></td>
          <td>{e.projection ? <span className={`attr ${TIER_CLASS[e.projection.tier]}`}>{TIER_LABEL[e.projection.tier]}</span> : '—'}</td>
          <td className="muted">{e.projection?.comps.length ? e.projection.comps.map((c) => `${c.name} ${c.similarity}%`).join(' · ') : '—'}</td>
          <td><MedicalCell m={med.get(e.prospectId)} disabled={pending || examsLeft <= 0}
            onExam={() => run(`Medical exam done: ${e.name}.`, () => medicalExamAction(e.prospectId))} /></td>
          <td className="numeric">{e.knowledgePct}%<span className="muted"> · {e.observations}</span></td><td className="numeric muted">{e.mediaRank}</td>
          <td>{ready && <button type="button" disabled={pending} aria-label={`Scout ${e.name}`}
            onClick={() => run(`Assigned to ${e.name}.`, () => scoutingAssignAction(scoutId, 'PROSPECT', e.prospectId))}>Scout</button>}</td>
        </tr>)}</tbody>
      </table></div>
    </section>
  </>;
}

/** P10-5 career tiers; the label firms up as your scouting narrows the potential range. */
const TIER_LABEL: Record<CareerTier, string> = { HOF: 'Hall of Fame', ALL_NBA: 'All-League', ALL_STAR: 'All-Star', STARTER: 'Starter', ROTATION: 'Rotation', BENCH: 'Bench', FRINGE: 'Fringe' };

/** Reuses the OVR badge tier scale (globals.css). */
const TIER_CLASS: Record<CareerTier, string> = { HOF: 'tier-elite', ALL_NBA: 'tier-elite', ALL_STAR: 'tier-star', STARTER: 'tier-starter', ROTATION: 'tier-rotation', BENCH: 'tier-bench', FRINGE: 'tier-bench' };

const FLAG_LABEL = { KNEE: 'knee', BACK: 'back', FOOT: 'foot', CHRONIC: 'chronic risk' } as const;

/** Public grade until examined; then the revealed numbers and any red flags. */
function MedicalCell({ m, disabled, onExam }: { m: ProspectMedicalDto | undefined; disabled: boolean; onExam: () => void }) {
  if (!m) return <span className="muted">—</span>;
  if (!m.exam) return <span>{m.grade} <button type="button" disabled={disabled} onClick={onExam} title="Private medical exam: reveals the true durability and red flags">Exam</button></span>;
  const { knee, back, foot, chronic, redFlags } = m.exam;
  return <span title={`Knee ${knee} · back ${back} · foot ${foot} · chronic risk ${chronic}`}>
    {m.grade} · {redFlags.length ? <span className="danger">Red flag: {redFlags.map((f) => FLAG_LABEL[f]).join(', ')}</span> : <span className="positive">Cleared</span>}
    <span className="muted"> (K{knee} B{back} F{foot})</span>
  </span>;
}
