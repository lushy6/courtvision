import { afterEach, describe, expect, it } from 'vitest';
import { game, inboxMessage, owner, saveMeta, staff } from '@nba/schema';
import { and, eq } from 'drizzle-orm';
import { cleanup, fixture, USER } from '../draft/testFixture.js';
import { ensureCoachingProfiles } from './coachService.js';
import { ensureFranchiseOwners } from '../franchise/ownerService.js';
import { coachingMarket, ensureCoachingEcosystem } from './ecosystem.js';
import { loadDelegation, saveDelegation } from './delegation.js';
import { settleCoachContracts } from './contracts.js';
import { inbox } from '../season/views.js';
afterEach(cleanup);
function setup() {
  const s = fixture({ open: false }); ensureCoachingProfiles(s); ensureFranchiseOwners(s); ensureCoachingEcosystem(s);
  s.db.update(saveMeta).set({ currentDate: '2027-07-01' }).run(); return s;
}
describe('coach contract expiry and carousel', () => {
  it('preserves unknown terms and replaces an expired user coach with an explained interim once', () => {
    const s = setup(), before = coachingMarket(s), cash = s.db.select().from(owner).all();
    saveDelegation(s, { ...loadDelegation(s, USER), mode: 'FULL_COACH' });
    s.db.update(staff).set({ contractEnd: 2026 }).where(eq(staff.id, before.headCoach!.id)).run();
    expect(s.sqlite.transaction(() => settleCoachContracts(s, '2027-07-01')).immediate()).toHaveLength(1);
    const current = coachingMarket(s);
    expect(current.headCoach?.id).not.toBe(before.headCoach!.id);
    expect(current.headCoach?.name).toContain('Interim');
    expect(current.staffPayroll).toBeLessThanOrEqual(current.staffBudget);
    expect(current.candidates.some(c => c.id === before.headCoach!.id)).toBe(true);
    expect(loadDelegation(s, USER).mode).toBe('NO_COACH_CONTROL');
    expect(s.db.select().from(owner).all()).toEqual(cash);
    expect(s.db.select().from(inboxMessage).all().some(m => m.subject.includes('coach contract expired'))).toBe(true);
    expect(inbox(s).find(m => m.subject.includes('coach contract expired'))?.coachingHref).toBe('/coaching');
    const bytes = s.sqlite.serialize();
    expect(s.sqlite.transaction(() => settleCoachContracts(s, '2027-07-01')).immediate()).toEqual([]);
    expect(s.sqlite.serialize()).toEqual(bytes);
  });
  it('lets a CPU team recruit within its operating budget without changing the managed franchise', () => {
    const s = setup(), user = coachingMarket(s).headCoach!.id;
    const cpu = s.db.select().from(staff).where(and(eq(staff.teamId, 'T01'), eq(staff.role, 'HEAD_COACH'))).get()!;
    s.db.update(staff).set({ contractEnd: 2026 }).where(eq(staff.id, cpu.id)).run();
    s.sqlite.transaction(() => settleCoachContracts(s, '2027-07-01')).immediate();
    const replacement = coachingMarket(s, 'T01');
    expect(replacement.headCoach).not.toBeNull();
    expect(replacement.headCoach?.contractEnd).toBe(2029);
    expect(replacement.staffPayroll).toBeLessThanOrEqual(replacement.staffBudget);
    expect(coachingMarket(s).headCoach?.id).toBe(user);
  });
  it('does not expire a known inclusive term before the next July clock', () => {
    const s = setup(), id = coachingMarket(s).headCoach!.id;
    s.db.update(staff).set({ contractEnd: 2026 }).where(eq(staff.id, id)).run();
    s.db.update(saveMeta).set({ currentDate: '2027-06-30' }).run();
    expect(s.sqlite.transaction(() => settleCoachContracts(s, '2027-06-30')).immediate()).toEqual([]);
    expect(coachingMarket(s).headCoach?.id).toBe(id);
    expect(() => s.sqlite.transaction(() => settleCoachContracts(s, '2027-07-01')).immediate()).toThrow(/actual saved lifecycle date/);
  });
  it('rolls expiry, history and interim assignment back if its receipt cannot be saved', () => {
    const s = setup(), head = coachingMarket(s).headCoach!.id;
    s.db.update(staff).set({ contractEnd: 2026 }).where(eq(staff.id, head)).run();
    s.sqlite.exec("CREATE TRIGGER reject_interim BEFORE INSERT ON staff_carousel_event WHEN NEW.type='INTERIM' BEGIN SELECT RAISE(ABORT, 'interim refused'); END");
    const before = s.db.select().from(saveMeta).get()!.settings;
    expect(() => s.sqlite.transaction(() => settleCoachContracts(s, '2027-07-01')).immediate()).toThrow('interim refused');
    expect(coachingMarket(s).headCoach?.id).toBe(head);
    expect(s.db.select().from(saveMeta).get()!.settings).toEqual(before);
  });
  it('retains evidenced coaching records after expiry without reconstructing an unknown baseline', () => {
    const s = setup(), id = coachingMarket(s).headCoach!.id;
    s.db.update(staff).set({ hiredDate: '2026-11-01', contractEnd: 2026 }).where(eq(staff.id, id)).run();
    s.db.insert(game).values({ id: 'tenure-win', season: 2026, seasonType: 'REGULAR_SEASON', date: '2027-01-07', homeTeamId: USER, awayTeamId: 'T01', homeScore: 101, awayScore: 99, status: 'FINAL', neutralSite: false, isPlayoffs: false, isCupGame: false, userInvolved: true }).run();
    s.sqlite.transaction(() => settleCoachContracts(s, '2027-07-01')).immediate();
    const former = coachingMarket(s).candidates.find(c => c.id === id)!;
    expect(former.record).toEqual({ wins: 1, losses: 0 });
    expect(former.careerRecord).toEqual({ wins: 1, losses: 0, tenures: 1, coverage: 'SIMULATED_TENURES_ONLY' });
  });
});
