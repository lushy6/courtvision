import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { InboxMessageDto, RotationReviewTask, TeamSummaryDto } from '@nba/server/api';
import { describe, expect, it, vi } from 'vitest';
import { inboxActivity, pinnedItems, taskGroups } from '../../lib/front-office-feed';
import { RotationTaskRow } from './rotation-task';
import { FrontOfficeDrawer, TaskHub } from './task-hub';

vi.mock('../../lib/front-office-actions', () => ({ confirmRotationReviewAction: vi.fn() }));
vi.mock('../../lib/actions', () => ({ markReadAction: vi.fn() }));

const task: RotationReviewTask = {
  id: 'rotation-review:BOS:g1', kind: 'ROTATION_REVIEW', teamId: 'BOS', mode: 'MANUAL', eventKey: 'inj-g0-p1',
  game: { id: 'g1', date: '2026-11-03', opponentId: 'NYK', opponentName: 'New York Sentinels', home: true },
  affected: [{ playerId: 'p1', name: 'Jay Test', role: 'STARTER', status: 'Out (ankle)', expectedReturn: '2026-11-20', eventId: 'inj-g0-p1', messageId: 'injury-g0-p1' }],
  confirm: { allowed: true }, href: '/teams/BOS/tactics#rotation',
};
const msg = (id: string, gameId: string | null = null) => ({ id, date: '2026-11-02', subject: id, from: 'Medical staff', read: false, gameId } as unknown as InboxMessageDto);

describe('Front Office rotation task (sidebar slice 1)', () => {
  const team = { id: 'BOS', rosterCount: 16, twoWayCount: 2 } as TeamSummaryDto;
  const draft = { draftYear: 2027, own: { first: 1, second: 0 }, owed: [{ pickId: 'k', year: 2028, round: 2, holderId: 'OKC' }], frozen: 0 };
  const reminder = { ...msg('deadline-x'), subject: 'Trade deadline in 5 days', deadlineReminder: { href: '/trades', deadline: '2027-02-05', kind: 'TRADE', resolved: false, dismissed: false } } as InboxMessageDto;
  it('renders eligibility and sourced draft rumors in both sidebar layouts', () => {
    const props = { team: { ...team, rosterCount: 15 }, inbox: [], currentDate: '2026-11-02', extensions: [{ contractId: 'c/1', name: 'Jay Test' }],
      draftRumors: [{ id: 'r1', author: 'League Insider', date: '2026-11-01', text: 'New York might move its first pick.', href: '/teams/NYK/picks' }] };
    for (const layout of [TaskHub, FrontOfficeDrawer]) {
      const html = renderToStaticMarkup(createElement(layout, props));
      expect(html).toContain('Jay Test is extension-eligible');
      expect(html).toContain('href="/extensions/c%2F1"');
      expect(html).toContain('Draft Rumors');
      expect(html).toContain('New York might move its first pick.');
      expect(html).toContain('League Insider');
      expect(html).toContain('dateTime="2026-11-01"');
      expect(html).toContain('href="/teams/NYK/picks"');
      expect(html).toContain('Nothing needs your attention before Continue.');
    }
  });
  it('links saved active scouting assignments and hides the row when none are active', () => {
    const active = { ...draft, activeScoutingAssignments: 2 };
    expect(taskGroups(team, { tasks: [], draft: active }).find(g => g.id === 'draft-prep')?.items)
      .toContainEqual({ text: '2 active scouting assignments', href: '/draft/scouting' });
    const empty = { ...draft, activeScoutingAssignments: 0 };
    expect(taskGroups(team, { tasks: [], draft: empty }).flatMap(g => g.items).some(i => i.href === '/draft/scouting')).toBe(false);
  });
  it('pins up to three real items by due date, never repeats them below, and drops fabricated rows', () => {
    const pinned = pinnedItems(team, { tasks: [task], draft }, [reminder, { ...reminder, id: 'done', deadlineReminder: { ...reminder.deadlineReminder!, resolved: true } }], '2026-11-02');
    expect(pinned.map((p) => p.id)).toEqual(['roster-over:BOS', task.id, 'deadline:deadline-x']);
    const groups = taskGroups(team, { tasks: [task], draft }, pinned);
    expect(groups.map((g) => g.id)).toEqual(['contracts', 'draft-prep']);
    const text = groups.flatMap((g) => g.items.map((i) => i.text)).join(' | ');
    expect(text).toContain('Two-way contracts: 2/3 slots used');
    expect(text).toContain('2028 round 2 pick owed to OKC');
    expect(text).not.toMatch(/Roster over|rumou?r|scouts|big board|extension-eligible|Confirm rotation before/i);
    // Nothing pending: quiet, and the rotation task returns to its group when not pinned.
    expect(pinnedItems(undefined, { tasks: [], draft: null }, [], '2026-11-02')).toEqual([]);
    expect(taskGroups(undefined, { tasks: [task], draft: null }, [])[0]).toMatchObject({ id: 'tasks', live: [{ id: task.id }] });
  });
  it('links a server-matched medical report to its task, expands its details, and gives unread recaps a separate Mark reviewed', () => {
    const links = { 'injury-g0-p1': { label: 'Review rotation', href: task.href, taskId: task.id } };
    const [medical, plain, recap, read] = inboxActivity([
      { ...msg('injury-g0-p1', 'g0'), category: 'INJURY', body: 'Jay Test suffered a moderate ankle injury.\nExpected return: 2026-11-20.' },
      { ...msg('injury-g9-p2', 'g9'), category: 'INJURY', body: 'Healed long ago.' },
      { ...msg('result-g0', 'g0'), category: 'MEDIA', body: '' },
      { ...msg('result-g1', 'g1'), category: 'MEDIA', body: '', read: true },
    ], '2026-11-02', 6, links);
    expect(medical!.action).toEqual({ label: 'Review rotation', href: task.href });
    expect(medical!.medical!.links.map((l) => l.label)).toEqual(['Review rotation', 'Box score', 'Inbox']);
    // Unmatched report: informational (no task or coach link), still readable.
    expect(plain!.medical!.links.map((l) => l.label)).toEqual(['Box score', 'Inbox']);
    expect(recap).toMatchObject({ action: { label: 'Box score', href: '/games/g0' }, markReviewed: true });
    expect(read!.markReviewed).toBeUndefined();
  });
  it('shows the opponent, affected players and both actions; a refused confirmation shows its reason', () => {
    const html = renderToStaticMarkup(createElement(RotationTaskRow, { task }));
    expect(html).toContain('Jay Test');
    expect(html).toContain('New York Sentinels');
    expect(html).toContain('href="/teams/BOS/tactics#rotation"');
    expect(html).toContain('Confirm current rotation');
    expect(html).toContain('Optional');
    expect(html).toContain('Continue advances using the current plan');
    const semi = renderToStaticMarkup(createElement(RotationTaskRow, { task: { ...task, mode: 'SEMI_COLLABORATIVE', confirm: { allowed: false, reason: 'Update your starter locks first.' } } }));
    expect(semi).toContain('Open Coach’s Board');
    expect(semi).toContain('Update your starter locks first.');
    expect(semi).not.toContain('Confirm current rotation');
  });
  it('shows each decision once with its date, effect on Continue and contract link', () => {
    const currentDate = '2027-02-05';
    const html = renderToStaticMarkup(createElement(TaskHub, {
      team: undefined, currentDate,
      inbox: [{ ...reminder, id: 'due' }, { ...reminder, id: 'old', subject: 'Previous waiver decision',
        deadlineReminder: { ...reminder.deadlineReminder!, deadline: '2027-02-04', resolved: true, expired: true } }],
      deadlines: [{ id: 'due', contractId: 'c1', playerId: 'p1', kind: 'GUARANTEE', name: 'Jay Test',
        deadline: currentDate, detail: 'Waiver decision before the salary becomes guaranteed.', href: '/players/p1#contract' },
      { id: 'next', contractId: 'c2', playerId: 'p2', kind: 'EXTENSION', name: 'June Test',
        deadline: '2027-02-06', detail: 'Extension window closes.', href: '/players/p2#contract' }],
    }));
    expect(html.match(/Jay Test/g)).toHaveLength(1);
    expect(html).toContain('href="/players/p1#contract"');
    expect(html).toContain('Due today');
    expect(html).toContain('Continue stops until you act or dismiss');
    expect(html).toContain('The cutoff has passed');
    expect(html).toContain('If you advance through this date');
  });
  it('renders the recap headline in the box-score link and puts review in a separate footer', () => {
    const subject = 'Win at Washington Monuments, 131–119';
    const html = renderToStaticMarkup(createElement(TaskHub, {
      team: undefined, currentDate: '2026-11-04',
      inbox: [{ ...msg('result-g0', 'g0'), subject, from: 'Game recap', category: 'MEDIA' }],
    }));
    expect(html).toMatch(/<a[^>]*href="\/games\/g0"[^>]*>.*Win at Washington Monuments, 131–119.*<\/a><div[^>]*>.*2d ago.*<button[^>]*aria-label="Mark reviewed: Win at Washington Monuments, 131–119"/);
  });
  it('shows an empty activity feed for a save with no inbox messages', () => {
    const html = renderToStaticMarkup(createElement(TaskHub, { team: undefined, currentDate: '2026-10-20', inbox: [] }));
    expect(html).toContain('No activity yet.');
    expect(html).toContain('href="/inbox"');
    expect(html).not.toMatch(/Sample|Boston signs J\. Brown|Trade Talk/);
  });
});
