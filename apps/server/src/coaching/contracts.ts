import { createHash } from 'node:crypto';
import { inboxMessage, saveMeta, staff, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { extensionClock } from '../contracts/extensionClock.js';
import { appointInterimCoach, coachingMarket, hireCoachForTeam } from './ecosystem.js';
import { headCoachStaffId } from '../franchise/staffService.js';

interface ExpiryReceipt { teamId: string; previousCoachId: string; nextCoachId: string; date: string; contractEnd: number }
/** Known inclusive season terms only. The caller publishes the actual clock before invoking this writer. */
export function settleCoachContracts(save: SaveHandle, date: string): ExpiryReceipt[] {
  if (!save.sqlite.inTransaction) throw new Error('Coach expiry requires an outer writer transaction.');
  const meta = save.db.select().from(saveMeta).get()!;
  if (meta.currentDate !== date) throw new Error('Coach expiry requires the actual saved lifecycle date.');
  const capYear = extensionClock(date).signingCapYear;
  const expired = save.db.select().from(staff).all().filter(s => s.role === 'HEAD_COACH' && s.teamId && s.contractEnd !== null && s.contractEnd < capYear)
    .sort((a,b) => a.id.localeCompare(b.id));
  const out: ExpiryReceipt[] = [];
  for (const old of expired) {
    const teamId = old.teamId!;
    if (headCoachStaffId(save, teamId) !== old.id) continue;
    const before = coachingMarket(save, teamId);
    const requestId = `expiry-${createHash('sha256').update(`${teamId}:${old.id}:${old.contractEnd}`).digest('hex').slice(0,24)}`;
    save.db.update(staff).set({ teamId: null, hiredDate: null, contractEnd: null,
      history: [...(old.history ?? []), { teamId, from: old.hiredDate, to: date, contractEnd: old.contractEnd, reason: 'CONTRACT_EXPIRED', record: before.headCoach?.record ?? null, departureCost: 0 }] }).where(eq(staff.id, old.id)).run();
    let nextCoachId: string | undefined;
    if (teamId !== meta.userTeamId) {
      const market = coachingMarket(save, teamId);
      const score = (c: typeof market.candidates[number]) => c.ratings.offense+c.ratings.defense+c.ratings.adjustments+c.ratings.development+c.ratings.egoManagement;
      const candidate = market.candidates.filter(c => market.staffPayroll + c.annualSalary <= market.staffBudget).sort((a,b) => score(b)-score(a) || a.id.localeCompare(b.id))[0];
      if (candidate) nextCoachId = hireCoachForTeam(save, teamId, { candidateId: candidate.id, requestId, stateVersion: market.stateVersion }).headCoach?.id;
    }
    nextCoachId ??= appointInterimCoach(save, teamId, date, requestId, old.salary);
    const receipt = { teamId, previousCoachId: old.id, nextCoachId, date, contractEnd: old.contractEnd! };
    const settings = save.db.select().from(saveMeta).get()!.settings;
    const previous = settings.coachContractReceipts as { version: 1; receipts: Record<string,ExpiryReceipt> } | undefined;
    save.db.update(saveMeta).set({ settings: { ...settings, coachContractReceipts: { version: 1, receipts: { ...previous?.receipts, [requestId]: receipt } } } }).run();
    if (teamId === meta.userTeamId) save.db.insert(inboxMessage).values({ id: `${requestId}-mail`, date, category: 'STAFF', from: 'Front office', subject: 'Your coach contract expired',
      body: 'The known coaching term ended without a departure buyout. A modeled one-season interim keeps the franchise staffed without increasing operating payroll. Your saved GM game plan is preserved; coaching delegation has reset to full GM control. Open Coaching to review the interim terms and recruit your permanent head coach.',
      actions: [{ id: 'coaching', label: 'Review coaching', kind: 'OPEN_COACHING' }], read: false, resolved: false }).run();
    out.push(receipt);
  }
  return out;
}
