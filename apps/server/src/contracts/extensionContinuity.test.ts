import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { contractExtension, extensionOffer, openSaveDb, type SaveHandle } from '@nba/schema';
import { importTrustedExtensionEvidence } from './extensionEvidence.js';
import { extensionClock } from './extensionClock.js';
import { advanceExtensionCoverageInTransaction as advance, beginExtensionDayTransitionInTransaction as begin, captureExtensionContinuityState as capture, checkExtensionContinuity as check, completeExtensionDayTransitionInTransaction as complete, invalidateExtensionContinuityInTransaction as invalidate, recordExtensionMutationInTransaction as mutation, registerExtensionBaselineInTransaction as register, type ExtensionTransitionToken } from './extensionContinuity.js';

const saves: SaveHandle[] = [], dirs: string[] = [];
afterEach(() => { for (const s of saves.splice(0)) s.close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const today = extensionClock('2026-11-12'), tomorrow = extensionClock('2026-11-13');
function fixture(path = ':memory:', through = today.evidenceAsOf, unknown = false, sourceStart = 2024) {
  const s = openSaveDb(path); saves.push(s);
  s.sqlite.exec(`INSERT INTO team(id,abbrev,city,name,conference,division,bae_used_seasons,designated_player_slots_used) VALUES ('T','TT','Test','Team','EAST','ATLANTIC','[]',0),('U','UU','Other','Team','WEST','PACIFIC','[]',0);
    INSERT INTO save_meta(id,name,save_seed,engine_version,schema_version,user_team_id,current_date,day_index,settings,created_at) VALUES ('save','fixture',1,'test',5,'T','2026-11-12',7,'{"preserved":true}','2026-11-12');
    INSERT INTO person(id,first_name,last_name,nationality,kind) VALUES ('P','Test','Player','[]','PLAYER');
    INSERT INTO player(person_id,positions,yos,no_trade_clause,injury_status) VALUES ('P','[]',4,0,'HEALTHY');
    INSERT INTO contract(id,player_id,team_id,type,mechanism,signed_date,start_season,trade_kicker_waived,is_designated,conditional_max_clause,poison_pill_active,over38_adjust,signed_via_sign_and_trade,offer_sheet_arenas_averaging) VALUES ('C','P','T','STANDARD','CAP_ROOM','2024-07-01',2024,0,0,0,0,0,0,0);
    INSERT INTO contract_year(id,contract_id,team_id,season,base_salary,cap_hit,tax_hit,guarantee_type,guarantee_amount,option_type,likely_bonus,unlikely_bonus,is_reimbursed_min) VALUES ('CY','C','T',2026,1000000,1000000,1000000,'FULL',1000000,'NONE',0,0,0);
    INSERT INTO roster_slot(id,team_id,player_id,slot_type,since,two_way_active_games,is_inactive) VALUES ('R','T','P','STANDARD','2024-07-01',0,0);`);
  const content = 'SYNTHETIC TEST SOURCE: complete fixture history, not real League facts.';
  const originalTermSeasons = Array.from({ length: 2027 - sourceStart }, (_, i) => sourceStart + i);
  const years = originalTermSeasons.map(season => ({ season, baseSalary: 1_000_000, capHit: 1_000_000, taxHit: 1_000_000, guaranteeType: 'FULL', guaranteeAmount: 1_000_000, optionType: 'NONE', optionExercised: null, likelyBonus: 0, unlikelyBonus: 0 }));
  const history = { playerId: 'P', teamId: 'T', originalExecutedOn: `${sourceStart}-07-01`, originalTermSeasons, latestExtension: null, latestRenegotiation: null, etoExercised: false, optionResolution: { kind: 'NO_OPTION' }, firstContractTeamId: 'T', firstContractSeason: 2022, movements: [], completionBird: 'FULL_BIRD', isCurrentUnterminatedContract: true, priorSeasonOpeners: [], coverage: { firstSeason: 2022, through, originalTerm: true, latestExtendedTerm: true, movements: true, renegotiations: true, options: true }, termYears: years };
  const service = { playerId: 'P', yosAtSigning: 2, yosAtExtensionStart: 5, completionBird: 'FULL_BIRD', firstSeason: 2022, through, creditPolicyRef: 'fixture:service' };
  importTrustedExtensionEvidence(s, { version: 1, source: { ref: 'fixture:synthetic', content, digest: createHash('sha256').update(content).digest('hex') }, recordedAt: through, accolades: [], evidence: [ ['H', 'CONTRACT_HISTORY', history], ['S', 'SERVICE_HISTORY', service] ].map(([id, kind, payload]) => ({ id, kind, subjectId: 'P', contractId: 'C', season: null, effectiveAt: through, supersedesId: null, status: unknown ? 'UNKNOWN' : 'KNOWN', payload: unknown ? null : payload, reason: unknown ? 'Fixture explicitly unavailable' : null })) });
  return s;
}
const registered = (s: SaveHandle) => s.sqlite.transaction(() => register(s, 'C', { teamId: 'T', clock: today })).immediate();
const start = (s: SaveHandle) => begin(s, { from: today, to: tomorrow, teamId: 'T', dayReceiptId: 'synthetic-day:7:8', fromDayIndex: 7 });
const receipt = () => ({ id: 'synthetic-day:7:8', phase: 'DAY_BOUNDARY_REACHED' as const, fromClock: today, reachedClock: tomorrow, fromDayIndex: 7, reachedDayIndex: 8, eventIds: ['synthetic-world-day-complete:7'] });
const extend = (s: SaveHandle, token: ExtensionTransitionToken) => advance(s, { from: today.evidenceAsOf, to: tomorrow.evidenceAsOf, teamId: 'T', dayReceiptId: 'synthetic-day:7:8', token });
function settings(s: SaveHandle) { return JSON.parse((s.sqlite.prepare('SELECT settings FROM save_meta').get() as any).settings); }

describe('registered extension continuity foundation (synthetic parent receipts only)', () => {
  it('requires current sourced registration, preserves namespaces and keeps pure checks read only', () => {
    const s = fixture(); const before = s.sqlite.serialize();
    expect(check(s, 'C', today.evidenceAsOf)).toMatchObject({ ok: false, code: 'EXTENSION_CONTINUITY_GAP' });
    expect(s.sqlite.serialize()).toEqual(before);
    expect(() => register(s, 'C', { teamId: 'T', clock: today })).toThrow(/transaction/);
    registered(s); expect(settings(s).preserved).toBe(true);
    const after = s.sqlite.serialize(); expect(check(s, 'C', today.evidenceAsOf).ok).toBe(true); expect(check(s, 'C', tomorrow.evidenceAsOf).ok).toBe(false); expect(s.sqlite.serialize()).toEqual(after);
    expect(registered(s)).toEqual(settings(s).extensionContinuityV1.checkpoints.C);
    expect(s.sqlite.prepare('SELECT count(*) n FROM cba_evidence').get()).toEqual({ n: 2 });
  });
  it.each(['stale', 'unknown', 'missing'])('never registers %s history from unchanged rows', kind => {
    const s = fixture(':memory:', kind === 'stale' ? extensionClock('2026-11-11').evidenceAsOf : today.evidenceAsOf, kind === 'unknown');
    if (kind === 'missing') s.sqlite.prepare("UPDATE save_meta SET current_date='2026-11-13'").run();
    expect(() => registered(s)).toThrow(); expect(settings(s).extensionContinuityV1).toBeUndefined();
  });
  it('uses complete 2023–26 source origin over truncated raw 2026 fallback without rewriting it', () => {
    const s = fixture(':memory:', today.evidenceAsOf, false, 2023);
    s.sqlite.prepare("UPDATE contract SET signed_date='2026-07-01',start_season=2026 WHERE id='C'").run();
    registered(s); expect(check(s, 'C', today.evidenceAsOf).ok).toBe(true);
    expect(s.sqlite.prepare("SELECT signed_date,start_season FROM contract WHERE id='C'").get()).toEqual({ signed_date: '2026-07-01', start_season: 2026 });
    s.sqlite.prepare("UPDATE contract SET signed_date='2026-07-02' WHERE id='C'").run();
    expect(check(s, 'C', today.evidenceAsOf)).toMatchObject({ ok: false, code: 'EXTENSION_CONTINUITY_STATE_CHANGED' });
  });
  it('requires actual reached parent authority; token plus unchanged rows cannot bridge time', () => {
    const s = fixture(); registered(s);
    s.sqlite.transaction(() => {
      const token = start(s);
      expect(() => extend(s, token)).toThrow(/reached/);
      expect(() => complete(s, token, undefined as any)).toThrow();
      expect(() => complete(s, token, { ...receipt(), reachedClock: today })).toThrow(/wrong-clock/);
      expect(() => complete(s, token, { ...receipt(), reachedDayIndex: 7 })).toThrow(/wrong-clock/);
      expect(check(s, 'C', tomorrow.evidenceAsOf).ok).toBe(false);
      complete(s, token, receipt()); extend(s, token); extend(s, token);
    }).immediate();
    expect(check(s, 'C', tomorrow.evidenceAsOf).ok).toBe(true);
    expect(check(s, 'C', extensionClock('2026-11-14').evidenceAsOf)).toMatchObject({ ok: false, code: 'EXTENSION_CONTINUITY_GAP' });
    const rows = s.sqlite.prepare("SELECT source_kind,source_ref,recorded_at,effective_at FROM cba_evidence WHERE source_kind='SIMULATION'").all() as any[];
    expect(rows).toHaveLength(2); expect(rows.every(r => r.recorded_at === tomorrow.evidenceAsOf && r.effective_at === tomorrow.evidenceAsOf && r.source_ref.includes('synthetic-day:7:8'))).toBe(true);
    expect(s.sqlite.prepare("SELECT source_kind,payload FROM cba_evidence WHERE id='H'").get()).toMatchObject({ source_kind: 'TRUSTED_IMPORT' });
  });
  it('rolls back coverage/checkpoint together, and refuses a rolled-back token', () => {
    const s = fixture(); registered(s); const original = settings(s); let token!: ExtensionTransitionToken;
    expect(() => s.sqlite.transaction(() => { token = start(s); complete(s, token, receipt()); extend(s, token); throw new Error('injected parent failure'); }).immediate()).toThrow(/injected/);
    expect(settings(s)).toEqual(original); expect(check(s, 'C', tomorrow.evidenceAsOf).ok).toBe(false);
    expect(() => s.sqlite.transaction(() => extend(s, token)).immediate()).toThrow(/active/);
    expect(s.sqlite.prepare('SELECT count(*) n FROM cba_evidence').get()).toEqual({ n: 2 });
  });
  it('reopens immutable receipt chain with no historical rewrites', () => {
    const dir = mkdtempSync(join(tmpdir(), 'extension-continuity-')); dirs.push(dir); const path = join(dir, 'save.sqlite');
    const s = fixture(path); registered(s); s.sqlite.transaction(() => { const token = start(s); complete(s, token, receipt()); extend(s, token); s.sqlite.prepare("UPDATE save_meta SET current_date='2026-11-13',day_index=8").run(); }).immediate();
    const h = s.sqlite.prepare("SELECT * FROM cba_evidence WHERE id='H'").get(); saves.splice(saves.indexOf(s), 1); s.close();
    const reopened = openSaveDb(path); saves.push(reopened);
    expect(check(reopened, 'C', tomorrow.evidenceAsOf).ok).toBe(true); expect(reopened.sqlite.prepare("SELECT * FROM cba_evidence WHERE id='H'").get()).toEqual(h);
    reopened.sqlite.transaction(() => advance(reopened, { from: today.evidenceAsOf, to: tomorrow.evidenceAsOf, teamId: 'T', dayReceiptId: receipt().id })).immediate();
    expect(reopened.sqlite.prepare('SELECT count(*) n FROM cba_evidence').get()).toEqual({ n: 4 });
    expect(() => reopened.sqlite.prepare("UPDATE cba_evidence SET reason='bad' WHERE id='H'").run()).toThrow(/immutable/);
  });
  it.each(['head', 'gap', 'missing-receipt', 'state'])('fails closed on %s contradiction', kind => {
    const s = fixture(); registered(s);
    s.sqlite.transaction(() => { const token = start(s); complete(s, token, receipt()); extend(s, token); }).immediate();
    if (kind === 'state') s.sqlite.prepare("UPDATE contract_year SET base_salary=999 WHERE id='CY'").run();
    else { const value = settings(s); const cp = value.extensionContinuityV1.checkpoints.C; if (kind === 'head') cp.historyHeadId = 'H'; if (kind === 'gap') cp.chainHash = '0'.repeat(64); if (kind === 'missing-receipt') cp.serviceHeadId = 'missing'; s.sqlite.prepare('UPDATE save_meta SET settings=?').run(JSON.stringify(value)); }
    expect(check(s, 'C', tomorrow.evidenceAsOf).ok).toBe(false);
  });
  it('rejects wrong from and skipped intervals', () => {
    const s = fixture(); registered(s);
    expect(() => s.sqlite.transaction(() => begin(s, { from: today, to: extensionClock('2026-11-14'), teamId: 'T', dayReceiptId: 'skip', fromDayIndex: 7 })).immediate()).toThrow(/adjacent/);
    s.sqlite.transaction(() => { const token = start(s); complete(s, token, receipt()); expect(() => advance(s, { from: extensionClock('2026-11-11').evidenceAsOf, to: tomorrow.evidenceAsOf, teamId: 'T', dayReceiptId: receipt().id, token })).toThrow(/match/); }).immediate();
  });
  it('checks contiguous per-day receipts while the parent saveMeta remains at the loop start', () => {
    const s = fixture(); registered(s); const next = extensionClock('2026-11-14');
    s.sqlite.transaction(() => {
      const first = start(s); complete(s, first, receipt()); extend(s, first);
      expect(() => begin(s, { from: tomorrow, to: next, teamId: 'T', dayReceiptId: 'wrong-index', fromDayIndex: 9 })).toThrow(/day index/);
      const second = begin(s, { from: tomorrow, to: next, teamId: 'T', dayReceiptId: 'synthetic-day:8:9', fromDayIndex: 8 });
      complete(s, second, { id: 'synthetic-day:8:9', phase: 'DAY_BOUNDARY_REACHED', fromClock: tomorrow, reachedClock: next, fromDayIndex: 8, reachedDayIndex: 9, eventIds: [] });
      advance(s, { from: tomorrow.evidenceAsOf, to: next.evidenceAsOf, teamId: 'T', dayReceiptId: 'synthetic-day:8:9', token: second });
    }).immediate();
    expect(check(s, 'C', next.evidenceAsOf).ok).toBe(true);
    expect(check(s, 'C', extensionClock('2026-11-15').evidenceAsOf).ok).toBe(false);
  });
  it('cannot recreate a lost checkpoint from simulation heads alone', () => {
    const s = fixture(); registered(s);
    s.sqlite.transaction(() => { const token = start(s); complete(s, token, receipt()); extend(s, token); }).immediate();
    s.sqlite.prepare("UPDATE save_meta SET current_date='2026-11-13',day_index=8,settings='{}'").run();
    expect(check(s, 'C', tomorrow.evidenceAsOf).ok).toBe(false);
    expect(() => s.sqlite.transaction(() => register(s, 'C', { teamId: 'T', clock: tomorrow })).immediate()).toThrow(/missing checkpoint/);
    expect(s.sqlite.prepare('SELECT count(*) n FROM cba_evidence').get()).toEqual({ n: 4 });
  });
  it('an instrumented trade away/back remains invalid despite identical current state', () => {
    const s = fixture(); registered(s); const original = capture(s, 'C');
    s.sqlite.transaction(() => {
      s.sqlite.prepare("UPDATE contract SET team_id='U' WHERE id='C'").run();
      mutation(s, { contractId: 'C', at: today.evidenceAsOf, kind: 'TRADE', sourceId: 'synthetic-trade-away', before: original, after: capture(s, 'C') });
      s.sqlite.prepare("UPDATE contract SET team_id='T' WHERE id='C'").run();
    }).immediate();
    expect(capture(s, 'C')).toEqual(original); expect(check(s, 'C', today.evidenceAsOf)).toMatchObject({ ok: false, code: 'EXTENSION_CONTINUITY_STATE_CHANGED' }); expect(() => registered(s)).toThrow(/Unsupported mutation/);
  });
  it('service epoch change blocks continuation without minting credited service', () => {
    const s = fixture(); registered(s);
    expect(() => s.sqlite.transaction(() => { const token = start(s); complete(s, token, receipt()); s.sqlite.prepare("UPDATE player SET yos=yos+1 WHERE person_id='P'").run(); extend(s, token); }).immediate()).toThrow(/legal service/);
    s.sqlite.transaction(() => { const before = capture(s, 'C'); s.sqlite.prepare("UPDATE player SET yos=yos+1 WHERE person_id='P'").run(); mutation(s, { contractId: 'C', at: today.evidenceAsOf, kind: 'ANNUAL_DEVELOPMENT', sourceId: 'synthetic-yos', before, after: capture(s, 'C') }); }).immediate();
    expect(check(s, 'C', today.evidenceAsOf)).toMatchObject({ ok: false, code: 'EXTENSION_SERVICE_CREDIT_REQUIRED' });
    expect(JSON.parse((s.sqlite.prepare("SELECT payload FROM cba_evidence WHERE id='S'").get() as any).payload).yosAtSigning).toBe(2);
  });
  it('explicit invalidation is atomic and does not seed missing source facts', () => {
    const s = fixture(); registered(s); s.sqlite.transaction(() => invalidate(s, 'C', today.evidenceAsOf, 'unsupported renegotiation')).immediate();
    expect(check(s, 'C', today.evidenceAsOf).ok).toBe(false); expect(s.sqlite.prepare('SELECT count(*) n FROM cba_evidence').get()).toEqual({ n: 2 });
  });
});

describe('review regressions: per-attempt capability and accepted-obligation coherence', () => {
  const evidenceCount = (s: SaveHandle) => s.sqlite.prepare('SELECT count(*) n FROM cba_evidence').get();
  it('a rolled-back completed token cannot complete or advance after an identical fresh begin', () => {
    const s = fixture(); registered(s); let old!: ExtensionTransitionToken;
    expect(() => s.sqlite.transaction(() => { old = start(s); complete(s, old, receipt()); extend(s, old); throw new Error('rollback'); }).immediate()).toThrow('rollback');
    expect(evidenceCount(s)).toEqual({ n: 2 });
    expect(() => s.sqlite.transaction(() => { start(s); extend(s, old); }).immediate()).toThrow(/active/);
    expect(() => s.sqlite.transaction(() => { start(s); complete(s, old, receipt()); }).immediate()).toThrow(/active/);
    expect(evidenceCount(s)).toEqual({ n: 2 });
    expect(check(s, 'C', tomorrow.evidenceAsOf).ok).toBe(false);
    // An ordinary fresh attempt still completes; its own retry stays idempotent.
    s.sqlite.transaction(() => { const fresh = start(s); complete(s, fresh, receipt()); extend(s, fresh); extend(s, fresh); }).immediate();
    expect(check(s, 'C', tomorrow.evidenceAsOf).ok).toBe(true);
    expect(evidenceCount(s)).toEqual({ n: 4 });
  });
  it('a superseded begin in the same transaction loses capability to the newer attempt', () => {
    const s = fixture(); registered(s);
    expect(() => s.sqlite.transaction(() => {
      const first = start(s);
      s.sqlite.prepare("UPDATE save_meta SET settings=json_set(settings,'$.extensionContinuityV1.pending',json('null'))").run();
      start(s); complete(s, first, receipt());
    }).immediate()).toThrow(/active/);
  });
  function offerRows(s: SaveHandle, status: 'ACCEPTED' | 'PENDING') {
    const history = JSON.parse((s.sqlite.prepare("SELECT payload FROM cba_evidence WHERE id='H'").get() as any).payload);
    const originalTerm = { historyId: 'H', originalExecutedOn: history.originalExecutedOn, originalTermSeasons: history.originalTermSeasons, latestExtension: null, years: history.termYears };
    const agreement = { version: 1 as const, data: { kind: 'STANDARD_VETERAN_FIXED' as const, playerId: 'P', contractId: 'C', negotiatingTeamId: 'T', firstSeason: 2027, execution: { at: today.evidenceAsOf, onET: today.executedOnET, clockPolicy: 'EXTENSION_NOON_ET_V1' as const }, originalTerm, firstYearTerms: { kind: 'FIXED' as const, amount: 1_000_000 }, agreedYears: [{ ...history.termYears[0], season: 2027 }], adjustmentPolicy: 'CBA_2023_FIXED_EXTENSION_START_RECONCILIATION_V1' as const, evidenceIds: ['H', 'S'], validationInputHash: 'a'.repeat(64) } };
    const snapshot = { version: 1 as const, data: {} };
    s.db.insert(extensionOffer).values({ id: 'offer', teamId: 'T', playerId: 'P', contractId: 'C', kind: 'VETERAN', status, createdAt: today.evidenceAsOf, respondOn: today.evidenceAsOf, expiresAt: today.evidenceAsOf, idempotencyKey: 'fixture', requestHash: 'a', stateVersion: 'a', proposal: agreement, evidenceIds: ['H', 'S'], inputHash: 'a', ruleVersion: 'fixture', modelVersion: 'fixture', originalTermSnapshot: snapshot }).run();
    if (status === 'ACCEPTED') s.db.insert(contractExtension).values({ id: 'extension', offerId: 'offer', contractId: 'C', kind: 'VETERAN', executedAt: today.evidenceAsOf, executedOnET: today.executedOnET, firstSeason: 2027, agreedTerms: agreement, originalTermSnapshot: { version: 1, data: { playerId: 'P', contractId: 'C', originalTerm } }, validationSnapshot: snapshot, evidenceIds: ['H', 'S'], resolutionState: 'PENDING_START_YEAR' }).run();
  }
  it('refuses to register no-extension history while an accepted obligation exists', () => {
    const s = fixture(); offerRows(s, 'ACCEPTED');
    expect(() => registered(s)).toThrow(/accepted extension/i);
    expect(settings(s).extensionContinuityV1).toBeUndefined();
    expect(evidenceCount(s)).toEqual({ n: 2 });
  });
  it('still registers while only a pending, unaccepted offer exists', () => {
    const s = fixture(); offerRows(s, 'PENDING');
    registered(s);
    expect(check(s, 'C', today.evidenceAsOf).ok).toBe(true);
  });
});

describe('rereview regressions: reached authority must roll back with the database', () => {
  const evidenceCount = (s: SaveHandle) => (s.sqlite.prepare('SELECT count(*) n FROM cba_evidence').get() as { n: number }).n;
  it('a committed begin whose complete rolled back cannot advance from in-memory reached state', () => {
    const s = fixture(); registered(s); let token!: ExtensionTransitionToken;
    s.sqlite.transaction(() => { token = start(s); }).immediate();
    expect(() => s.sqlite.transaction(() => { complete(s, token, receipt()); extend(s, token); throw new Error('parent day failed'); }).immediate()).toThrow('parent day failed');
    expect(() => s.sqlite.transaction(() => extend(s, token)).immediate()).toThrow(/reached|active/);
    expect(evidenceCount(s)).toBe(2); expect(check(s, 'C', tomorrow.evidenceAsOf).ok).toBe(false);
    // The same committed attempt can still legitimately complete again and advance.
    s.sqlite.transaction(() => { complete(s, token, receipt()); extend(s, token); }).immediate();
    expect(check(s, 'C', tomorrow.evidenceAsOf).ok).toBe(true); expect(evidenceCount(s)).toBe(4);
  });
  it('a stale token on another handle cannot use an identical begin made by a different handle', () => {
    const dir = mkdtempSync(join(tmpdir(), 'extension-continuity-')); dirs.push(dir); const path = join(dir, 'save.sqlite');
    const s1 = fixture(path); registered(s1); let old!: ExtensionTransitionToken;
    expect(() => s1.sqlite.transaction(() => { old = start(s1); complete(s1, old, receipt()); throw new Error('rollback'); }).immediate()).toThrow('rollback');
    const s2 = openSaveDb(path); saves.push(s2);
    s2.sqlite.transaction(() => { start(s2); }).immediate();
    expect(() => s1.sqlite.transaction(() => extend(s1, old)).immediate()).toThrow(/reached|active/);
    expect(() => s1.sqlite.transaction(() => complete(s1, old, receipt())).immediate()).toThrow(/active/);
    expect(evidenceCount(s1)).toBe(2); expect(check(s1, 'C', tomorrow.evidenceAsOf).ok).toBe(false);
  });
});
