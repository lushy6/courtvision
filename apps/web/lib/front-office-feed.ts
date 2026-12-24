import type { FrontOfficeDraftDto, FrontOfficeTasksDto, InboxMessageDto, MedicalLink, RotationReviewTask, TeamSummaryDto } from '@nba/server/api';
import { STANDARD_MAX, TWO_WAY_MAX } from './cap';

/** `live`: server-derived actionable tasks (stable ids), rendered above the group's static items. */
export type TaskGroup = { id: string; title: string; urgent: boolean; items: { id?: string; text: string; href?: string; source?: string; date?: string }[]; live?: RotationReviewTask[] };
type ActivityItem = {
  id: string; headline: string; detail: string; ago: string;
  action: { label: string; href: string };
  /** Medical report: the full staff note and its links (task / coach's plan only when the server matched it). */
  medical?: { body: string; links: { label: string; href: string }[] };
  /** Unread game recap: a separate "Mark reviewed" control (inbox read state); the row itself opens the box score. */
  markReviewed?: boolean;
};

const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** Real feed: the newest inbox messages, aged against the franchise date (not wall-clock time). */
export function inboxActivity(messages: InboxMessageDto[], currentDate: string, limit = 6, links: Readonly<Record<string, MedicalLink>> = {}): ActivityItem[] {
  return [...messages].sort((a, b) => b.date.localeCompare(a.date)).slice(0, limit).map((m) => {
    const d = daysBetween(m.date, currentDate);
    return {
      id: m.id,
      headline: m.subject,
      detail: m.from,
      ago: d <= 0 ? 'today' : d === 1 ? 'yesterday' : `${d}d ago`,
      action: links[m.id] ? { label: links[m.id]!.label, href: links[m.id]!.href } : m.gameId ? { label: 'Box score', href: `/games/${encodeURIComponent(m.gameId)}` } : { label: m.read ? 'Open' : 'Read', href: '/inbox' },
      ...(m.category === 'INJURY' ? { medical: { body: m.body, links: [
        ...(links[m.id] ? [{ label: links[m.id]!.label, href: links[m.id]!.href }] : []),
        ...(m.gameId ? [{ label: 'Box score', href: `/games/${encodeURIComponent(m.gameId)}` }] : []),
        { label: 'Inbox', href: '/inbox' },
      ] } } : {}),
      ...(m.id.startsWith('result-') && m.gameId && !m.read ? { markReviewed: true } : {}),
    };
  });
}

/** One actionable row, shared by the pinned list and the groups (never rendered twice). */
type DeadlineItem = { id: string; text: string; href: string; due: string; status: 'Overdue' | 'Due today' | 'Upcoming'; consequence: string; detail: string | undefined };
export type PinnedItem = { id: string; text: string; href: string; due: string | null; rotation?: RotationReviewTask; deadline?: DeadlineItem };
export type FrontOfficeData = {
  tasks: readonly RotationReviewTask[]; draft: FrontOfficeDraftDto | null; deadlines?: readonly FrontOfficeTasksDto['deadlines'][number][];
  extensions?: readonly FrontOfficeTasksDto['extensions'][number][] | undefined;
  draftRumors?: readonly FrontOfficeTasksDto['draftRumors'][number][] | undefined;
};

export function deadlineItems(fo: FrontOfficeData, inbox: readonly InboxMessageDto[], currentDate: string): DeadlineItem[] {
  const items = new Map<string, DeadlineItem>();
  const add = (id: string, text: string, href: string, due: string, detail?: string) => {
    const status = due < currentDate ? 'Overdue' : due === currentDate ? 'Due today' : 'Upcoming';
    const consequence = {
      Overdue: 'The cutoff has passed. You can still review the contract.',
      'Due today': 'Continue stops until you act or dismiss the reminder in the Inbox.',
      Upcoming: 'If you advance through this date, Continue stops for this decision.',
    }[status];
    items.set(id, { id: `deadline:${id}`, text, href, due, status, consequence, detail });
  };
  for (const m of inbox) {
    const r = m.deadlineReminder;
    if (r && !r.dismissed && (!r.resolved || r.expired)) add(m.id, m.subject.replace(/^Deadline today: /, ''), r.href, r.deadline);
  }
  const labels = { GUARANTEE: 'Guarantee decision', EXTENSION: 'Extension cutoff', TWO_WAY: 'Two-way conversion cutoff' };
  for (const d of fo.deadlines ?? []) add(d.id, `${d.name} · ${labels[d.kind]}`, d.href, d.deadline, d.detail);
  return [...items.values()].sort((a, b) => a.due.localeCompare(b.due) || a.id.localeCompare(b.id));
}

/**
 * Up to three current, actionable items, ranked by due date (franchise calendar) then consequence:
 * live rotation reviews, unresolved deadline reminders, and an over-limit roster. Nothing invented.
 */
export function pinnedItems(team: TeamSummaryDto | undefined, fo: FrontOfficeData, inbox: readonly InboxMessageDto[], currentDate: string | null, limit = 3): PinnedItem[] {
  const out: (PinnedItem & { rank: number })[] = [];
  for (const t of fo.tasks) out.push({ id: t.id, rank: 0, due: t.game.date, href: t.href, rotation: t,
    text: `Review rotation: ${t.affected.length === 1 ? t.affected[0]!.name : `${t.affected.length} players`} out ${t.game.home ? 'vs' : 'at'} ${t.game.opponentId}` });
  if (currentDate) for (const d of deadlineItems(fo, inbox, currentDate))
    out.push({ id: d.id, rank: d.status === 'Due today' ? -1 : 1, due: d.due, href: d.href, text: d.text, deadline: d });
  if (team && team.rosterCount > STANDARD_MAX) out.push({ id: `roster-over:${team.id}`, rank: 0, due: currentDate, href: `/teams/${team.id}`,
    text: `Roster over the limit (${team.rosterCount}/${STANDARD_MAX}): waive or trade a player` });
  const key = (d: string | null) => d ?? '9999-12-31';
  return out.sort((a, b) => Number(b.rank === -1) - Number(a.rank === -1)
    || key(a.due).localeCompare(key(b.due)) || a.rank - b.rank || a.id.localeCompare(b.id)).slice(0, limit).map(({ rank: _r, ...x }) => x);
}

/** Groups below the pinned list: only rows backed by saved data; pinned rows are left out; empty groups are dropped. */
export function taskGroups(team: TeamSummaryDto | undefined, fo: FrontOfficeData = { tasks: [], draft: null }, pinned: readonly PinnedItem[] = []): TaskGroup[] {
  const shown = new Set(pinned.map((p) => p.id));
  const groups: TaskGroup[] = [];
  const live = fo.tasks.filter((t) => !shown.has(t.id));
  if (live.length) groups.push({ id: 'tasks', title: 'Tasks', urgent: true, live, items: [] });
  if (team) {
    const id = team.id, open = STANDARD_MAX - team.rosterCount;
    const items: TaskGroup['items'] = [];
    if (open > 0) items.push({ text: `${open} open standard roster spot${open > 1 ? 's' : ''} (${team.rosterCount}/${STANDARD_MAX})`, href: `/teams/${id}/cap-sheet` });
    else if (open < 0 && !shown.has(`roster-over:${id}`)) items.push({ text: `Roster over the limit (${team.rosterCount}/${STANDARD_MAX})`, href: `/teams/${id}` });
    items.push({ text: `Two-way contracts: ${team.twoWayCount}/${TWO_WAY_MAX} slots used`, href: `/teams/${id}` });
    for (const row of fo.extensions ?? []) items.push({ id: row.contractId, text: `${row.name} is extension-eligible`, href: `/extensions/${encodeURIComponent(row.contractId)}` });
    groups.push({ id: 'contracts', title: 'Contract Actions', urgent: open < 0, items });
  }
  const d = fo.draft;
  if (team && d) {
    const id = team.id;
    const items: TaskGroup['items'] = [
      { text: `${d.draftYear} draft: ${d.own.first} first-round, ${d.own.second} second-round pick${d.own.first + d.own.second === 1 ? '' : 's'}`, href: `/teams/${id}/picks` },
      ...d.owed.map((o) => ({ text: `${o.year} round ${o.round} pick owed to ${o.holderId}`, href: `/teams/${id}/picks` })),
      ...(d.frozen ? [{ text: `${d.frozen} pick${d.frozen === 1 ? '' : 's'} frozen (second-apron penalty)`, href: `/teams/${id}/picks` }] : []),
      ...(d.activeScoutingAssignments ? [{ text: `${d.activeScoutingAssignments} active scouting assignment${d.activeScoutingAssignments === 1 ? '' : 's'}`, href: '/draft/scouting' }] : []),
    ];
    groups.push({ id: 'draft-prep', title: 'Draft Prep', urgent: false, items });
  }
  if (team && fo.draftRumors?.length) groups.push({ id: 'draft-rumors', title: 'Draft Rumors', urgent: false,
    items: fo.draftRumors.map(r => ({ id: r.id, text: r.text, source: r.author, date: r.date, href: r.href })) });
  return groups;
}
