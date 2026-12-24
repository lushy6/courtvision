import type { InboxMessageDto } from '@nba/server/api';
import type { Metadata } from 'next';
import { InboxList } from '../../components/inbox-list';
import { api } from '../../lib/api';

export const metadata: Metadata = { title: 'Inbox' };

export default async function InboxPage() {
  const messages = await api<InboxMessageDto[]>('/inbox');
  const unread = messages.filter((m) => !m.read).length;
  return <>
    <div className="page-heading"><div><p className="eyebrow">Front office</p><h1>Inbox</h1>
      <p className="subheading">{messages.length ? `${unread} unread · ${messages.length} message${messages.length === 1 ? '' : 's'}` : 'No messages yet'}</p></div></div>
    {messages.length ? <InboxList messages={messages} />
      : <div className="exhibition-ready"><h2>Nothing here yet</h2><p>Game recaps, staff reports and league news arrive as the calendar moves. Press Continue to play your next game.</p></div>}
  </>;
}
