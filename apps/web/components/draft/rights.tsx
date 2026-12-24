'use client';

import type { DraftBlocker, DraftRightDto, DraftRightsDto } from '@nba/server/api';
import { useState, useTransition } from 'react';
import Link from 'next/link';
import { draftCpuRookiesAction, draftRenounceRightsAction, draftRetainRightsAction, draftSignRookieAction, draftStashRightsAction } from '../../lib/actions';

const money = (n: number) => `$${(n / 1_000_000).toFixed(2)}M`;
const STATUS_TONE: Record<DraftRightDto['status'], string> = { SIGNED: 'positive', RETAINED: 'neutral', UNSIGNED: 'warning' };

/** Minimal, additive draft-rights panel (C3). The server builds and validates every contract. */
export function DraftRights({ rights }: { rights: DraftRightsDto & { blockers: DraftBlocker[] } }) {
  const [pending, start] = useTransition();
  const [message, setMessage] = useState<{ tone: 'positive' | 'danger' | 'neutral'; text: string } | null>(null);
  const [renouncing, setRenouncing] = useState<string | null>(null);
  const mine = rights.rights.filter((r) => r.isUser);
  const unsigned = mine.filter(r => r.status !== 'SIGNED');
  const signed = mine.filter(r => r.status === 'SIGNED');
  const cpuOpen = rights.rights.some((r) => !r.isUser && r.round === 1 && r.status !== 'SIGNED');
  if (!rights.rights.length) return null;

  const run = (label: string, fn: () => Promise<{ error: string } | object>) => start(async () => {
    const result = await fn();
    setMessage('error' in result ? { tone: 'danger', text: (result as { error: string }).error } : { tone: 'positive', text: label });
  });

  return <section className="panel" aria-labelledby="rights-title">
    <div className="panel-heading"><h2 id="rights-title">Draft rights</h2><Link href="/offseason#decision-center">← Decision Center</Link>
      <p>{rights.blockers.length ? `${rights.blockers.length} item${rights.blockers.length === 1 ? '' : 's'} before the draft is complete` : 'Draft complete'}</p></div>
    <div className="plan-actions">
      <div aria-live="polite">{message && <span className={message.tone}>{message.text}</span>}</div>
      <button type="button" disabled={pending || !cpuOpen} onClick={() => run('CPU teams processed their first-round picks.', draftCpuRookiesAction)}>
        Process CPU rookie contracts</button>
    </div>
    <div className="lottery-copy"><h3>Unsigned Draft Rights / Prospect Reserve</h3>
      <p>Unsigned rights use no roster spot or matching salary. Unsigned first-rounders carry a rookie-scale cap hold unless a no-sign stash election is active; second-round rights have no cap hold.</p>
      <p>Second-round exception deals use no cap room or mid-level exception and include a team option in the final year. Two-way contracts use one of three two-way slots and are excluded from player cap salary. Every signing is rechecked by the league office.</p>
      {mine[0] && <p><Link href={`/teams/${encodeURIComponent(mine[0].teamId)}#development-plan`}>Manage Development League assignments</Link> on your roster page. Assignments open during the regular season.</p>}
    </div>
    <div className="table-scroll"><table>
      <caption className="sr-only">Your drafted players, their rights and contract status</caption>
      <thead><tr><th scope="col">Pick</th><th scope="col">Player</th><th scope="col">Status</th><th scope="col">Cap hold</th><th scope="col">Terms or reason</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
      <tbody>{unsigned.map((r) => <tr key={r.playerId}>
        <td>{r.round === 1 ? `No. ${r.number}` : `Round ${r.round}, pick ${r.number ?? '—'}`}</td>
        <th scope="row">{r.playerName}</th>
        <td className={STATUS_TONE[r.status]}>{r.status.toLowerCase()}</td>
        <td>{r.capHold === null ? 'Unavailable scale' : money(r.capHold)}</td>
        <td className="muted">{r.terms
          ? `${r.terms.salaries.map(money).join(' / ')} (${r.round === 1 ? `${r.terms.scalePct}% of scale, team options years 3–4` : 'team option in final year'}${r.terms.projected ? ', projected cap' : ''}${r.terms.scaleSource?.label ? `. ${r.terms.scaleSource.label}` : r.terms.gameScale ? ', in-game rookie scale' : ''})`
          : r.signBlockedReason ?? r.reason}</td>
        <td><div className="flex flex-wrap items-center gap-2">{r.round === 1 && r.status !== 'SIGNED' && <>
          <button type="button" disabled={pending || !r.terms} title={r.signBlockedReason ?? undefined}
            onClick={() => run(`${r.playerName} signed his rookie-scale contract.`, () => draftSignRookieAction(r.playerId))}>Sign</button>
          {r.status === 'UNSIGNED' && <button type="button" disabled={pending}
            onClick={() => run(`You retained ${r.playerName}'s rights.`, () => draftRetainRightsAction(r.playerId))}>Retain rights</button>}
          {r.canStash && <button type="button" disabled={pending}
            title="No-sign election: removes his cap hold and keeps his rights; he cannot sign until next July 1"
            onClick={() => run(`${r.playerName} is stashed.`, () => draftStashRightsAction(r.playerId))}>Stash overseas</button>}
        </>}{r.round === 2 && <div className="flex flex-wrap gap-2">
          {([3, 4] as const).map(years => <button key={years} type="button" disabled={pending} onClick={() => run(`${r.playerName} signed a ${years}-year second-round exception contract.`, () => draftSignRookieAction(r.playerId, { mechanism: 'SECOND_ROUND_EXCEPTION', years }))}>Second-round exception: {years} years</button>)}
          <button type="button" disabled={pending} onClick={() => run(`${r.playerName} signed a two-way contract.`, () => draftSignRookieAction(r.playerId, { mechanism: 'TWO_WAY_SLOT' }))}>Sign two-way</button>
          {r.status === 'UNSIGNED' && <button type="button" disabled={pending} onClick={() => run(`You retained ${r.playerName}'s rights.`, () => draftRetainRightsAction(r.playerId))}>Retain unsigned rights</button>}
        </div>}
          {renouncing === r.playerId ? <div className="flex basis-full flex-wrap items-center gap-2" role="group" aria-label={`Renounce ${r.playerName}'s rights`}>
            <p className="basis-full">This permanently releases {r.playerName} as an unrestricted free agent and removes his draft cap hold.</p>
            <button type="button" disabled={pending} onClick={() => setRenouncing(null)}>Cancel renunciation</button>
            <button type="button" disabled={pending} onClick={() => run(`You renounced ${r.playerName}'s draft rights.`, () => draftRenounceRightsAction(r.playerId))}>Confirm renounce rights</button>
          </div> : <button type="button" disabled={pending} onClick={() => setRenouncing(r.playerId)}>Renounce rights</button>}
        </div></td>
      </tr>)}</tbody>
    </table></div>
    {!unsigned.length && <p className="lottery-copy">No unsigned draft rights in this view.</p>}
    {signed.length > 0 && <details className="lottery-copy"><summary>Signed rookies ({signed.length})</summary><ul>{signed.map(r => <li key={r.playerId}>{r.playerName}: {r.reason}</li>)}</ul></details>}
  </section>;
}
