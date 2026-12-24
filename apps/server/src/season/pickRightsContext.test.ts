import { LEAGUE_FINANCIALS_2026 } from '@nba/cba';
import { loadPicks } from '@nba/league-import/picks';
import { buildLeague } from '../../../../tools/league-import/src/build/league.js';
import { draftPick, person, saveMeta, swapRight, type SaveHandle } from '@nba/schema';
import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { withAwardWinnerStubs } from '../awards/officialAwardHistory.fixture.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { savedPickSource, swapRuleFromRow } from '../save/pickSource.js';
import { certifiedStepienDistributions, certifiedStepienExchanges, readPickRightsContext } from './pickRightsContext.js';
import { inspect } from '../transactions/tradeService.js';

// Task 2F0: one normalized read contract (CLAIM / EXCHANGE / DISTRIBUTION) shared by draft rights,
// trade inspection and the CPU pre-screen. Every swap_right row below is FICTIONAL-TEST-EVIDENCE.
// Checked-in pick evidence with off-roster award-winner stubs: no generated league artifact is needed.
const league = withAwardWinnerStubs(buildLeague({ season: 2026, asOf: '2026-11-01', lf: LEAGUE_FINANCIALS_2026,
  contracts: new Map(), rosters: new Map(), injuries: new Map(), stats: new Map(), sourceUrls: [], picks: loadPicks() }));

describe('normalized pick-rights read contract (2F0)', () => {
  const saves: SaveHandle[] = [];
  afterEach(() => { for (const s of saves.splice(0)) s.close(); });
  function fixture() {
    const save = createSaveFromLeague(':memory:', league, { name: 'context', saveSeed: 27 });
    saves.push(save);
    return save;
  }
  type Row = typeof swapRight.$inferInsert;
  const FIRST: Row = { id: 'first', holderTeamId: 'CHI', counterpartyTeamId: 'BOS', draftYear: 2033, round: 1, kind: 'FAVORABLE', pool: ['2033-R1-BOS', '2033-R1-CHI'] };
  const SECOND: Row = { id: 'second', holderTeamId: 'DET', counterpartyTeamId: 'CHI', draftYear: 2033, round: 1, kind: 'FAVORABLE', pool: ['2033-R1-BOS', '2033-R1-CHI', '2033-R1-DET'] };
  function withSource(save: SaveHandle, extra: Record<string, unknown>) {
    const meta = save.db.select().from(saveMeta).get()!;
    save.db.update(saveMeta).set({ settings: { ...meta.settings, pickSource: { ...(meta.settings.pickSource as object), ...extra } } }).run();
  }
  const read = (save: SaveHandle) => readPickRightsContext(save, { fromYear: 2027, toYear: 2033 });

  it.skip('normalizes a labelled sourced overlap and the sourced distributions from the same saved evidence', () => {
    const save = fixture();
    save.db.insert(swapRight).values([FIRST, SECOND]).run();
    withSource(save, { swapPriorities: { first: 1, second: 2 } });
    const ctx = read(save);
    expect(ctx.sourceReady).toBe(true);
    const source = savedPickSource(save);
    const rows = save.db.select().from(swapRight).all();
    // The exchange definition is exactly what the draft resolver builds from the row (single builder).
    expect(ctx.exchanges.map((e) => e.rule)).toEqual(['first', 'second'].map((id) => swapRuleFromRow(rows.find((r) => r.id === id)!, source)));
    expect(ctx.exchanges.map((e) => [e.id, e.draftYear, e.round, e.provenance.priority])).toEqual([['first', 2033, 1, 'SOURCE'], ['second', 2033, 1, 'SOURCE']]);
    expect(ctx.exchanges.every((e) => e.componentId === 'EXCHANGE:2033:1:first')).toBe(true);
    expect(ctx.unsupported).toEqual([]);
    const ids = ctx.distributions.map((d) => d.id);
    expect(ids).toEqual(expect.arrayContaining(['2027-R1-swap-HOU-BKN', '2027-R1-pool-MIL-NOP', '2027-R1-pool-CLE-MIN-UTA', '2027-R2-pool-SAS']));
    expect([...ids].sort()).toEqual(ids);
    expect(ctx.distributions.find((d) => d.id === '2027-R1-swap-HOU-BKN')).toMatchObject({ draftYear: 2027, round: 1, provenance: { complete: true } });
    // An award with an unstated alternative is NOT a completed favorable award.
    expect(ctx.distributions.find((d) => d.id === '2027-R1-pool-MIL-NOP')!.provenance.complete).toBe(false);
    expect(ctx.distributions.find((d) => d.id === '2027-R1-pool-MIL-NOP')!.provenance.citations.length).toBeGreaterThan(0);
    // Claims: the live first-round inventory in the horizon, one per (year, original), with no unsupported entries.
    expect(ctx.claims.filter((p) => p.draftYear === 2033)).toHaveLength(30);
    expect(ctx.claims.every((p) => p.round === 1 && p.draftYear >= 2027 && p.draftYear <= 2033)).toBe(true);
  });

  it('is independent of insertion and source-key order (id order never chooses precedence)', () => {
    const a = fixture(); a.db.insert(swapRight).values([FIRST, SECOND]).run(); withSource(a, { swapPriorities: { first: 1, second: 2 } });
    const b = fixture(); b.db.insert(swapRight).values([SECOND, FIRST]).run(); withSource(b, { swapPriorities: { second: 2, first: 1 } });
    expect(read(b)).toEqual(read(a));
    // Reversing the SOURCE priorities is a different contract: precedence follows the source, not ids.
    const c = fixture(); c.db.insert(swapRight).values([FIRST, SECOND]).run(); withSource(c, { swapPriorities: { first: 2, second: 1 } });
    expect(read(c).exchanges.map((e) => e.rule.priority)).toEqual([2, 1]);
    expect(read(c).unsupported).toEqual([]);
  });

  it.each([
    ['missing source precedence', { swapPriorities: { first: 1 } }, /precedence/i],
    ['equal source precedence', { swapPriorities: { first: 1, second: 1 } }, /precedence/i],
  ])('keeps an overlapping component unsupported with %s', (_label, extra, reason) => {
    const save = fixture();
    save.db.insert(swapRight).values([FIRST, SECOND]).run();
    withSource(save, extra);
    const ctx = read(save);
    expect(ctx.exchanges.map((e) => e.id)).toEqual(['first', 'second']);
    expect(ctx.unsupported).toEqual([{ class: 'EXCHANGE', id: 'EXCHANGE:2033:1:first', pickIds: ['2033-R1-BOS', '2033-R1-CHI', '2033-R1-DET'], reason: expect.stringMatching(reason) }]);
  });

  it.skip('a lone exchange needs no precedence; missing assets, source conditions and distribution overlap stay unsupported', () => {
    const save = fixture();
    save.db.insert(swapRight).values([FIRST,
      { ...FIRST, id: 'ghost', draftYear: 2030, pool: ['2030-R1-BOS', '2030-R1-XXX'] },
      // DEN 2027 carries an imported (unencoded) source condition.
      { ...FIRST, id: 'conditioned', draftYear: 2027, holderTeamId: 'BOS', pool: ['2027-R1-BOS', '2027-R1-DEN'] },
      // BKN 2027 is an asset of the sourced HOU/BKN distribution.
      { ...FIRST, id: 'shared', draftYear: 2027, holderTeamId: 'CHI', pool: ['2027-R1-CHI', '2027-R1-BKN'] }]).run();
    const ctx = read(save);
    const why = Object.fromEntries(ctx.unsupported.map((u) => [u.id, u.reason]));
    expect(why['EXCHANGE:2033:1:first']).toBeUndefined();
    expect(ctx.exchanges.find((e) => e.id === 'first')!.provenance.priority).toBe('DEFAULT');
    expect(why['EXCHANGE:2030:1:ghost']).toMatch(/missing/i);
    expect(why['EXCHANGE:2027:1:conditioned']).toMatch(/source condition/i);
    expect(why['EXCHANGE:2027:1:shared']).toMatch(/precedence/i);
    expect(why['DISTRIBUTION:2027-R1-swap-HOU-BKN']).toMatch(/precedence/i);
  });

  it('unready or changed source evidence supports nothing and keeps the readiness diagnostics', () => {
    const save = fixture();
    save.db.insert(swapRight).values([FIRST]).run();
    withSource(save, { swapPriorities: { first: 'one' } });
    const ctx = read(save);
    expect(ctx.sourceReady).toBe(false);
    expect(ctx.diagnostics.length).toBeGreaterThan(0);
    expect(ctx.distributions).toEqual([]);
    expect(ctx.unsupported).toEqual([{ class: 'EXCHANGE', id: 'EXCHANGE:2033:1:first', pickIds: ['2033-R1-BOS', '2033-R1-CHI'], reason: expect.stringMatching(/source evidence/i) }]);

    // A changed imported note no longer matches its encoding: that distribution is not normalized at all.
    const changed = fixture();
    const meta = changed.db.select().from(saveMeta).get()!;
    const src = meta.settings.pickSource as { conditions: { conditionText: string }[] };
    const conditions = src.conditions.map((n) => (n.conditionText.includes('right to swap first-round pick with BKN') ? { ...n, conditionText: n.conditionText.replace('right to swap first-round pick with BKN', 'FICTIONAL-TEST-EVIDENCE: terms changed and no longer encoded') } : n));
    withSource(changed, { conditions });
    expect(read(changed).distributions.map((d) => d.id)).not.toContain('2027-R1-swap-HOU-BKN');
  });

  it('keeps U15 source protection and the live claim horizon including legacy freeze restrictions', () => {
    const save = fixture();
    save.db.insert(swapRight).values(FIRST).run();
    const sourceRef = 'FICTIONAL-TEST-EVIDENCE: protected -> no exchange';
    withSource(save, { swapProtections: { first: {
      pickId: '2033-R1-BOS', protection: { kind: 'TOP_N', n: 4 }, outcome: 'NO_EXCHANGE', sourceRef,
    } } });
    save.db.update(draftPick).set({ extinguished: true }).where(eq(draftPick.id, '2033-R1-DET')).run();
    save.db.update(draftPick).set({ resolvedPlayerId: save.db.select().from(person).get()!.id }).where(eq(draftPick.id, '2033-R1-ATL')).run();
    const ctx = readPickRightsContext(save, { fromYear: 2033, toYear: 2033, legacyRestricted: new Set(['2033-R1-CHI']) });
    expect(ctx.sourceReady).toBe(true);
    expect(ctx.exchanges[0]).toMatchObject({
      rule: { protection: { pickId: '2033-R1-BOS', protection: { kind: 'TOP_N', n: 4 }, outcome: 'NO_EXCHANGE', sourceRef } },
      provenance: { protectionSourceRef: sourceRef },
    });
    expect(ctx.claims).toHaveLength(28);
    expect(ctx.claims.every(p => p.round === 1 && p.draftYear === 2033)).toBe(true);
    expect(ctx.claims.find(p => p.id === '2033-R1-CHI')).toMatchObject({ frozen: true });
    expect(ctx.claims.some(p => ['2033-R1-DET', '2033-R1-ATL'].includes(p.id))).toBe(false);
  });

  it.skip('reads without writing and does not mutate repeated calls', () => {
    const save = fixture();
    save.db.insert(swapRight).values([FIRST, SECOND]).run();
    withSource(save, { swapPriorities: { first: 1, second: 2 } });
    const before = JSON.stringify(save.db.select().from(saveMeta).get());
    const first = read(save);
    const distributionId = first.distributions[0]!.id;
    const originalHolder = first.distributions[0]!.rule.expectedHolders[0];
    (first.distributions[0]!.rule.expectedHolders as string[])[0] = 'FICTIONAL-MUTATED-HOLDER';
    first.exchanges[0]!.provenance.priority = 'DEFAULT';
    expect(read(save).distributions.find(d => d.id === distributionId)!.rule.expectedHolders[0]).toBe(originalHolder);
    expect(read(save).exchanges[0]!.provenance.priority).toBe('SOURCE');
    expect(JSON.stringify(save.db.select().from(saveMeta).get())).toBe(before);
  });

  it('2F1 integration: a supported sourced component is certified and leaves the P4 sentinel in inspect; refusals stay P4', () => {
    const members = ['2033-R1-BOS', '2033-R1-CHI', '2033-R1-DET'];
    const save = fixture(); save.db.insert(swapRight).values([FIRST, SECOND]).run(); withSource(save, { swapPriorities: { first: 1, second: 2 } });
    const ctx = read(save);
    expect(certifiedStepienExchanges(ctx, ctx.claims, 2027)).toEqual({ rules: ctx.exchanges.map(e => e.rule), pickIds: members });
    const pick = save.db.select().from(draftPick).all().find(p => p.round === 2 && p.currentOwnerId === 'BOS' && !p.extinguished && p.draftYear >= 2027)!;
    const proposal = { teams: ['BOS', 'CHI'], assets: [{ kind: 'PICK' as const, pickId: pick.id, from: 'BOS', to: 'CHI' }] };
    const certifiedRun = inspect(save, proposal).ctx;
    expect(members.some(id => certifiedRun.stepienUnowned?.includes(id))).toBe(false);
    expect(certifiedRun.stepienSwaps?.map(r => r.id).sort()).toEqual(['first', 'second']);
    // Missing precedence, a frozen member, or an unready source: nothing certified, members stay P4.
    const unsorted = fixture(); unsorted.db.insert(swapRight).values([FIRST, SECOND]).run(); withSource(unsorted, { swapPriorities: { first: 1 } });
    expect(certifiedStepienExchanges(read(unsorted), read(unsorted).claims, 2027).rules).toEqual([]);
    expect(members.every(id => inspect(unsorted, proposal).ctx.stepienUnowned?.includes(id))).toBe(true);
    const frozen = readPickRightsContext(save, { fromYear: 2027, toYear: 2033, legacyRestricted: new Set(['2033-R1-CHI']) });
    expect(certifiedStepienExchanges(frozen, frozen.claims, 2027).rules).toEqual([]);
    expect(certifiedStepienExchanges({ ...ctx, sourceReady: false }, ctx.claims, 2027).rules).toEqual([]);
  });

  it.skip('2F2: a complete flat sourced distribution gives count-only Stepien owners; incomplete or changed ones stay P4', () => {
    const save = fixture();
    const ctx = read(save);
    const swap = ctx.distributions.find(d => d.id === '2027-R1-swap-HOU-BKN')!;
    const members = swap.rule.assets.map(a => ('pickId' in a ? a.pickId : '')).sort();
    const got = certifiedStepienDistributions(ctx, ctx.claims, 2027);
    expect(got.pickIds).toEqual(expect.arrayContaining(members));
    // Per-team counts equal the sourced awards in every slot order.
    const counts = (teams: string[]) => teams.reduce<Record<string, number>>((m, t) => ({ ...m, [t]: (m[t] ?? 0) + 1 }), {});
    expect(counts(members.map(id => got.owners[id]!))).toEqual(counts(swap.rule.awards.map(a => (a as { toTeamId: string }).toTeamId)));
    // An incomplete award (unstated alternative) is never certified.
    const pending = ctx.distributions.find(d => d.id === '2027-R1-pool-MIL-NOP')!;
    expect(pending.rule.assets.some(a => 'pickId' in a && got.pickIds.includes(a.pickId))).toBe(false);
    // Holders that no longer match the recorded expected holders fail closed.
    const moved = { ...ctx, claims: ctx.claims.map(p => (p.id === members[0] ? { ...p, currentOwnerId: 'ZZZ' } : p)) };
    expect(certifiedStepienDistributions(moved, moved.claims, 2027).pickIds.some(id => members.includes(id))).toBe(false);
    expect(certifiedStepienDistributions({ ...ctx, sourceReady: false }, ctx.claims, 2027).pickIds).toEqual([]);
    // Inspect: members leave the P4 sentinel and carry their Stepien-only owners; the saved owners are untouched.
    const pick = save.db.select().from(draftPick).all().find(p => p.round === 2 && p.currentOwnerId === 'BOS' && !p.extinguished && p.draftYear >= 2027)!;
    const i = inspect(save, { teams: ['BOS', 'CHI'], assets: [{ kind: 'PICK', pickId: pick.id, from: 'BOS', to: 'CHI' }] }).ctx;
    expect(members.some(id => i.stepienUnowned?.includes(id))).toBe(false);
    expect(members.map(id => i.stepienOwners?.[id])).toEqual(members.map(id => got.owners[id]));
    expect(members.map(id => i.picks[id]!.currentOwnerId)).toEqual(members.map(id => ctx.claims.find(p => p.id === id)!.currentOwnerId));
  });
});
