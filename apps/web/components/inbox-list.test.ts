import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { InboxMessageDto } from '@nba/server/api';
import { InboxList, filterInbox } from './inbox-list';
vi.mock('../lib/actions', () => ({ markReadAction: vi.fn(), markAllReadAction: vi.fn(), dismissDeadlineReminderAction: vi.fn() }));
const reminder: InboxMessageDto = { id: 'deadline:test', date: '2027-01-07', category: 'LEAGUE', from: 'Contract deadlines', subject: 'Deadline today', body: 'Review guarantee protection.', read: false, gameId: null,
  deadlineReminder: { href: '/players/player', deadline: '2027-01-07', kind: 'GUARANTEE', resolved: false, dismissed: false } };
describe('deadline inbox controls', () => {
  it('filters read status, pending deadlines and categories without altering messages', () => {
    const messages = [reminder, { ...reminder, id: 'trade', category: 'TRADE', read: true, deadlineReminder: undefined }, { ...reminder, id: 'injury', category: 'INJURY', deadlineReminder: undefined }] as InboxMessageDto[];
    const before = JSON.stringify(messages);
    expect(filterInbox(messages, 'UNREAD').map(m => m.id)).toEqual(['deadline:test', 'injury']);
    expect(filterInbox(messages, 'PRIORITY').map(m => m.id)).toEqual(['deadline:test']);
    expect(filterInbox(messages, 'TRADE').map(m => m.id)).toEqual(['trade']);
    expect(filterInbox(messages, 'MEDICAL').map(m => m.id)).toEqual(['injury']);
    expect(JSON.stringify(messages)).toBe(before);
  });
  it('shows a priority blocker, contract link and explicit dismissal distinct from reading', () => {
    const html = renderToStaticMarkup(createElement(InboxList, { messages: [reminder] }));
    for (const text of ['High priority', 'blocks Continue', 'Reading this message does not dismiss it', 'Dismiss reminder and allow Continue', 'href="/players/player#contract"', 'Review salary guarantee', 'Team options have their own decision deadline']) expect(html).toContain(text);
  });
  it('retains a visible dismissal receipt after reopening without offering another dismissal', () => {
    const html = renderToStaticMarkup(createElement(InboxList, { messages: [{ ...reminder, deadlineReminder: { ...reminder.deadlineReminder!, resolved: true, dismissed: true } }] }));
    expect(html).toContain('Explicitly dismissed; Continue is allowed.');
    expect(html).not.toContain('Dismiss reminder and allow Continue');
    expect(html).not.toContain('High priority');
  });
});

describe('branded league mail', () => {
  const selections: InboxMessageDto = {
    id: 'all-star-selections-2026', date: '2027-01-31', category: 'LEAGUE', from: 'League office',
    subject: 'All-Star selections announced', read: true, gameId: null,
    body: [
      'CourtVision format (COURTVISION_ALL_STAR_SELECTION_V1).',
      'East starters: Galen Ashvale (CLE), Dax Ashvale (DET).',
      'East reserves: Lucan Ashvale (NYK).',
      'West starters: Bram Belcroft (LAL).',
      'West reserves: Adan Ashvale (HOU).',
    ].join('\n'),
  };
  const render = (message: InboxMessageDto) => renderToStaticMarkup(createElement(InboxList, { messages: [message] }));

  it('groups archived rookie signings and shows shared salary provenance only once', () => {
    const note = 'In-game projection from the 2026-27 rookie scale (not an official League/NBPA table)';
    const body = ['Owen Ashford', 'Nolan Winslow', 'Elijah Thornton', 'Quentin Thornton', 'Felix Hoffmann', 'Trey Stroud']
      .map(name => `DEN: ${name} signed ($10.25M in year 1, projected; ${note})`)
      .concat('Retained unsigned: 2. Roster limit reached.').join('\n');
    const html = render({ ...selections, id: 'rookie-cpu-2027-1', subject: '2027 rookie contracts: 30 signed, 2 rights retained', body });
    for (const copy of ['Year 1 salary', '/team-logos/DEN.svg', 'Show 1 more signing', '6 of 30 signings are listed', 'First-year salaries are projected.', 'Roster limit reached.']) expect(html).toContain(copy);
    expect(html.split(note)).toHaveLength(2);
    expect(html).not.toContain('Owen Ashford signed');
  });

  it.skip('lays out saved selections by conference and role with Phoenix artwork and team marks', () => {
    const html = render(selections);
    for (const text of ['all-star-2027-phoenix.png', 'East</h3>', 'West</h3>', 'starters</h4>', 'reserves</h4>', 'Galen Ashvale', 'Adan Ashvale', '/team-logos/CLE.svg', 'href="/all-star?season=2026"']) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain('COURTVISION_ALL_STAR_SELECTION_V1');
  });

  it.skip('keeps other saved All-Star mail readable and uses the right event artwork', () => {
    const html = render({ ...selections, id: 'all-star-replacements-2027', body: 'Bram Belcroft replaces an injured player.' });
    expect(html).toContain('Bram Belcroft replaces an injured player.');
    expect(html).toContain('href="/all-star?season=2027"');
    expect(html).not.toContain('all-star-2027-phoenix.png');
    expect(render({ ...selections, id: '2026-cup-champion' })).toContain('/awards/cup-logo.png');
    expect(render({ ...selections, id: 'champion-2026' })).toContain('/league/nba-finals.png');
  });
});
