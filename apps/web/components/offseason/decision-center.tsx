import Link from 'next/link';
import { PlayerPhoto } from '../media';
import type { OffseasonDecision } from '../../lib/offseason-decisions';

export interface DecisionDone { label: string; detail: string }
const URGENT = new Set<OffseasonDecision['status']>(['BLOCKING', 'REVIEW', 'ACTION']);
const TONE = { BLOCKING: 'danger', REVIEW: 'danger', ACTION: 'warning', WAITING: 'muted' } as const;
const BADGE = { BLOCKING: 'Blocks advancing', REVIEW: 'Needs review', ACTION: 'Your decision', WAITING: 'Waiting' } as const;

/** The verb on the button says what the destination lets you do, so a click never lands somewhere unexpected. */
function actionLabel(card: OffseasonDecision) {
  if (card.status === 'WAITING') return 'View details';
  if (card.status === 'REVIEW') return 'Review outcome';
  if (card.category.startsWith('RFA')) return 'Match or decline';
  if (card.category.startsWith('Qualifying')) return 'Tender or decline';
  if (card.category.includes('option')) return 'Decide option';
  if (card.category.startsWith('Round')) return 'Open draft room';
  return 'Review';
}

function Row({ card, primary }: { card: OffseasonDecision; primary: boolean }) {
  return <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
    {card.playerId && <PlayerPhoto id={card.playerId} name={card.title} size={36} />}
    <div className="min-w-0 flex-1 basis-56">
      <p className="m-0 flex flex-wrap items-center gap-2 font-semibold">{card.title}<span className={`badge ${TONE[card.status]}`}>{BADGE[card.status]}</span></p>
      <p className="m-0 mt-0.5 text-xs text-muted">{card.category} · {card.dateLabel}{card.date && <>: <time dateTime={card.date}>{card.date}</time></>}</p>
      <p className="m-0 mt-1 break-words text-sm text-soft">{card.detail}</p>
    </div>
    <Link className={primary ? 'button-link primary-button' : 'button-link'} href={card.href}>{actionLabel(card)}</Link>
  </li>;
}

export function DecisionCenter({ view, done = [], canAdvance = false }: { view: { cards: OffseasonDecision[]; attentionCount: number }; done?: DecisionDone[]; canAdvance?: boolean }) {
  const urgent = view.cards.filter(c => URGENT.has(c.status));
  const waiting = view.cards.filter(c => !URGENT.has(c.status));
  const next = urgent[0];
  return <section id="decision-center" className="panel scroll-mt-4" aria-labelledby="decision-center-title">
    <div className="panel-heading"><h2 id="decision-center-title">Offseason Decision Center</h2>
      <p>{urgent.length ? `${urgent.length} need${urgent.length === 1 ? 's' : ''} you` : 'Nothing needs you'}{waiting.length ? ` · ${waiting.length} waiting` : ''}</p></div>
    <div className={`mx-4 mt-4 rounded-lg border p-3 text-sm ${next?.status === 'BLOCKING' ? 'border-red-400/40' : next ? 'border-amber-300/30' : 'border-emerald-400/25'}`} role="status">
      {next
        ? <p className="m-0"><strong>{next.status === 'BLOCKING' ? 'Next required action: ' : 'Next: '}</strong>{next.title}, {next.category.toLowerCase()}. {next.status === 'BLOCKING' ? 'The calendar cannot move until you decide.' : 'Decide before the deadline.'}</p>
        : <p className="m-0">{canAdvance ? 'No pending decisions. You can advance the calendar.' : 'No pending decisions. Calendar requirements still apply; see readiness below.'}</p>}
    </div>
    {urgent.length > 0 && <ul className="m-0 list-none divide-y divide-line p-0 pt-2" aria-label="Decisions that need you">{urgent.map((c, i) => <Row key={c.id} card={c} primary={i === 0} />)}</ul>}
    {waiting.length > 0 && <details className="mx-4 mt-3 rounded-lg border border-line">
      <summary className="cursor-pointer px-3 py-2 text-sm text-muted">Waiting on players or the calendar ({waiting.length})</summary>
      <ul className="m-0 list-none divide-y divide-line p-0">{waiting.map(c => <Row key={c.id} card={c} primary={false} />)}</ul>
    </details>}
    {done.length > 0 && <details className="offseason-task-complete mx-4 mt-3 rounded-lg border">
      <summary className="cursor-pointer px-3 py-2 text-sm"><span className="badge positive">Done</span> {done.length} section{done.length === 1 ? '' : 's'} complete</summary>
      <ul className="m-0 list-none p-3 pt-0 text-sm text-muted">{done.map(d => <li key={d.label}><strong className="text-soft">{d.label}</strong> · {d.detail}</li>)}</ul>
    </details>}
    <div className="pb-4" />
  </section>;
}
