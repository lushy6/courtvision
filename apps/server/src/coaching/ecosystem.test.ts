import { afterEach, describe, expect, it } from 'vitest';
import { coach, person, saveMeta, staff, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { fixture } from '../draft/testFixture.js';
import { ensureCoachingProfiles } from './coachService.js';
import { ensureFranchiseOwners } from '../franchise/ownerService.js';
import { ensureCoachingEcosystem, coachingMarket, hireCoach, CoachingMarketError } from './ecosystem.js';
import { HEAD_COACHES_2026 } from './realCoaches.js';
import Fastify from 'fastify';
import { game, openSaveDb } from '@nba/schema';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerCoachingRoutes } from './ecosystemRoutes.js';

let save: SaveHandle | undefined;
afterEach(() => save?.close());
function setup() {
  save = fixture({ open: false });
  ensureCoachingProfiles(save);
  ensureFranchiseOwners(save);
  ensureCoachingEcosystem(save);
  return save;
}
describe('sourced assistant recruitment', () => {
  it.skip('offers verified assistant identities with explicit modeled availability and idempotent migration', () => {
    const s = setup(), market = coachingMarket(s);
    const assistants = market.candidates.filter(c => c.source === 'NBA_ASSISTANT_2026');
    expect(assistants).toHaveLength(6);
    expect(assistants.every(c => c.background === 'ASSISTANT' && c.sourceUrl?.startsWith('https://www.nba.com/') && c.sourceTeamId)).toBe(true);
    expect(assistants.map(c => c.name)).toContain('Dave Bliss');
    const before = s.sqlite.serialize(); ensureCoachingEcosystem(s);
    expect(s.sqlite.serialize()).toEqual(before);
    const settings = s.db.select().from(saveMeta).get()!.settings;
    const { marketRevision, ...legacy } = settings.coachingEcosystem as Record<string, unknown>;
    s.db.update(saveMeta).set({ settings: { ...settings, coachingEcosystem: legacy } }).run();
    ensureCoachingEcosystem(s);
    expect(coachingMarket(s).candidates.filter(c => c.source === 'NBA_ASSISTANT_2026')).toHaveLength(6);
    expect(coachingMarket(s).headCoach?.name).toBe(market.headCoach?.name);
  });
});
describe('COACH-1 ecosystem', () => {
  it('does not credit a new coach with games already completed on the hiring date', () => {
    const s = setup(), market = coachingMarket(s);
    const date = s.db.select().from(saveMeta).get()!.currentDate;
    s.db.insert(game).values({ id: 'before-hire', season: 2026, seasonType: 'REGULAR_SEASON', date, homeTeamId: market.teamId, awayTeamId: 'T00',
      status: 'FINAL', homeScore: 100, awayScore: 90, neutralSite: false, isPlayoffs: false, isCupGame: false, userInvolved: false }).run();
    const quote = coachingMarket(s), c = quote.candidates.find(x => x.annualSalary <= quote.staffBudget - quote.staffPayroll + quote.headCoach!.annualSalary)!;
    expect(hireCoach(s, { candidateId: c.id, stateVersion: quote.stateVersion, requestId: 'new-record' }).headCoach?.record).toEqual({ wins: 0, losses: 0 });
  });
  it('preserves market identity and a completed hire after close/reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'courtvision-coach-'));
    const path = join(dir, 'test.sqlite');
    let reopened: SaveHandle | undefined;
    try {
      const s = fixture({ open: false, path });
      ensureCoachingProfiles(s); ensureFranchiseOwners(s); ensureCoachingEcosystem(s);
      const market = coachingMarket(s), c = market.candidates.find(x => x.annualSalary <= market.staffBudget - market.staffPayroll + market.headCoach!.annualSalary)!;
      const result = hireCoach(s, { candidateId: c.id, stateVersion: market.stateVersion, requestId: 'persist' });
      s.close(); reopened = openSaveDb(path);
      expect(coachingMarket(reopened)).toEqual(result);
    } finally { reopened?.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it('rolls back staff, owner cash, history and receipts together if the hire event cannot be persisted', () => {
    const s = setup(), market = coachingMarket(s);
    const candidate = market.candidates.find(c => c.annualSalary <= market.staffBudget - market.staffPayroll + market.headCoach!.annualSalary)!;
    s.sqlite.exec("CREATE TRIGGER reject_coach_hire BEFORE INSERT ON staff_carousel_event WHEN NEW.type='HIRED' BEGIN SELECT RAISE(ABORT, 'injected hire failure'); END");
    const before = s.sqlite.serialize();
    expect(() => hireCoach(s, { candidateId: candidate.id, stateVersion: market.stateVersion, requestId: 'rollback' })).toThrow(/injected hire failure/);
    expect(coachingMarket(s)).toEqual(market);
    expect(s.sqlite.serialize()).toEqual(before);
  });
  it('exposes the current team market and rejects an arbitrary unavailable candidate over HTTP', async () => {
    const s = setup(), app = Fastify();
    registerCoachingRoutes(app, s);
    try {
      const response = await app.inject({ method: 'GET', url: '/api/coaching/market' });
      expect(response.statusCode).toBe(200);
      const market = response.json();
      const before = s.sqlite.serialize();
      const rejected = await app.inject({ method: 'POST', url: '/api/coaching/hire', payload: { candidateId: market.headCoach.id, stateVersion: market.stateVersion, requestId: 'not-free' } });
      expect(rejected.statusCode).toBe(409);
      expect(s.sqlite.serialize()).toEqual(before);
    } finally { await app.close(); }
  });
  it('includes 30 unique sourced League head coaches and preserves custom identities on initialization', () => {
    expect(Object.keys(HEAD_COACHES_2026)).toHaveLength(30);
    expect(new Set(Object.values(HEAD_COACHES_2026)).size).toBe(30);
    const s = setup();
    const first = coachingMarket(s);
    expect(first.candidates.length).toBeGreaterThanOrEqual(12);
    expect(first.headCoach).not.toBeNull();
    const before = s.sqlite.serialize();
    ensureCoachingEcosystem(s);
    coachingMarket(s);
    expect(s.sqlite.serialize()).toEqual(before);
  });
  it('replaces only the managed head coach, retains history, and retries without duplicate buyout or hires', () => {
    const s = setup();
    const before = coachingMarket(s);
    const candidate = before.candidates.find(c => c.annualSalary <= before.staffBudget - before.staffPayroll + before.headCoach!.annualSalary)!;
    expect(candidate).toBeDefined();
    const result = hireCoach(s, { candidateId: candidate.id, stateVersion: before.stateVersion, requestId: 'hire-1' });
    expect(result.headCoach?.id).toBe(candidate.id);
    expect(coachingMarket(s).candidates.some(c => c.id === before.headCoach!.id)).toBe(true);
    const bytes = s.sqlite.serialize();
    expect(hireCoach(s, { candidateId: candidate.id, stateVersion: before.stateVersion, requestId: 'hire-1' }).headCoach?.id).toBe(candidate.id);
    expect(s.sqlite.serialize()).toEqual(bytes);
    expect(s.db.select().from(staff).where(eq(staff.teamId, before.teamId)).all().filter(x => x.role === 'HEAD_COACH')).toHaveLength(1);
  });
  it('rejects stale input, unaffordable hires, malformed commands and read-only/no-team saves without writes', () => {
    const s = setup();
    const market = coachingMarket(s), c = market.candidates[0]!;
    const bytes = s.sqlite.serialize();
    expect(() => hireCoach(s, { candidateId: c.id, stateVersion: 'old', requestId: 'stale' })).toThrow(CoachingMarketError);
    expect(() => hireCoach(s, { candidateId: c.id, stateVersion: market.stateVersion, requestId: '' })).toThrow();
    expect(s.sqlite.serialize()).toEqual(bytes);
    s.sqlite.prepare('UPDATE owner SET cash_reserves=0').run();
    const poor = coachingMarket(s), noCash = s.sqlite.serialize();
    expect(() => hireCoach(s, { candidateId: c.id, stateVersion: poor.stateVersion, requestId: 'poor' })).toThrow(/cash/i);
    expect(s.sqlite.serialize()).toEqual(noCash);
    s.db.update(saveMeta).set({ userTeamId: null }).run();
    expect(() => coachingMarket(s)).toThrow();
  });
  it('does not replace customized names, ratings or plans when migrating an existing coach', () => {
    const s = fixture({ open: false }); save = s;
    ensureCoachingProfiles(s); ensureFranchiseOwners(s);
    const userTeam = s.db.select().from(saveMeta).get()!.userTeamId!;
    const head = s.db.select().from(staff).where(eq(staff.teamId, userTeam)).all().find(r => r.role === 'HEAD_COACH')!;
    s.db.update(person).set({ firstName: 'My', lastName: 'Coach' }).where(eq(person.id, head.personId)).run();
    const oldRatings = s.db.select().from(coach).where(eq(coach.staffId, head.id)).get();
    ensureCoachingEcosystem(s);
    expect(coachingMarket(s).headCoach?.name).toBe('My Coach');
    expect(s.db.select().from(coach).where(eq(coach.staffId, head.id)).get()).toEqual(oldRatings);
  });
});
