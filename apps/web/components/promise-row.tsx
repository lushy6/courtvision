'use client';

import { StepperRow } from './negotiation-editor';
import ne from './negotiation-editor.module.css';

/** Plan 2: one optional minutes promise per agreement. The server preview supplies every rule shown here. */
export const PROMISE_CHOICES = [0, 15, 20, 25, 30] as const;
export type PromiseMinutes = (typeof PROMISE_CHOICES)[number];
export type PromiseTermsDto = { kind: 'ROTATION_MINUTES'; minutes: 15 | 20 | 25 | 30 };
export interface PromiseDisclosureDto { terms: PromiseTermsDto; windowStart: string; windowGames: number; minEligible: number; summary: string; rules: string[]; effect?: string }

export const promiseTerms = (m: PromiseMinutes): PromiseTermsDto | null => m === 0 ? null : { kind: 'ROTATION_MINUTES', minutes: m };

export function PromiseStepper({ minutes, onChange, disabled, unavailable }: { minutes: PromiseMinutes; onChange: (m: PromiseMinutes) => void; disabled?: boolean | undefined; unavailable?: string | undefined }) {
  const i = PROMISE_CHOICES.indexOf(minutes);
  if (unavailable) return <StepperRow label="Promise" display="None" canDec={false} canInc={false} onStep={() => {}} hint={unavailable} />;
  return <StepperRow label="Promise" display={minutes === 0 ? 'None' : `${minutes}+ minutes a game`} canDec={!disabled && i > 0} canInc={!disabled && i < PROMISE_CHOICES.length - 1}
    onStep={(d) => onChange(PROMISE_CHOICES[Math.min(PROMISE_CHOICES.length - 1, Math.max(0, i + d))]!)}
    hint={minutes === 0 ? 'Optional: promise him a minimum role. Kept or broken promises have consequences.' : undefined} />;
}

/** Terms, dates, counting rules and ownership, shown before the promise can be offered. */
export function PromiseDisclosure({ promise, team }: { promise: PromiseDisclosureDto | null | undefined; team: string }) {
  if (!promise) return null;
  return <section aria-label="Minutes promise terms">
    <h3 className={ne.heading}>Minutes promise</h3>
    <p className={ne.muted}>{promise.summary}</p>
    <ul className={ne.muted}>{promise.rules.map((r) => <li key={r}>{r}</li>)}</ul>
    <p className={ne.muted}>{team} owns this promise. Once he agrees, it cannot be withdrawn; it is judged on the saved game record.</p>
    {promise.effect && <p className={ne.muted}>{promise.effect}</p>}
  </section>;
}
