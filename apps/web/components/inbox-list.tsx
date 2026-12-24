'use client';

import type { InboxMessageDto } from '@nba/server/api';
import Link from 'next/link';
import { useEffect, useState, useTransition } from 'react';
import { dismissDeadlineReminderAction, markAllReadAction, markReadAction } from '../lib/actions';
import { allStarRoster, InboxAllStarRoster, inboxArt, InboxRookieContracts, rookieContractReport } from './inbox-art';

const CATEGORY: Record<string, string> = { MEDIA: 'Media', STAFF: 'Staff', LEAGUE: 'League', OWNER: 'Owner', AGENT: 'Agent', TRADE: 'Trade', MEDICAL: 'Medical', INJURY: 'Medical' };

const FILTERS = [['ALL', 'All'], ['UNREAD', 'Unread'], ['PRIORITY', 'Pending deadlines'], ['TRADE', 'Trades'], ['MEDIA', 'News'], ['STAFF', 'Staff'], ['LEAGUE', 'League'], ['OWNER', 'Owner'], ['AGENT', 'Agents'], ['MEDICAL', 'Medical']] as const;
export function filterInbox(messages: InboxMessageDto[], filter: string) {
  return messages.filter(m => filter === 'ALL' || (filter === 'UNREAD' ? !m.read : filter === 'PRIORITY' ? !!m.deadlineReminder && !m.deadlineReminder.resolved : filter === 'MEDICAL' ? m.category === 'MEDICAL' || m.category === 'INJURY' : m.category === filter));
}

/** Two-pane mail view: list on the left, the open message on the right. Opening marks it read. */
export function InboxList({ messages }: { messages: InboxMessageDto[] }) {
  const [openId, setOpenId] = useState(messages[0]?.id ?? null);
  const [pending, start] = useTransition();
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('ALL');
  const visible = filterInbox(messages, filter);
  const current = messages.find((m) => m.id === openId) ?? null;
  const art = current && inboxArt(current);
  const roster = current && allStarRoster(current);
  const rookieReport = current && rookieContractReport(current);

  // Whatever message is on screen counts as read, including the one opened by default.
  useEffect(() => {
    if (current && !current.read) start(() => markReadAction(current.id));
  }, [current]);

  const open = (m: InboxMessageDto) => { setError(''); setOpenId(m.id); };
  const unread = messages.filter((m) => !m.read).map((m) => m.id);

  return <><div role="group" aria-label="Filter messages" className="mb-4 flex flex-wrap gap-1 rounded-xl border border-white/10 bg-white/[.025] p-1">{FILTERS.map(([value, text]) => {
    const count = filterInbox(messages, value).length;
    return <button key={value} type="button" aria-pressed={filter === value} onClick={() => { setFilter(value); setOpenId(null); setError(''); }} className={`rounded-lg border-0 px-3 py-2 text-xs font-medium ${filter === value ? 'bg-fg text-bg' : 'bg-transparent text-muted hover:bg-white/5 hover:text-fg'}`}>{text}<span className="ml-1.5 tabular-nums opacity-60">{count}</span></button>;
  })}</div>{unread.length > 0 && <div className="mb-3 flex justify-end">
    <button type="button" disabled={pending} className="press rounded-full btn-glass px-4 py-1.5 text-sm text-soft hover:text-fg disabled:opacity-40" onClick={() => start(() => markAllReadAction())}>{pending ? 'Marking…' : `Mark all read (${unread.length})`}</button>
  </div>}<div className="inbox">
    <ul className="inbox-list" aria-label="Messages">{!visible.length && <li className="p-5 text-sm text-muted">No messages match this filter.</li>}{visible.map((m) => <li key={m.id}>
      <button type="button" className={`inbox-item${m.id === openId ? ' active' : ''}${m.read ? '' : ' unread'}`} aria-current={m.id === openId || undefined} onClick={() => open(m)}>
        <span className={`inbox-cat cat-${m.category.toLowerCase()}`}>{m.deadlineReminder && !m.deadlineReminder.resolved ? 'High priority · blocks Continue' : CATEGORY[m.category] ?? m.category}</span>
        <span className="inbox-subject">{m.subject}</span>
        <span className="inbox-meta">{m.from} · <time dateTime={m.date}>{m.date}</time></span>
      </button>
    </li>)}</ul>
    <article className="inbox-message panel" aria-live="polite">{current ? <>
      <header className="flex flex-wrap items-center justify-between gap-x-5 gap-y-3">
        <div className="min-w-0 flex-1 basis-52">
          <span className={`inbox-cat cat-${current.category.toLowerCase()}`}>{CATEGORY[current.category] ?? current.category}</span>
          <h2>{current.subject}</h2>
          <p className="muted">From {current.from} · <time dateTime={current.date}>{current.date}</time></p>
        </div>
        {art && <img src={art.src} alt={art.alt} className={`h-auto shrink-0 object-contain ${art.wide ? 'w-28 sm:w-36' : 'w-16 sm:w-20'}`} />}
      </header>
      {rookieReport ? <InboxRookieContracts report={rookieReport} /> : roster ? <InboxAllStarRoster groups={roster} /> : <div className="inbox-body">{current.body.split('\n').filter(line => !current.deadlineReminder || !line.startsWith('Continue is blocked until')).map((line, i) => (line.trim() ? <p key={i}>{line}</p> : <br key={i} />))}
        {current.deadlineReminder?.kind === 'GUARANTEE' && <p>This reminder is for the salary guarantee. Team options have their own decision deadline.</p>}
      </div>}
      {current.deadlineReminder && <section className="mt-5 rounded-xl border border-white/10 bg-white/[.025] p-4" aria-label="Contract deadline actions">
        <p className="text-xs font-medium uppercase tracking-wide text-muted">Deadline <time dateTime={current.deadlineReminder.deadline}>{current.deadlineReminder.deadline}</time></p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Link className="inline-flex items-center justify-center rounded-full border border-white/20 bg-white/10 px-4 py-2 text-sm font-semibold text-fg hover:bg-white/15" href={`${current.deadlineReminder.href}#contract`}>{current.deadlineReminder.kind === 'GUARANTEE' ? 'Review salary guarantee' : 'Review contract'} <span aria-hidden="true" className="ml-2">›</span></Link>
          {!current.deadlineReminder.resolved && <button type="button" className="border border-white/10 bg-transparent px-4 py-2 text-sm font-medium text-soft hover:bg-white/[.05]" disabled={pending} aria-label="Dismiss reminder and allow Continue without making a contract decision" onClick={() => start(async () => { setError(''); const result = await dismissDeadlineReminderAction(current.id); if (result.error) setError(result.error); })}>{pending ? 'Dismissing…' : 'Dismiss reminder'}</button>}
        </div>
        {current.deadlineReminder.resolved ? <p role="status" className="mt-3 text-xs text-muted">{current.deadlineReminder.dismissed ? 'Explicitly dismissed; Continue is allowed.' : 'This reminder no longer blocks Continue.'}</p>
          : <p className="mt-3 max-w-prose text-xs leading-relaxed text-muted">Reading this message does not dismiss it. Dismissing allows Continue and lets the deadline pass without changing the contract.</p>}
        {error && <p role="alert" className="mt-3 text-sm text-brick">{error}</p>}
      </section>}
      {current.gameId && <Link className="button-link" href={`/games/${encodeURIComponent(current.gameId)}`}>Open box score ›</Link>}
      {current.coachingHref && <Link className="button-link" href={current.coachingHref}>Review coaching and contract terms</Link>}
      {current.rosterHref && <Link className="button-link" href={current.rosterHref}>Open roster and hardship options ›</Link>}
      {art?.link && <Link className="button-link" href={art.link.href}>View {art.link.label} ›</Link>}
    </> : <p className="panel-note">Select a message.</p>}</article>
  </div></>;
}
