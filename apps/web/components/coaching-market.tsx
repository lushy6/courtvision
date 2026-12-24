'use client';

import { useId, useState } from 'react';
import Link from 'next/link';
import type { CoachingCandidate, CoachingMarketDto } from '@nba/server/api';
import { hireCoachAction } from '../lib/coaching-actions';
import { label, money } from '../lib/format';
import { CoachPortrait } from './coach-portrait';
import { button, primary } from './menu/gameplay-controls';

const RATING_LABELS = { offense: 'Offense', defense: 'Defense', adjustments: 'Adjustments', development: 'Development', egoManagement: 'Ego management' } as const;
const PACES = { GRIND: 'Grind · slow', BALANCED: 'Balanced', SEVEN_SECONDS: 'Seven Seconds · fast' };

const BRANCH_LABELS: Record<string, string> = { OFFENSIVE_ARCHITECT: 'Offensive architect', DEFENSIVE_COORDINATOR: 'Defensive coordinator', SIDELINE_TACTICIAN: 'Sideline tactician', PLAYER_WHISPERER: 'Player whisperer' };
function CoachCard({ coach }: { coach: CoachingCandidate }) {
  const archetype = Object.entries(coach.ratings).sort((a, b) => b[1] - a[1])[0]?.[0];
  const specialty = archetype === 'offense' ? 'Offense first' : archetype === 'defense' ? 'Defensive mind' : archetype === 'development' ? 'Player developer' : archetype === 'adjustments' ? 'Tactical adapter' : 'Culture leader';
  return <>
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="flex min-w-0 items-center gap-3"><CoachPortrait id={coach.id} name={coach.name} teamId={coach.teamId} headshotUrl={coach.headshotUrl} playerId={coach.playerId} size={64} /><div><p className="text-xs uppercase tracking-widest text-muted">{coach.background === 'ASSISTANT' ? 'Assistant prospect' : 'Head coach'}</p><h2 className="mt-1 font-display text-2xl font-semibold text-fg">{coach.name}</h2></div></div>
      <p className="whitespace-nowrap font-mono text-sm tabular-nums text-soft">{money(coach.annualSalary)} / year</p>
    </div>
    <span className="badge muted mt-3">{specialty}</span>
    <dl className="mt-4 grid grid-cols-3 gap-3">
      {Object.entries(coach.ratings).map(([key, value]) => <div key={key}><dt className="text-xs text-muted">{RATING_LABELS[key as keyof typeof RATING_LABELS]}</dt><dd className="mt-1 font-mono text-lg text-fg">{value}</dd></div>)}
      <div><dt className="text-xs text-muted">Potential</dt><dd className="mt-1 font-mono text-lg text-fg">{coach.potential}</dd></div>
    </dl>
    {coach.skillPreview && <div className="mt-4 border-t border-line pt-3"><p className="mb-2 text-[10px] uppercase tracking-widest text-muted">Saved skill tree</p><div className="grid grid-cols-2 gap-x-3 gap-y-2">{coach.skillPreview.map(b => <div key={b.branch} className="min-w-0 text-xs" title={`${b.unlocked} learned perks; best tier ${['Locked', 'Bronze', 'Silver', 'Gold'][b.highestTier] ?? 'Locked'}`}><p className="truncate text-soft">{BRANCH_LABELS[b.branch] ?? label(b.branch)}</p><span className="mt-1 flex gap-1" aria-label={`${b.unlocked} learned perks`}>{[0,1,2,3].map(i => <i key={i} className={`h-1 flex-1 rounded-full ${i < b.unlocked ? 'bg-ochre' : 'bg-white/10'}`} />)}</span></div>)}</div></div>}
    <div className="mt-5 border-t border-line pt-4 text-sm text-soft">
      <p>{label(coach.offensiveSystem)} · {PACES[coach.pace]}</p>
      <p className="mt-1">{label(coach.coverage)} coverage · {coach.rotationDepth}-man rotation · {coach.youthTrust >= 55 ? 'Youth trust' : 'Veteran bias'}</p>
      <p className="mt-1">{coach.adaptable ? 'Adaptable' : 'Established philosophy'} · {coach.source === 'NBCA_2026' ? 'Verified 2026–27 head-coach identity' : coach.source === 'NBA_ASSISTANT_2026' ? `Verified 2026–27 ${coach.sourceTeamId} assistant identity · modeled recruiting availability` : coach.source === 'RETIRED_PLAYER' ? 'Retired League player ? rookie coach' : coach.source === 'GENERATED' ? 'Generated coach' : coach.source === 'FORMER_HEAD_COACH' ? 'Former League head coach · modeled availability' : 'Existing franchise coach'}</p>
      <p className="mt-1 text-xs text-muted">{coach.record ? `${coach.record.wins}–${coach.record.losses} ${coach.teamId ? 'since appointment' : coach.source === 'RETIRED_PLAYER' && !coach.careerRecord ? 'at coaching career entry' : 'in the last recorded tenure'}` : 'Prior coaching record unavailable'}</p>
      {coach.careerRecord && <p className="mt-1 text-xs text-muted">Recorded career {coach.careerRecord.wins}–{coach.careerRecord.losses} across {coach.careerRecord.tenures} simulated tenure{coach.careerRecord.tenures === 1 ? '' : 's'}. Earlier baseline records remain unavailable.</p>}
      {coach.teamId && <p className="mt-1 text-xs text-muted">{coach.interim ? 'Modeled interim appointment · ' : ''}{coach.contractEnd == null ? 'Contract term unavailable; departure quote uses one modeled annual salary.' : `Known term through ${coach.contractEnd}–${String(coach.contractEnd+1).slice(-2)}.`}</p>}
      {coach.playerId && <Link className="mt-2 inline-block broadcast-link" href={`/players/${encodeURIComponent(coach.playerId)}`}>Player career &amp; accolades</Link>}
    </div>
  </>;
}

export function CoachingMarket({ initial }: { initial: CoachingMarketDto }) {
  const [market, setMarket] = useState(initial);
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [command, setCommand] = useState<{ candidateId: string; stateVersion: string; requestId: string } | null>(null);
  const confirmationId = useId();
  const candidate = market.candidates.find(c => c.id === selected);
  async function confirm() {
    if (!candidate || busy) return;
    const c = command ?? { candidateId: candidate.id, stateVersion: market.stateVersion, requestId: crypto.randomUUID() };
    setCommand(c); setBusy(true); setError(null); setMessage(null);
    try {
      const result = await hireCoachAction(c.candidateId, c.stateVersion, c.requestId);
      if (!result.ok) { setError(result.error); return; }
      setMarket(result.market); setSelected(null); setCommand(null);
      setMessage(`${result.market.headCoach?.name ?? 'Your new coach'} has joined the franchise. Your saved game plan is preserved.`);
    } finally { setBusy(false); }
  }
  return <div className="space-y-6">
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
      <section className="glass rounded-[var(--radius-panel)] p-6" aria-label="Current head coach">
        <p className="mb-4 text-xs uppercase tracking-widest text-muted">Your bench</p>
        {market.headCoach ? <CoachCard coach={market.headCoach} /> : <p>No head coach assigned.</p>}
      </section>
      <section className="glass rounded-[var(--radius-panel)] p-6" aria-label="Coaching budget">
        <h2 className="font-display text-xl font-semibold">Operating budget</h2>
        <dl className="mt-5 space-y-3 text-sm">
          {[['Annual staff budget', market.staffBudget], ['Current staff payroll', market.staffPayroll], ['Owner cash available', market.cashAvailable], ['Head-coach departure cost', market.departureCost]].map(([name, value]) => <div key={name} className="flex justify-between gap-4"><dt className="text-muted">{name}</dt><dd className="font-mono text-fg">{money(value as number)}</dd></div>)}
        </dl>
        <p className="mt-5 text-xs leading-relaxed text-muted">Staff salaries use the owner’s operating budget. They do not consume player cap room. A hire is a modeled three-season agreement. Departure costs are paid immediately from owner cash.</p>
      </section>
    </div>
    <div><h2 className="font-display text-2xl font-semibold">Coach market</h2><p className="mt-1 text-sm text-muted">Find a philosophy that fits your roster. Ratings and tendencies are game models.</p></div>
    {message && <p role="status" className="text-sm text-sage">{message}</p>}
    <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
      {market.candidates.map(c => {
        const payroll = market.staffPayroll - (market.headCoach?.annualSalary ?? 0) + c.annualSalary;
        const blocked = payroll > market.staffBudget || market.departureCost > market.cashAvailable;
        return <article key={c.id} className="glass rounded-[var(--radius-panel)] p-5">
          <CoachCard coach={c} />
          <p className="mt-4 text-xs text-muted">Staff payroll after hire: {money(payroll)}{blocked ? ' · Outside budget or cash limit' : ''}</p>
          <button type="button" className={`${button} mt-4`} disabled={busy || blocked || command !== null} onClick={() => { setSelected(c.id); setError(null); }}>Review hire · {c.name}</button>
          {selected === c.id && <section id={confirmationId} className="mt-4 border-t border-line pt-4" aria-label={`Confirm hiring ${c.name}`}>
            <p className="text-sm text-soft">Replace {market.headCoach?.name ?? 'your vacant role'}? Pay {money(market.departureCost)} now, then {money(c.annualSalary)} per year through the next two seasons.</p>
            {error && <p role="alert" className="mt-3 text-sm text-brick">{error}</p>}
            <div className="mt-3 flex flex-wrap gap-2"><button type="button" className={primary} disabled={busy} onClick={() => void confirm()}>{busy ? 'Confirming…' : command ? 'Retry same hire' : 'Confirm hire'}</button><button type="button" className={button} disabled={busy || command !== null} onClick={() => setSelected(null)}>Cancel</button></div>
            {command && !busy && <p className="mt-2 text-xs text-muted">Keep this request for a safe retry. Reload to review a changed market.</p>}
          </section>}
        </article>;
      })}
    </div>
    <details className="text-xs leading-relaxed text-muted"><summary className="cursor-pointer">About coach identities and modeled terms</summary><p className="mt-2">{market.modelNote}</p></details>
  </div>;
}
