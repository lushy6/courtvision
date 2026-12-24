'use client';

import type { OffseasonOptionDto } from '@nba/server/api';
import Link from 'next/link';
import { useState, useTransition } from 'react';
import { playerPath } from '../../lib/api';
import { decideOptionAction } from '../../lib/offseason-actions';
import { PlayerPhoto } from '../media';
import { Money, TableScroll } from '../ui';

const TYPE_LABEL: Record<OffseasonOptionDto['optionType'], string> = {
  TEAM: 'Team option', ROOKIE_TEAM_OPTION: 'Rookie-scale team option', PLAYER: 'Player option', ETO: 'Early termination',
};
const STATUS: Record<OffseasonOptionDto['status'], { text: string; tone: string }> = {
  PENDING: { text: 'Pending', tone: 'warning' },
  EXERCISED: { text: 'Exercised', tone: 'positive' },
  DECLINED: { text: 'Declined', tone: 'muted' },
  DEADLINE_PASSED: { text: 'Deadline passed', tone: 'danger' },
  OUTCOME_NOT_RECORDED: { text: 'Outcome not recorded', tone: 'danger' },
};

export function OptionStatusBadge({ status }: { status: OffseasonOptionDto['status'] }) {
  return <span className={`badge ${STATUS[status].tone}`}>{STATUS[status].text}</span>;
}

/**
 * Your next-season options. Only rows the server marks actionable get controls; each decision is
 * final, so it takes a confirm step. Everything else explains who decides and why.
 */
export function DecisionList({ options, seasonLabel, compact = false }: { options: OffseasonOptionDto[]; seasonLabel: string; compact?: boolean }) {
  const [confirming, setConfirming] = useState<{ id: string; exercise: boolean } | null>(null);
  const [message, setMessage] = useState<{ tone: 'positive' | 'danger'; text: string } | null>(null);
  const [pending, start] = useTransition();

  const submit = (o: OffseasonOptionDto, exercise: boolean) => start(async () => {
    setMessage(null);
    const r = await decideOptionAction(o.contractYearId, exercise);
    setConfirming(null);
    if ('error' in r) setMessage({ tone: 'danger', text: r.error });
    else setMessage({ tone: 'positive', text: `${o.playerName}: ${seasonLabel} option ${r.exercised ? 'exercised' : 'declined'}${r.applied ? '.' : ' (already recorded).'}` });
  });
  const feedback = message && <p className={message.tone} role={message.tone === 'danger' ? 'alert' : 'status'}>{message.text}</p>;
  function decision(o: OffseasonOptionDto) {
    if (!o.actionable) return <span className="muted">{o.note}</span>;
    const c = confirming?.id === o.contractYearId ? confirming : null;
    if (c) return <div className="option-confirm" role="group" aria-label={`Confirm decision for ${o.playerName}`}>
      <span>{c.exercise ? `Keep ${o.playerName} for ${seasonLabel}?` : `Let ${o.playerName} go after this season?`} This is final.</span>{' '}
      <button type="button" className={c.exercise ? 'primary-button' : undefined} disabled={pending} onClick={() => submit(o, c.exercise)}>{pending ? 'Saving…' : c.exercise ? 'Confirm exercise' : 'Confirm decline'}</button>{' '}
      <button type="button" disabled={pending} onClick={() => setConfirming(null)}>Cancel</button>
    </div>;
    return <div className="flex flex-wrap gap-2" role="group" aria-label={`Decision for ${o.playerName}`}>
      <button type="button" disabled={pending} onClick={() => setConfirming({ id: o.contractYearId, exercise: true })}>Exercise</button>
      <button type="button" disabled={pending} onClick={() => setConfirming({ id: o.contractYearId, exercise: false })}>Decline</button>
    </div>;
  }

  if (!options.length) return <div className="lottery-copy"><p>Your team has no option years for {seasonLabel}.</p></div>;
  if (compact) return <div className="mx-4 my-3 grid gap-2 rounded-lg border border-line p-3 text-sm">
    {options.map(o => <div key={o.contractYearId} className="grid gap-2 sm:flex sm:flex-wrap sm:items-center sm:justify-between">
      <div className="space-y-1"><p className="font-semibold">{seasonLabel} {TYPE_LABEL[o.optionType].toLowerCase()}</p>
        <p className="text-xs text-muted">Deadline <time dateTime={o.deadline}>{o.deadline}</time> · <OptionStatusBadge status={o.status} /></p></div>
      <div>{decision(o)}</div>
    </div>)}
    {feedback}
  </div>;
  return <>
    <TableScroll><table>
      <caption className="sr-only">Your {seasonLabel} contract options and decisions</caption>
      <thead><tr><th scope="col">Player</th><th scope="col">Option</th><th scope="col" className="numeric">{seasonLabel} salary</th><th scope="col" className="numeric">Cap hit</th><th scope="col">Deadline</th><th scope="col">Status</th><th scope="col">Decision</th></tr></thead>
      <tbody>{options.map((o) => {
        return <tr key={o.contractYearId} id={`option-${o.contractYearId}`}>
          <th scope="row"><Link href={playerPath(o.playerId)} className="inline-flex items-center gap-2.5">
            <PlayerPhoto id={o.playerId} name={o.playerName} teamId={o.teamId} size={34} />
            <span>{o.playerName}</span>
          </Link></th>
          <td>{TYPE_LABEL[o.optionType]}</td>
          <td className="numeric"><Money value={o.baseSalary} /></td>
          <td className="numeric"><Money value={o.capHit} /></td>
          <td><time dateTime={o.deadline}>{o.deadline}</time><br /><small className="muted">{o.deadlineSource === 'CONTRACT' ? 'Contract date' : 'League calendar default'}</small></td>
          <td><OptionStatusBadge status={o.status} /></td>
          <td>{decision(o)}</td>
        </tr>;
      })}</tbody>
    </table></TableScroll>
    {feedback && <div className="lottery-copy">{feedback}</div>}
  </>;
}
