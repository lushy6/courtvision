import type { FrontOfficeDraftDto, FrontOfficeTasksDto, InboxMessageDto, MedicalLink, RotationReviewTask, TeamSummaryDto } from '@nba/server/api';
import Link from 'next/link';
import { deadlineItems, inboxActivity, pinnedItems, taskGroups, type FrontOfficeData } from '../../lib/front-office-feed';
import { RotationTaskRow } from './rotation-task';
import { MarkReviewedButton } from './mark-reviewed';

type Props = {
  team: TeamSummaryDto | undefined; inbox: InboxMessageDto[]; currentDate: string | null;
  tasks?: readonly RotationReviewTask[]; medicalLinks?: Readonly<Record<string, MedicalLink>>; draft?: FrontOfficeDraftDto | null;
  deadlines?: readonly FrontOfficeTasksDto['deadlines'][number][];
} & Pick<FrontOfficeData, 'extensions' | 'draftRumors'>;

/**
 * Front Office: "What needs my attention before Continue?" One row model drives the desktop rail and the
 * narrow-screen drawer. Advisory only: server deadline gates still decide whether Continue can run.
 */
export function TaskHub(props: Props) {
  return <aside aria-label="Front Office Task Hub" className="hidden min-h-0 flex-col glass-strong border-y-0 border-l-0 lg:flex">
      {/* The team logo lives in the top bar; the rail only needs a quiet section label. */}
      <h2 className="px-4 pt-4 pb-2.5 text-[11px] font-semibold uppercase tracking-wider text-muted">Front Office</h2>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain"><FrontOfficeBody {...props} /></div>
    </aside>;
}

/** Narrow screens (the rail column is hidden below lg): the same rows in a drawer, rendered outside the rail. */
export function FrontOfficeDrawer(props: Props) {
  const pinned = pinnedItems(props.team, { tasks: props.tasks ?? [], draft: props.draft ?? null, deadlines: props.deadlines ?? [] }, props.inbox, props.currentDate);
  return <>
    {/* Narrow screens: the same rows in a drawer, so active tasks stay reachable without the rail. */}
    {props.currentDate !== null && <details className="group/fo fixed bottom-4 left-4 z-40 flex flex-col-reverse items-start lg:hidden">
      <summary aria-label={`Front Office${pinned.length ? `: ${pinned.length} item${pinned.length === 1 ? ' needs' : 's need'} attention` : ''}`}
        className="press flex cursor-pointer list-none items-center gap-2 rounded-full glass-strong px-3.5 py-2 text-[13px] font-semibold text-fg shadow-lg [&::-webkit-details-marker]:hidden">
        Front Office
        {pinned.length > 0 && <span className="rounded-full bg-ochre/20 px-1.5 font-mono text-[11px] leading-5 tabular-nums text-ochre">{pinned.length}</span>}
      </summary>
      <div className="mb-2 max-h-[70vh] w-[min(22rem,calc(100vw-2rem))] overflow-y-auto overscroll-contain rounded-[var(--radius-panel)] glass-strong">
        <FrontOfficeBody {...props} />
      </div>
    </details>}
  </>;
}

function FrontOfficeBody({ team, inbox, currentDate, tasks = [], medicalLinks = {}, draft = null, deadlines = [], extensions, draftRumors }: Props) {
  const activity = currentDate === null ? [] : inboxActivity(inbox, currentDate, 6, medicalLinks);
  const fo = { tasks, draft, deadlines, extensions, draftRumors };
  const pinned = currentDate !== null ? pinnedItems(team, fo, inbox, currentDate) : [];
  const groups = taskGroups(team, fo, pinned);
  const overflowDeadlines = currentDate ? deadlineItems(fo, inbox, currentDate).filter(d => !pinned.some(p => p.id === d.id)) : [];
  const itemRow = 'group/item flex items-start gap-2.5 rounded-[var(--radius-control)] px-2 py-1.5 text-[13px]';
  return <>
    {currentDate !== null && <section aria-label="Needs attention" className="px-3 pb-2">
      {pinned.length
        ? <ul className="space-y-0.5 rounded-[var(--radius-panel)] glass-flat p-1.5">
          {pinned.map((p) => p.rotation
            ? <RotationTaskRow key={p.id} task={p.rotation} />
            : p.deadline ? <DeadlineRow key={p.id} deadline={p.deadline} />
            : <li key={p.id}><Link href={p.href} className={`${itemRow} press hover:bg-white/[.05]`}>
              <span aria-hidden="true" className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full bg-ochre" />
              <span className="flex-1 leading-snug text-soft group-hover/item:text-fg">{p.text}</span>
              {p.due && <span className="font-mono text-[11px] tabular-nums text-muted">{shortDate(p.due)}</span>}
            </Link></li>)}
        </ul>
        : <p className="px-1 py-1 text-xs text-muted">Nothing needs your attention before Continue.</p>}
    </section>}

    <div className="space-y-1.5 px-3 pb-3">
      {overflowDeadlines.length > 0 && <details open={overflowDeadlines.some(d => d.status === 'Due today')} className="rounded-[var(--radius-panel)] glass-flat">
        <summary className="cursor-pointer px-3 py-2 text-[13px] font-semibold">Contract deadlines ({overflowDeadlines.length})</summary>
        <ul className="border-t border-line p-1.5">{overflowDeadlines.map(d => <DeadlineRow key={d.id} deadline={d} />)}</ul>
      </details>}
      {groups.map((g) => <details key={g.id} open={g.urgent} className="group rounded-[var(--radius-panel)] glass-flat">
        <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2.5 text-[13px] font-semibold text-fg [&::-webkit-details-marker]:hidden">
          {g.urgent && <span aria-label="Needs attention" className="h-1.5 w-1.5 shrink-0 rounded-full bg-ochre" />}
          <span className="flex-1">{g.title}</span>
          <span className="rounded-full bg-white/[.07] px-1.5 font-mono text-[11px] leading-5 tabular-nums text-soft">{g.items.length + (g.live?.length ?? 0)}</span>
          <svg aria-hidden="true" viewBox="0 0 12 12" className="h-3 w-3 text-muted transition-transform group-open:rotate-180 motion-reduce:transition-none"><path d="M2 4l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>
        </summary>
        <ul className="border-t border-line p-1.5">
          {g.live?.map((t) => <RotationTaskRow key={t.id} task={t} />)}
          {g.items.map((item) => {
            const body = <>
              <span aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded-full border-[1.5px] border-line-strong" />
              <span className="min-w-0 flex-1 break-words leading-snug text-soft group-hover/item:text-fg">
                {item.text}
                {item.source && item.date && <span className="mt-1 block text-[11px] text-muted">{item.source} · <time dateTime={item.date}>{shortDate(item.date)}</time></span>}
              </span>
              {item.href && <span aria-hidden="true" className="text-muted transition-transform group-hover/item:translate-x-0.5 motion-reduce:transition-none">›</span>}
            </>;
            return <li key={item.id ?? item.text}>
              {item.href
                ? <Link href={item.href} className={`${itemRow} press hover:bg-white/[.05]`}>{body}</Link>
                : <div className={itemRow}>{body}</div>}
            </li>;
          })}
        </ul>
      </details>)}
    </div>

    <div className="flex items-center justify-between border-t border-line px-4 pt-3 pb-2">
      <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted">Activity</h3>
      {currentDate !== null && <Link href="/inbox" className="text-[11px] text-soft hover:text-fg">Inbox ›</Link>}
    </div>
    <div className="px-2 pb-4">
      {activity.length === 0 ? <p className="px-2 py-2 text-xs text-muted">No activity yet.</p> : <ol className="divide-y divide-line">
        {activity.map((a) => {
          const body = <>
            <span aria-hidden="true" className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-muted" />
            <span className="min-w-0 flex-1">
              <span className="block text-xs leading-snug text-soft group-hover/act:text-fg">{a.headline}</span>
              {!a.markReviewed && <span className="mt-0.5 block text-[11px] leading-snug text-muted">{[a.detail, a.ago].filter(Boolean).join(' · ')}</span>}
            </span>
            <span aria-hidden="true" className="text-xs text-muted group-hover/act:text-fg">›</span>
          </>;
          const row = 'group/act flex items-start gap-2.5 rounded-[var(--radius-control)] px-2 py-2';
          // Medical report: expandable source details with the same destinations as its task (or the coach's plan).
          if (a.medical) return <li key={a.id} className="py-1">
            <details className="group/med">
              <summary className={`${row} cursor-pointer list-none hover:bg-white/[.04] [&::-webkit-details-marker]:hidden`} aria-label={`Medical report: ${a.headline}`}>{body}</summary>
              <div className="space-y-1.5 px-2 pb-2 pl-9 text-[11px] text-soft">
                {a.medical.body.split('\n').filter(Boolean).map((line, i) => <p key={i}>{line}</p>)}
                <p className="flex flex-wrap gap-x-3">{a.medical.links.map((l) => <Link key={l.label} href={l.href} className="text-soft hover:text-fg">{l.label} ›</Link>)}</p>
              </div>
            </details>
          </li>;
          return <li key={a.id} className="py-1">
            <Link href={a.action.href} title={a.action.label} className={`${row} hover:bg-white/[.04]`}>{body}</Link>
            {a.markReviewed && <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 pr-2 pb-1 pl-6">
              <span className="text-[11px] text-muted">{a.ago}</span>
              <MarkReviewedButton id={a.id} label={a.headline} />
            </div>}
          </li>;
        })}
      </ol>}
    </div>
  </>;
}

const shortDate = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

function DeadlineRow({ deadline }: { deadline: ReturnType<typeof deadlineItems>[number] }) {
  return <li className="space-y-0.5 px-2 py-1.5 text-xs">
    <Link href={deadline.href} className="block font-medium text-fg hover:underline">{deadline.text}</Link>
    <p className={deadline.status === 'Due today' ? 'text-ochre' : 'text-muted'}>{deadline.status} · <time dateTime={deadline.due}>{shortDate(deadline.due)}</time></p>
    <p className="text-soft">{deadline.consequence}</p>
    {deadline.detail && <p className="text-muted">{deadline.detail}</p>}
  </li>;
}
