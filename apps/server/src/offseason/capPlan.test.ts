import { afterEach, describe, expect, it } from 'vitest';
import { capHold, contract, contractYear, freeAgent, openSaveDb, player, saveMeta, season } from '@nba/schema';
import { eq } from 'drizzle-orm';
import Fastify from 'fastify';
import { registerOffseasonRoutes } from './routes.js';
import { fixture, runDraft, cleanup, tempPath, USER } from '../draft/testFixture.js';
import { draftRights } from '../draft/rookies.js';
import { capPlanView, calculateCapPlan } from './capPlan.js';

afterEach(cleanup);
function ready(path?: string) {
  const save = fixture({ financials: 'scale', secondRound: 'published', ...(path ? { path } : {}) });
  runDraft(save);
  return save;
}
describe('read-only cap-space worksheet', () => {
  it('calculates from a real WAL-backed save without changing its bytes', () => {
    const save = ready(tempPath()), bytes = save.sqlite.serialize();
    expect(save.sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    const copy = openSaveDb(bytes);
    try { expect(copy.sqlite.pragma('journal_mode', { simple: true })).toBe('memory'); }
    finally { copy.close(); }
    expect(bytes[18]).toBe(2); expect(bytes[19]).toBe(2);
    expect(calculateCapPlan(save, {}).before).toEqual(capPlanView(save).books);
    expect(save.sqlite.serialize()).toEqual(bytes);
  });
  it('renounces owned first-round rights in the copy without changing the source', () => {
    const save = ready(), right = draftRights(save, 2027).rights.find(r => r.isUser && r.round === 1)!;
    const bytes = save.sqlite.serialize();
    const result = calculateCapPlan(save, { renounce: [{ playerId: right.playerId, kind: 'DRAFT_RIGHTS' }] });
    expect(result.after.holdsTotal).toBeLessThan(result.before.holdsTotal);
    expect(save.sqlite.serialize()).toEqual(bytes);
  });
  it('returns current authoritative books and calculates a second-round signing without changing the save', () => {
    const save = ready(), right = draftRights(save, 2027).rights.find(r => r.isUser && r.round === 2)!;
    const bytes = save.sqlite.serialize(), baseline = capPlanView(save);
    const result = calculateCapPlan(save, { renounce: [], options: [], secondRound: { playerId: right.playerId, years: 4 } });
    expect(result.readOnly).toBe(true);
    expect(result.before).toEqual(baseline.books);
    expect(result.after.standardContracts).toBe(result.before.standardContracts + 1);
    expect(result.after.salary).toBeGreaterThan(result.before.salary);
    expect(save.sqlite.serialize()).toEqual(bytes);
  });
  it('renounces a held free-agent cap hold in the scenario only', () => {
    const save = ready(), right = draftRights(save, 2027).rights.find(r => r.isUser && r.round === 2)!;
    save.db.update(saveMeta).set({ currentDate: '2027-07-06' }).run();
    save.db.update(season).set({ phase: 'FREE_AGENCY_OPEN' }).run();
    save.db.insert(capHold).values({ id: 'fa-hold', teamId: USER, playerId: right.playerId, season: 2027, kind: 'NON_BIRD', amount: 5e6, renounced: false }).run();
    save.db.insert(freeAgent).values({ id: 'fa-row', playerId: right.playerId, season: 2027, type: 'UFA', priorTeamId: USER, birdLevel: 'NON_BIRD', capHoldId: 'fa-hold', signedContractId: null }).run();
    const bytes = save.sqlite.serialize();
    const result = calculateCapPlan(save, { renounce: [{ playerId: right.playerId, kind: 'FREE_AGENT' }], options: [] });
    expect(result.after.holdsTotal).toBe(result.before.holdsTotal - 5e6);
    expect(save.sqlite.serialize()).toEqual(bytes);
  });
  it('rejects malformed or non-owned scenario actions and preserves the source on failure', () => {
    const save = ready(), right = draftRights(save, 2027).rights.find(r => !r.isUser)!;
    const bytes = save.sqlite.serialize();
    expect(() => calculateCapPlan(save, { renounce: [{ playerId: right.playerId, kind: 'DRAFT_RIGHTS' }], options: [] })).toThrow();
    expect(() => calculateCapPlan(save, { renounce: [], options: [], secondRound: { playerId: right.playerId, years: 2 } })).toThrow();
    expect(save.sqlite.serialize()).toEqual(bytes);
  });
  it('uses the real MLE signing checks and labels player acceptance as conditional', () => {
    const save = ready(), right = draftRights(save, 2027).rights.find(r => !r.isUser && r.round === 2)!;
    save.db.update(saveMeta).set({ currentDate: '2027-07-06' }).run();
    save.db.update(season).set({ phase: 'FREE_AGENCY_OPEN' }).run();
    save.db.update(player).set({ yos: 5 }).where(eq(player.personId, right.playerId)).run();
    save.db.insert(freeAgent).values({ id: 'market-fa', playerId: right.playerId, season: 2027, type: 'UFA', priorTeamId: null, birdLevel: 'NONE', capHoldId: null, signedContractId: null }).run();
    const bytes = save.sqlite.serialize();
    const result = calculateCapPlan(save, { mle: { playerId: right.playerId, mechanism: 'NT_MLE', firstYearSalary: 5e6 } });
    expect(result.conditionalPlayerAcceptance).toMatch(/Not evaluated/);
    expect(result.after.hardCap).toBe('APRON1');
    expect(result.after.standardContracts).toBe(result.before.standardContracts + 1);
    expect(() => calculateCapPlan(save, { mle: { playerId: right.playerId, mechanism: 'NT_MLE', firstYearSalary: 200e6 } })).toThrow();
    expect(save.sqlite.serialize()).toEqual(bytes);
  });
  it('uses the real team-option decision in the copy and warns about future expiration holds', () => {
    const save = ready(), right = draftRights(save, 2027).rights.find(r => !r.isUser)!;
    save.db.insert(contract).values({ id: 'plan-option', playerId: right.playerId, teamId: USER, type: 'STANDARD', mechanism: 'CAP_ROOM', signedDate: '2026-07-06', startSeason: 2026,
      tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false }).run();
    for (const yr of [2026, 2027]) save.db.insert(contractYear).values({ id: `plan-option-${yr}`, contractId: 'plan-option', teamId: USER, season: yr, baseSalary: 6e6, capHit: 6e6, taxHit: 6e6, guaranteeType: 'FULL', guaranteeAmount: 6e6, optionType: yr === 2027 ? 'TEAM' : 'NONE', optionDeadline: yr === 2027 ? '2027-06-29' : null, likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false }).run();
    const bytes = save.sqlite.serialize();
    const result = calculateCapPlan(save, { options: [{ contractYearId: 'plan-option-2027', exercise: false }] });
    expect(result.after.committedSalary).toBe(result.before.committedSalary - 6e6);
    expect(result.timingNote).toMatch(/July 1 expirations/);
    expect(save.sqlite.serialize()).toEqual(bytes);
  });
  it('exposes a read-only API and rejects invalid requests without source writes', async () => {
    const save = ready(), app = Fastify(); registerOffseasonRoutes(app, save);
    const bytes = save.sqlite.serialize();
    try {
      expect((await app.inject({ method: 'GET', url: '/api/offseason/cap-plan' })).statusCode).toBe(200);
      const result = await app.inject({ method: 'POST', url: '/api/offseason/cap-plan', payload: {} });
      expect(result.statusCode).toBe(200); expect(result.json().readOnly).toBe(true);
      expect((await app.inject({ method: 'POST', url: '/api/offseason/cap-plan', payload: { options: [{ contractYearId: 'missing', exercise: 'yes' }] } })).statusCode).toBe(400);
      expect(save.sqlite.serialize()).toEqual(bytes);
    } finally { await app.close(); }
  });
});
