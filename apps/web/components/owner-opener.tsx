'use client';
import { useEffect, useId, useRef, useState, useTransition } from 'react';
import type { OwnerOfficeDto } from '@nba/server/api';
import { usePathname } from 'next/navigation';
import { ownerAction } from '../lib/owner-actions';

const names = { STANDARD: 'Standard Board Mandate', AGGRESSIVE: 'Aggressive Promise', CAUTIOUS: 'Cautious Rebuild Pivot' };
const themes = {
  STANDARD: { label: 'Stay the course', description: 'Balance winning, finances and defense.' },
  AGGRESSIVE: { label: 'Raise the stakes', description: 'Aim higher with more support and more pressure.' },
  CAUTIOUS: { label: 'Build for the future', description: 'Commit to a rebuild with clear expectations.' },
};
function CommitmentIcon({ choice }: { choice: keyof typeof names }) {
  return <svg viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    {choice === 'STANDARD' ? <><path d="M16 3 26 7v8c0 7-10 14-10 14S6 22 6 15V7Z" /><path d="m11 15 3 3 7-7" /></>
      : choice === 'AGGRESSIVE' ? <><path d="M10 4h12v9a6 6 0 0 1-12 0Z" /><path d="M10 7H5v4a6 6 0 0 0 6 6m11-10h5v4a6 6 0 0 1-6 6M16 19v7m-6 2h12" /></>
        : <><path d="M16 28V15M16 20C6 20 4 13 5 7c8-1 13 4 11 13Zm0-5C16 7 21 3 28 4c1 7-4 12-12 11Z" /></>}
  </svg>;
}
export function OwnerChoices({ office }: { office: OwnerOfficeDto }) {
  const choiceId = useId();
  const [error, setError] = useState(''), [pending, start] = useTransition();
  const requestId = useRef<string | null>(null);
  return <div className="owner-choices">{office.options.map(o => <section key={o.choice} className={`owner-choice owner-choice-${o.choice.toLowerCase()}`} aria-labelledby={`${choiceId}-${o.choice}`}>
    <div className="owner-choice-intro"><span className="owner-choice-icon"><CommitmentIcon choice={o.choice} /></span><div><p className="owner-choice-kicker">{themes[o.choice].label}</p><h3 id={`${choiceId}-${o.choice}`}>{names[o.choice]}</h3></div></div>
    <p className="owner-choice-description">{themes[o.choice].description}</p>
    <ul className="owner-choice-goals">{o.goals.map(g => <li key={g.category}>{g.label}</li>)}</ul>
    <div className="owner-choice-terms"><span>Trust {o.trustDelta >= 0 ? '+' : ''}{o.trustDelta}</span><span>Failure penalty ×{o.penaltyMultiplier}</span></div>
    {o.choice === 'AGGRESSIVE' && <p className="owner-choice-bonus">Staff budget +15% (${Math.round((office.budget ?? 0) * .15).toLocaleString('en-US')}) immediately, for this season. Bonus does not compound at rollover.</p>}
    {o.reason && <p className="owner-choice-reason">{o.reason}</p>}
    <button type="button" className="owner-choice-accept" disabled={!o.available || pending} onClick={() => start(async () => {
      requestId.current ??= crypto.randomUUID();
      const result = await ownerAction('commit', { choice: o.choice, stateVersion: office.stateVersion, requestId: requestId.current });
      setError(result.error ?? '');
    })}>{pending ? 'Saving commitment…' : `Accept ${names[o.choice]}`}</button>
  </section>)}{error && <p role="alert" className="owner-choice-error">{error} Reopen the Owner’s Office to refresh stale terms.</p>}</div>;
}
export function OwnerOpener({ office }: { office: OwnerOfficeDto | null }) {
  const dialog = useRef<HTMLDialogElement>(null);
  // The title screen and its menus (new/load/settings) sit outside the franchise: the boardroom opens on entering it.
  const inMenu = (usePathname() ?? '').startsWith('/menu');
  const pending = !inMenu && !!office?.options.length;
  useEffect(() => { if (pending && !dialog.current?.open) dialog.current?.showModal(); }, [pending]);
  if (!pending || !office) return null;
  return <dialog ref={dialog} aria-labelledby="owner-opener-title" aria-describedby="owner-opener-help" onCancel={e => e.preventDefault()} className="owner-opener">
    <p className="text-xs uppercase tracking-widest text-muted">Preseason boardroom · {office.package?.season}</p>
    <h2 id="owner-opener-title" className="mb-2 text-2xl font-semibold">Your season. Your commitment.</h2>
    <p id="owner-opener-help" className="owner-opener-help">Choose one commitment for the season. Each sets three goals for your team. You can review your choice and its terms in the Owner’s Office.</p>
    <OwnerChoices office={office} />
  </dialog>;
}
