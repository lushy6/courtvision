import type { InboxMessageDto } from '../api/types.js';

type Request = (method: 'GET' | 'POST', path: string) => Promise<{ status: number; json: unknown }>;
/** Disposable AUTO_GM policy: explicitly acknowledge current reminders through the same route as the UI.
 * Reading mail is never dismissal; contract terms/decisions are untouched. Unknown blockers still halt. */
export async function acknowledgeContractReminders(request: Request): Promise<number> {
  const inbox = await request('GET','/inbox');
  if (inbox.status !== 200 || !Array.isArray(inbox.json)) throw new Error('Could not read contract reminders through the public inbox route.');
  const due = (inbox.json as InboxMessageDto[]).filter(m => m.deadlineReminder?.resolved === false && m.deadlineReminder.dismissed === false)
    .sort((a,b)=>a.id.localeCompare(b.id));
  for (const message of due) {
    const result = await request('POST',`/inbox/${encodeURIComponent(message.id)}/dismiss-deadline`);
    if (result.status < 200 || result.status >= 300 || (result.json as {ok?:unknown}|null)?.ok !== true)
      throw new Error(`Could not explicitly acknowledge contract reminder ${message.id}.`);
  }
  return due.length;
}
