import { displayText } from '../../lib/format';
import type { GmMovesDto } from '@nba/server/api';
import { GradeMovesButton } from './grade-moves-button';

export function SignatureMoves({ history }: { history: GmMovesDto | null }) {
  if (!history) return <section className="mt-7"><h2>Signature Moves</h2><p>Move history unavailable.</p></section>;
  return <section className="mt-7" aria-labelledby="signature-moves"><h2 id="signature-moves" className="text-lg font-semibold">Signature Moves</h2>
    <p className="mt-1 text-sm text-muted">Your trades, signings and draft selections.</p>
    <GradeMovesButton />
    <div className="mt-3 overflow-x-auto rounded-lg border border-white/10"><table className="w-full text-left text-sm">
      <caption className="sr-only">Signature move receipts and stored retrospective grades</caption>
      <thead className="bg-white/5 text-muted"><tr>{['Date', 'Move', 'Players / picks', 'Context', 'Tenure', 'Grade'].map(h => <th key={h} scope="col" className="px-4 py-3">{h}</th>)}</tr></thead>
      <tbody>{history.moves.map(m => <tr key={m.id} className="border-t border-white/10">
        <th scope="row" className="whitespace-nowrap px-4 py-3">{m.date}</th><td className="px-4 py-3">{displayText(m.kind).toLowerCase().replaceAll('_', ' ').replace(/^./, c => c.toUpperCase())}</td>
        <td className="px-4 py-3">{[...m.players, ...m.picks].join(', ') || 'Unavailable'}</td><td className="px-4 py-3">{m.detail ?? 'Unavailable'}</td>
        <td className="px-4 py-3">{m.attributed ? 'Verified' : 'Unavailable'}</td><td className="min-w-64 px-4 py-3">{m.grade?<>
          <strong className="text-lg">{m.grade.letter}</strong><span className="ml-2 text-xs text-muted">{m.grade.score.toFixed(2)} {m.grade.basis==='PLAYER_WS'?'observed WS':'net observed WS'}</span>
          <p className="mt-1 text-xs text-muted">Graded {m.grade.gradedOn} · {m.grade.evaluationSeason}–{String(m.grade.evaluationSeason+1).slice(-2)}</p>
          <details className="mt-2 text-xs text-muted"><summary>Method &amp; evidence</summary><p className="mt-2 break-all">{displayText(m.grade.method)}</p><p>Production proxy only; not WAR, cost efficiency or causal team wins.</p>
            <p>Original receipt: {m.grade.context.timestamp} · {m.grade.context.phase.replaceAll('_',' ')}</p>
            {m.grade.inputs.map(p=><p key={`${p.side}:${p.playerId}`}>{p.side} {p.playerId}: {p.winShares.toFixed(2)} WS across {p.stints.length} recorded team stints</p>)}<p>Completion receipt: {m.grade.completionReceiptId}</p><p className="mt-1 break-all">Context: {m.grade.contextHash}</p>
          </details>
        </>:<><span>Ungraded</span><p className="mt-1 text-xs text-muted">{m.gradeReason??'Evidence unavailable.'}</p></>}</td>
      </tr>)}</tbody></table>
      {!history.moves.length && <p className="p-4 text-sm text-muted">Your front-office moves will appear here.</p>}
    </div>
    <details className="mt-3 space-y-2 text-xs text-muted"><summary>How grades work</summary>{history.notes.map(n => <p key={n}>{n}</p>)}</details>
  </section>;
}
