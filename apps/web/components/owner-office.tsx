'use client';
import { useEffect, useState, useTransition } from 'react';
import Link from 'next/link';
import type { OwnerOfficeDto } from '@nba/server/api';
import { OwnerChoices } from './owner-opener';
import { displayText, money as compactMoney } from '../lib/format';
import { ownerAction } from '../lib/owner-actions';

const words = (s: string) => s.replaceAll('_', ' ');
const money = (n: number) => `$${n.toLocaleString('en-US')}`;
export const ownerGoalLabel = (text: string) => text
  .replace('Qualify for the playoff first round (top six or survive Play-In)', 'Reach the playoffs')
  .replace(/ \(regular-season closing books\)/g, '')
  .replace(/ \(all 30 teams; ties by team ID\)/g, '')
  .replace(/ \(ties by team ID\)/g, '');
export function ownerGoalEvidence(text: string): string {
  return displayText(text)
    .replace(/^Deadline Cap Sheet: /i, 'At the trade deadline: ')
    .replace(/Team Salary (\d+)/gi, (_, value: string) => `Team salary ${compactMoney(Number(value))}`)
    .replace(/(second apron|tax line) (\d+)/gi, (_, title: string, value: string) => `${title} ${compactMoney(Number(value))}`)
    .replace(/; round 0/g, '')
    .replace(/; all 30 saved team ratings required\./, ' of 30 teams.')
    .replace(/; /g, ' · ');
}

export function OwnerOffice({ office }: { office: OwnerOfficeDto | null }) {
  const [error, setError] = useState(''), [pending, start] = useTransition();
  const [sandbox, setSandbox] = useState(office?.cannotBeFired ?? false);
  useEffect(() => { setSandbox(office?.cannotBeFired ?? false); }, [office?.cannotBeFired]);
  const pkg = office?.package;
  if (!office || !pkg) return <section aria-labelledby="owner-office-heading" className="mt-6 rounded-lg border border-white/10 p-5">
    <h2 id="owner-office-heading" className="text-xl font-semibold">Owner’s Office</h2>
    <p className="mt-2 text-sm text-muted">Preseason ownership evidence is unavailable for this save. Prior commitments are never invented.</p>
  </section>;
  const commitment = pkg.commitment;
  const act = (action: string, body: Record<string, unknown>) => start(async () => {
    const result = await ownerAction(action, body); setError(result.error ?? '');
    if (action === 'sandbox') setSandbox(result.data?.cannotBeFired ?? office.cannotBeFired);
  });
  return <section aria-labelledby="owner-office-heading" className="mt-6 space-y-5 rounded-lg border border-white/10 bg-white/[.03] p-5">
    <div className="flex flex-wrap items-start justify-between gap-3"><div><p className="eyebrow">Front Office · {pkg.season}–{String(pkg.season + 1).slice(-2)}</p>
      <h2 id="owner-office-heading" className="text-2xl font-semibold">Owner’s Office</h2></div>
      <span className={`rounded-full border px-3 py-1 text-xs font-semibold ${office.trust < 35 ? 'border-red-400/50 text-red-300' : 'border-white/20'}`}>{words(office.seat)}{office.cannotBeFired && office.trust < 15 ? ' · PROTECTED' : ''}</span></div>
    {office.dismissed && <p role="status" className="rounded border border-red-400/30 p-3 text-sm">Ownership has dismissed you. This franchise continues in observer mode; your career and lifetime profile remain saved. <Link href="/menu/executive" className="broadcast-link">Open lifetime profile</Link>.</p>}
    <div className="grid gap-5 md:grid-cols-2"><div className="space-y-2 text-sm">
      <p className="font-semibold">Ownership priorities</p>
      <p>{displayText(pkg.profile.spending)} · {displayText(pkg.profile.patience)}</p><p>{displayText(pkg.profile.intervention)}</p>
      {pkg.profile.protectedPlayerId && <Link className="broadcast-link" href={`/players/${encodeURIComponent(pkg.profile.protectedPlayerId)}`}>Protected franchise player</Link>}
      <p className="text-xs text-muted">Preseason roster rank: {pkg.evidence.rank ?? 'Unavailable'} · Average age: {pkg.evidence.averageAge?.toFixed(1) ?? 'Unavailable'} · {pkg.evidence.apron === 'BELOW_SECOND' ? 'Below second apron' : displayText(pkg.evidence.apron)}</p>
    </div><div><label htmlFor="owner-trust" className="flex justify-between text-sm font-semibold"><span>Owner Trust</span><span>{office.trust}/100</span></label>
      <meter id="owner-trust" min={0} max={100} low={35} high={80} optimum={100} value={office.trust} className="owner-trust-meter" />
      <p className="mt-2 text-xs text-muted">80+ Untouchable · 55+ Solid · 35+ Lukewarm · 15+ Hot Seat · below 15 Terminated</p>
      <p className="mt-3 text-sm">Operating staff budget: {office.budget === null ? 'Unavailable' : money(office.budget)}</p>
      <p className="mt-1 text-xs text-muted">Shared front-office/coaching authority. Separate from player salaries, tax, CBA aprons and cash.</p>
    </div></div>
    {pkg.eligibility === 'MIDSEASON_UNAVAILABLE' && <p className="text-sm text-muted">This save began after opening night. No preseason promise or ownership achievement is inferred; commitment begins next season.</p>}
    {office.options.length > 0 && <OwnerChoices office={office} />}
    {commitment && <><div className="border-t border-white/10 pt-4"><h3 className="font-semibold">{words(commitment.choice)} commitment · accepted {commitment.date}</h3>
      <p className="mt-1 text-sm text-muted">Initial trust {commitment.initialTrust}; acceptance {commitment.trustDelta >= 0 ? '+' : ''}{commitment.trustDelta}. Negative review penalty ×{commitment.penaltyMultiplier}.
        {commitment.budgetBonus > 0 && ` Immediate bonus ${money(commitment.budgetBonus)} on ${money(commitment.budgetBase)}; expires at rollover.`}</p>
      <p className="mt-1 text-xs text-muted">Review weights: competition 60%, finances 20%, development 20%. Pass 100%; partial at least 50%. A+ requires all three passes. Unknown evidence leaves the season ungraded and does not reduce trust.</p>
      <p className="mt-1 text-xs text-muted">Trust adjustments: A+ +60, A +30, B +10, C 0, D −15, F −30, clamped to 0–100. Staff budget resets to the pre-bonus base × 1.15 / 1.10 / 1.05 / 1.00 / 0.90 / 0.80 by grade.</p>
    </div><div className="grid gap-4 lg:grid-cols-3">{office.progress.map((g, i) => <div key={g.category} className="flex flex-col rounded-lg border border-white/10 p-4">
      <p className="text-xs uppercase tracking-wider text-muted">{words(g.category)}</p><h3 id={`owner-goal-${i}`} className="mt-2 min-h-10 text-sm font-semibold">{ownerGoalLabel(g.label)}</h3>
      {g.progress !== null ? <><progress aria-labelledby={`owner-goal-${i}`} value={g.progress} max={1} className="owner-goal-progress mt-3" /><p className="mt-2 flex items-center justify-between gap-2 text-xs text-muted"><span className="tabular-nums text-soft">{Math.round(g.progress * 100)}%</span><span>{g.grade === 'PASSED' ? 'On target' : g.grade === 'PARTIAL' ? 'In progress' : g.grade === 'FAILED' ? 'Below target' : 'Awaiting data'}</span></p></> : <p className="mt-3 text-xs text-muted">Progress unavailable</p>}
      <p className="mt-2 text-xs text-muted">{ownerGoalEvidence(g.evidence)}</p>
    </div>)}</div></>}
    {pkg.deadline && <aside aria-label="Owner memo" className="rounded-lg border border-white/15 p-4"><h3 className="font-semibold">Owner Memo · {pkg.deadline.memo}</h3>
      <p className="mt-1 text-xs text-muted">Trade deadline close · {pkg.deadline.date} · saved once</p>
      <ul className="mt-3 space-y-2 text-sm">{pkg.deadline.progress.map(g => <li key={g.category}><strong>{words(g.category)}:</strong> {ownerGoalEvidence(g.evidence)}</li>)}</ul>
    </aside>}
    {office.relief && <aside aria-label="Emergency mandate relief" className="rounded-lg border border-amber-300/30 p-4"><h3 className="font-semibold">Emergency Mandate Relief</h3>
      <p className="mt-2 text-sm">Preseason top-two player {office.relief.playerId}: {office.relief.actualMissed} actual injury absences. Forecasts are excluded.</p>
      <ul className="my-3 list-disc space-y-1 pl-5 text-sm">{office.relief.goals.map(g => <li key={g.category}>{g.label}</li>)}</ul><p className="text-xs text-muted">{office.relief.terms}</p>
      <button type="button" disabled={pending} className="mt-3 rounded border border-white/25 px-4 py-2 disabled:opacity-50" onClick={() => act('relief', { stateVersion: office.stateVersion, requestId: `relief-${pkg.season}-${office.relief!.injuryId}` })}>Request these revised targets</button>
    </aside>}
    {pkg.relief && <p className="text-sm text-muted">Relief approved {pkg.relief.date} after {pkg.relief.actualMissed} actual absences. The original preseason promise and deadline assessment remain archived.</p>}
    <div className="border-t border-white/10 pt-4"><label className="flex items-center gap-3 text-sm"><input type="checkbox" checked={sandbox} disabled={pending || office.dismissed} onChange={e => { setSandbox(e.target.checked); act('sandbox', { enabled: e.target.checked }); }} />Cannot Be Fired · sandbox protection</label>
      <p className="mt-1 text-xs text-muted">Set before dismissal. Low trust and grades remain visible; protection prevents losing your job. Normal dismissal ends control of the franchise and preserves your career.</p></div>
    {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
    <div className="overflow-x-auto"><h3 className="font-semibold">Season-grade archive</h3>
      {office.history.length ? <table className="mt-3 w-full whitespace-nowrap text-left text-sm"><caption className="sr-only">Saved executive season scorecards</caption><thead className="text-xs text-muted"><tr>{['Season', 'Grade', 'Competition', 'Finances', 'Development', 'Trust', 'Next staff budget'].map(h => <th key={h} scope="col" className="px-3 py-2">{h}</th>)}</tr></thead>
        <tbody>{office.history.map(p => <tr key={p.id} className="border-t border-white/10"><th scope="row" className="px-3 py-2">{p.season}</th><td className="px-3 py-2">{p.review!.grade ?? 'Unavailable'}</td>{p.review!.goals.map(g => <td key={g.category} className="px-3 py-2">{g.grade}</td>)}<td className="px-3 py-2">{p.review!.initialTrust} to {p.review!.finalTrust}{p.review!.protected ? ' · protected' : ''}</td><td className="px-3 py-2">{money(p.review!.nextBudget)}</td></tr>)}</tbody></table>
        : <p className="mt-2 text-sm text-muted">No completed ownership reviews yet.</p>}
    </div>
  </section>;
}
