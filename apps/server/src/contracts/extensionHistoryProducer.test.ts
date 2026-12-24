import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { cbaEvidence, openSaveDb, saveMeta, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { seedSave } from '../save/newSave.js';
import { cleanup, track } from '../draft/testFixture.js';
import { BASELINE_FIXTURE_CONTRACTS, baselineContract, baselineLeague, baselinePlayer } from '../save/importBaseline.fixture.js';
import { extensionClock } from './extensionClock.js';
import { checkExtensionEvidenceIdentityAndCoverage, importTrustedExtensionEvidence, readEffectiveExtensionEvidence } from './extensionEvidence.js';
import { checkExtensionContinuity, invalidateExtensionContinuityInTransaction, registerExtensionBaselineInTransaction } from './extensionContinuity.js';
import { IMPORT_BASELINE_LABEL, IMPORT_BASELINE_MODEL, parseProducerReceipt, producerAuthority } from './extensionProducerAuthority.js';
import { producerAssertionDigest, projectProducerHistoryAt, refreshProducerHeadsInTransaction, seedImportBaselineEligibilityInTransaction } from './extensionHistoryProducer.js';

afterEach(cleanup);
const SEED = '2026-11-01', NOON = extensionClock(SEED).evidenceAsOf;
const dated = () => new Set(BASELINE_FIXTURE_CONTRACTS.filter(c => c.signedDate).map(c => baselineContract(c.key)));
function world(startDate = SEED, before?: (s: SaveHandle) => void) {
  const s = track(openSaveDb(':memory:'));
  seedSave(s, baselineLeague('FICTIONAL'), { name: 'producer', saveSeed: 5, startDate, userTeamId: 'BOS' });
  before?.(s);
  s.sqlite.transaction(() => seedImportBaselineEligibilityInTransaction(s, { startDate, season: 2026, importedSignedDateContractIds: dated() })).immediate();
  return s;
}
const id = (s: SaveHandle, key: string, kind: 'CONTRACT_HISTORY' | 'SERVICE_HISTORY' = 'CONTRACT_HISTORY', at = NOON) => readEffectiveExtensionEvidence(s, { kind, subjectId: baselinePlayer(key), contractId: baselineContract(key), season: null }, at);
const row = (s: SaveHandle, rowId: string) => s.db.select().from(cbaEvidence).where(eq(cbaEvidence.id, rowId)).get()!;
const history = (s: SaveHandle, key: string, at = NOON) => { const h = readEffectiveExtensionEvidence(s, { kind: 'CONTRACT_HISTORY', subjectId: baselinePlayer(key), contractId: baselineContract(key), season: null }, at); if (h.status !== 'KNOWN') throw new Error(`expected KNOWN ${key}: ${h.reason}`); return h; };
const yearRows = (s: SaveHandle) => JSON.stringify(s.sqlite.prepare('SELECT * FROM contract_year ORDER BY id').all());
const PROVENANCE = { model: IMPORT_BASELINE_MODEL, classification: 'SECONDARY_USER_APPROVED', convention: 'GAME_CONVENTION', label: IMPORT_BASELINE_LABEL };

describe('1C5b1 import baseline producer (internal, fictional fixture)', () => {
  it('seeds labelled STANDARD and U12 VETERAN_EXTENSION heads with live-only salary years and an explicit unsourced marker', () => {
    const s = world();
    const std = history(s, 'std');
    expect(row(s, std.ref)).toMatchObject({ sourceKind: 'SIMULATION', status: 'KNOWN', effectiveAt: NOON, recordedAt: NOON, supersedesId: null });
    expect(parseProducerReceipt(row(s, std.ref))).toMatchObject({ model: IMPORT_BASELINE_MODEL, event: 'IMPORT_BASELINE', at: NOON, kind: 'CONTRACT_HISTORY', contractId: baselineContract('std') });
    expect(std.value).toMatchObject({ teamId: 'BOS', originalExecutedOn: '2024-07-08', originalTermSeasons: [2024, 2025, 2026], latestExtension: null, firstContractTeamId: 'BOS', firstContractSeason: 2018, movements: [], completionBird: 'FULL_BIRD', optionResolution: { kind: 'NO_OPTION' }, provenance: PROVENANCE,
      baseline: { model: IMPORT_BASELINE_MODEL, firstSourcedSeason: 2026, elapsedTermYears: 'UNSOURCED', executionDateBasis: 'IMPORTED_MOST_RECENT_DATE', originalTermBasis: 'GAME_IMPORTED_CURRENT_TERM_V1', dvTeamHistory: 'UNSOURCED', conventionExercisedOptionSeasons: [] } });
    expect(std.value.termYears).toEqual([{ season: 2026, baseSalary: 12_345_678, capHit: 12_345_678, taxHit: 12_345_678, guaranteeType: 'FULL', guaranteeAmount: 12_345_678, optionType: 'NONE', optionExercised: null, likelyBonus: 0, unlikelyBonus: 0 }]);
    expect(std.value.coverage.through).toBe(NOON);
    const service = id(s, 'std', 'SERVICE_HISTORY');
    expect(service).toMatchObject({ status: 'KNOWN', value: { yosAtSigning: 8, yosAtExtensionStart: null, completionBird: 'FULL_BIRD', through: NOON, provenance: PROVENANCE } });
    const vet = history(s, 'vet');
    expect(vet.value).toMatchObject({ originalExecutedOn: '2024-08-02', originalTermSeasons: [2024, 2025, 2026], latestExtension: { executedOn: '2024-08-02', termSeasons: [2024, 2025, 2026] }, baseline: { dvTeamHistory: 'SOURCED_CONVENTION' } });
    expect(history(s, 'vetnodate').value).toMatchObject({ originalExecutedOn: '2026-07-01', originalTermSeasons: [2026, 2027], completionBird: 'NOT_FULL_BIRD', baseline: { executionDateBasis: 'GAME_FALLBACK_JULY_1' } });
    expect(history(s, 'vetlong').value.latestExtension!.termSeasons).toEqual([2021, 2022, 2023, 2024, 2025, 2026, 2027, 2028, 2029, 2030]);
    expect(history(s, 'vetlong').value.termYears.map(y => y.season)).toEqual([2026, 2027, 2028, 2029, 2030]);
    expect(producerAuthority(s, row(s, std.ref))).toMatchObject({ model: IMPORT_BASELINE_MODEL });
  });

  it('P10-6: persists sourced draft facts and never treats tenure as sourced when the draft team differs', () => {
    const league = baselineLeague('FICTIONAL');
    const other = league.teams.find(t => t.id !== 'BOS')!.id;
    const vet = league.players.find(p => p.id === baselinePlayer('vet'))!;
    vet.draft = { status: 'DRAFTED', year: 2018, round: 1, pick: 7, bbrefTeam: 'X', teamId: other, source: 'fixture' };
    league.players.find(p => p.id === baselinePlayer('std'))!.draft = { status: 'DRAFTED', year: 2018, round: 1, pick: 9, bbrefTeam: 'SEA', teamId: null, source: 'fixture' };
    const s = track(openSaveDb(':memory:'));
    seedSave(s, league, { name: 'draft', saveSeed: 5, startDate: SEED, userTeamId: 'BOS' });
    expect(s.sqlite.prepare('SELECT draft_year, draft_round, draft_pick, draft_team_id FROM player WHERE person_id=?').get(vet.id)).toEqual({ draft_year: 2018, draft_round: 1, draft_pick: 7, draft_team_id: other });
    expect(s.sqlite.prepare('SELECT draft_team_id FROM player WHERE person_id=?').get(baselinePlayer('std'))).toEqual({ draft_team_id: null });
    s.sqlite.transaction(() => seedImportBaselineEligibilityInTransaction(s, { startDate: SEED, season: 2026, importedSignedDateContractIds: dated() })).immediate();
    expect(history(s, 'vet').value.baseline?.dvTeamHistory).toBe('UNSOURCED');
  });

  it('applies U5 current-season and U13 pre-save-deadline rookie options in the baseline only, never rewriting saved rows', () => {
    const plain = track(openSaveDb(':memory:'));
    seedSave(plain, baselineLeague('FICTIONAL'), { name: 'plain', saveSeed: 5, startDate: SEED, userTeamId: 'BOS' });
    const s = world();
    expect(yearRows(s)).toBe(yearRows(plain));
    const r1 = history(s, 'r1').value, r2 = history(s, 'r2').value, r3 = history(s, 'r3').value;
    expect(r1).toMatchObject({ originalTermSeasons: [2025, 2026, 2027, 2028], originalExecutedOn: '2025-07-01', optionResolution: { kind: 'UNKNOWN', reason: 'PENDING_OPTION_DECISION' }, baseline: { conventionExercisedOptionSeasons: [2027], dvTeamHistory: 'SOURCED_CONVENTION' } });
    expect(r1.termYears.map(y => [y.season, y.optionType, y.optionExercised])).toEqual([[2026, 'NONE', null], [2027, 'ROOKIE_TEAM_OPTION', true], [2028, 'ROOKIE_TEAM_OPTION', null]]);
    expect(r2).toMatchObject({ originalTermSeasons: [2024, 2025, 2026, 2027], optionResolution: { kind: 'EXERCISED', season: 2027, decidedAt: NOON }, baseline: { conventionExercisedOptionSeasons: [2026, 2027] } });
    expect(r3).toMatchObject({ originalTermSeasons: [2023, 2024, 2025, 2026], optionResolution: { kind: 'EXERCISED', season: 2026 }, baseline: { conventionExercisedOptionSeasons: [2026] } });
    expect(r3.termYears).toEqual([expect.objectContaining({ season: 2026, optionType: 'ROOKIE_TEAM_OPTION', optionExercised: true, baseSalary: 6_543_211 })]);
  });

  it('keeps a Y4 option pending on/after its deadline day and preserves an explicit decline', () => {
    const onDeadline = world('2026-10-31');
    expect(history(onDeadline, 'r2', extensionClock('2026-10-31').evidenceAsOf).value).toMatchObject({ optionResolution: { kind: 'UNKNOWN', reason: 'PENDING_OPTION_DECISION' }, baseline: { conventionExercisedOptionSeasons: [2026] } });
    const declined = world(SEED, s => s.sqlite.prepare('UPDATE contract_year SET option_exercised=0 WHERE contract_id=? AND season=2027').run(baselineContract('r2')));
    expect(id(declined, 'r2')).toMatchObject({ status: 'UNKNOWN', reason: 'EXTENSION_IMPORT_ROOKIE_OPTION_DECLINED' });
    expect((declined.sqlite.prepare('SELECT option_exercised FROM contract_year WHERE contract_id=? AND season=2027').get(baselineContract('r2')) as { option_exercised: number }).option_exercised).toBe(0);
  });

  it('records explicit UNKNOWN diagnostics for anomalous rookies and option-bearing veterans, skips unsupported types, and is idempotent', () => {
    const s = world();
    expect(id(s, 'ranom')).toMatchObject({ status: 'UNKNOWN', reason: 'EXTENSION_IMPORT_ROOKIE_TERM_ANOMALY' });
    expect(id(s, 'optvet')).toMatchObject({ status: 'UNKNOWN', reason: 'EXTENSION_IMPORT_VETERAN_OPTION_UNSOURCED' });
    expect(id(s, 'mini')).toMatchObject({ status: 'UNKNOWN', reason: 'No sourced evidence revision covers this identity/as-of instant' });
    expect(history(s, 'std').value.termYears).toHaveLength(1);
    const before = s.sqlite.serialize();
    expect(s.sqlite.transaction(() => seedImportBaselineEligibilityInTransaction(s, { startDate: SEED, season: 2026, importedSignedDateContractIds: dated() })).immediate()).toMatchObject({ known: 0, unknown: 0 });
    expect(s.sqlite.serialize()).toEqual(before);
    s.sqlite.prepare('UPDATE contract_year SET base_salary=12345679 WHERE contract_id=?').run(baselineContract('std'));
    expect(() => s.sqlite.transaction(() => seedImportBaselineEligibilityInTransaction(s, { startDate: SEED, season: 2026, importedSignedDateContractIds: dated() })).immediate()).toThrow(/Conflicting/);
    expect(() => seedImportBaselineEligibilityInTransaction(s, { startDate: SEED, season: 2026, importedSignedDateContractIds: dated() })).toThrow(/transaction/);
  });

  it('projects a verified producer head read-only through a later noon and fails stale on any asserted-fact change', () => {
    const s = world(), later = extensionClock('2026-11-09').evidenceAsOf;
    s.db.update(saveMeta).set({ currentDate: '2026-11-09' }).run();
    const before = s.sqlite.serialize(), changes = s.sqlite.prepare('SELECT total_changes() n').get();
    const p = projectProducerHistoryAt(s, baselineContract('std'), later);
    expect(p).toMatchObject({ status: 'KNOWN', history: { ref: history(s, 'std').ref, value: { coverage: { through: later } } }, service: { value: { through: later } } });
    expect(s.sqlite.serialize()).toEqual(before);
    expect(s.sqlite.prepare('SELECT total_changes() n').get()).toEqual(changes);
    expect(projectProducerHistoryAt(s, baselineContract('std'), extensionClock('2026-10-30').evidenceAsOf).status).not.toBe('KNOWN');
    const mutations: [string, string][] = [
      ['salary', `UPDATE contract_year SET base_salary=base_salary+1 WHERE contract_id='${baselineContract('std')}'`],
      ['yos', `UPDATE player SET yos=yos+1 WHERE person_id='${baselinePlayer('std')}'`],
      ['roster', `UPDATE roster_slot SET team_id='CHI' WHERE player_id='${baselinePlayer('std')}'`],
      ['option', `UPDATE contract_year SET option_exercised=1 WHERE contract_id='${baselineContract('r1')}' AND season=2028`],
      ['termination', `UPDATE contract SET terminated_date='2026-11-02' WHERE id='${baselineContract('std')}'`],
    ];
    for (const [name, sql] of mutations) {
      const m = world();
      m.db.update(saveMeta).set({ currentDate: '2026-11-09' }).run();
      // Establish that the unchanged reached fixture projects before testing each digest mutation.
      expect(projectProducerHistoryAt(m, baselineContract(name === 'option' ? 'r1' : 'std'), later).status, name).toBe('KNOWN');
      m.sqlite.exec(sql);
      const contract = name === 'option' ? baselineContract('r1') : baselineContract('std');
      expect(projectProducerHistoryAt(m, contract, later), name).toMatchObject({ status: 'STALE' });
    }
    expect(producerAssertionDigest(s, baselineContract('std'))).toMatch(/^[a-f0-9]{64}$/);
  });

  it('refuses projection or persisted refresh beyond the reached save noon without writing future evidence', () => {
    const s = world(), tomorrow = extensionClock('2026-11-02');
    const before = s.sqlite.serialize(), changes = s.sqlite.prepare('SELECT total_changes() n').get();
    expect(projectProducerHistoryAt(s, baselineContract('std'), tomorrow.evidenceAsOf)).toMatchObject({ status: 'STALE', reason: expect.stringMatching(/reached/i) });
    expect(s.sqlite.transaction(() => refreshProducerHeadsInTransaction(s, baselineContract('std'), tomorrow)).immediate()).toEqual({ refreshed: false });
    expect(s.sqlite.serialize()).toEqual(before);
    expect(s.sqlite.prepare('SELECT total_changes() n').get()).toEqual(changes);
    expect(() => projectProducerHistoryAt(s, baselineContract('std'), 'not-an-instant')).toThrow(/canonical UTC instant/);
  });

  it('never relaxes for copied markers on generic SIMULATION or TRUSTED_IMPORT rows, and keeps truncated trusted history strict', () => {
    const s = world(), std = row(s, history(s, 'std').ref);
    const forged = { ...std, id: 'forged', supersedesId: std.id, sourceRef: `${IMPORT_BASELINE_MODEL}:{"forged":true}`, sourceDigest: createHash('sha256').update('x').digest('hex') };
    expect(parseProducerReceipt(forged)).toBeNull();
    expect(() => checkExtensionEvidenceIdentityAndCoverage(s, forged)).toThrow();
    const tampered = { ...std, id: 'tampered', supersedesId: std.id, payload: { ...(std.payload as any), originalTermSeasons: [2025, 2026] } };
    expect(() => checkExtensionEvidenceIdentityAndCoverage(s, tampered)).toThrow();
    const missingFinal = { ...std, payload: { ...(std.payload as any), termYears: [] } };
    expect(() => checkExtensionEvidenceIdentityAndCoverage(s, missingFinal)).toThrow();
    const SOURCE = 'SYNTHETIC trusted test source';
    const trusted = (payload: unknown, rowId: string) => importTrustedExtensionEvidence(s, { version: 1, source: { ref: 'fixture:trusted', content: SOURCE, digest: createHash('sha256').update(SOURCE).digest('hex') }, recordedAt: NOON, accolades: [],
      evidence: [{ id: rowId, kind: 'CONTRACT_HISTORY', subjectId: baselinePlayer('std'), contractId: baselineContract('std'), season: null, effectiveAt: NOON, supersedesId: std.id, status: 'KNOWN', payload, reason: null }] });
    expect(() => trusted(std.payload, 'copied-marker')).toThrow();
    const { provenance: _p, baseline: _b, ...plain } = std.payload as any;
    expect(() => trusted(plain, 'truncated-trusted')).toThrow(/Incomplete original\/latest-extended term years/);
    expect(s.db.select().from(cbaEvidence).where(eq(cbaEvidence.id, 'copied-marker')).get()).toBeUndefined();
  });

  it('lets later trusted evidence supersede the baseline and never seeds over an existing trusted root', () => {
    const s = world(), std = row(s, history(s, 'std').ref), { provenance: _p, baseline: _b, ...plain } = std.payload as any;
    const full = { ...plain, termYears: [2024, 2025, 2026].map(season => ({ ...plain.termYears[0], season })) };
    const SOURCE = 'SYNTHETIC complete trusted history';
    importTrustedExtensionEvidence(s, { version: 1, source: { ref: 'fixture:full', content: SOURCE, digest: createHash('sha256').update(SOURCE).digest('hex') }, recordedAt: NOON, accolades: [],
      evidence: [{ id: 'trusted-full', kind: 'CONTRACT_HISTORY', subjectId: baselinePlayer('std'), contractId: baselineContract('std'), season: null, effectiveAt: NOON, supersedesId: std.id, status: 'KNOWN', payload: full, reason: null }] } as any);
    expect(history(s, 'std').ref).toBe('trusted-full');
    const later = extensionClock('2026-11-05').evidenceAsOf;
    // A mixed trusted-history / producer-service pair never projects (fail closed) ...
    expect(projectProducerHistoryAt(s, baselineContract('std'), later)).toMatchObject({ status: 'STALE' });
    const service = row(s, id(s, 'std', 'SERVICE_HISTORY').ref!), { provenance: _sp, ...plainService } = service.payload as any;
    importTrustedExtensionEvidence(s, { version: 1, source: { ref: 'fixture:full', content: SOURCE, digest: createHash('sha256').update(SOURCE).digest('hex') }, recordedAt: NOON, accolades: [],
      evidence: [{ id: 'trusted-service', kind: 'SERVICE_HISTORY', subjectId: baselinePlayer('std'), contractId: baselineContract('std'), season: null, effectiveAt: NOON, supersedesId: service.id, status: 'KNOWN', payload: plainService, reason: null }] } as any);
    // ... and once both heads are trusted the baseline is never resurrected: ordinary trusted rules apply.
    expect(projectProducerHistoryAt(s, baselineContract('std'), later)).toMatchObject({ status: 'NOT_PRODUCER' });
    const pre = world(SEED, x => {
      const SRC = 'SYNTHETIC pre-existing trusted root';
      importTrustedExtensionEvidence(x, { version: 1, source: { ref: 'fixture:pre', content: SRC, digest: createHash('sha256').update(SRC).digest('hex') }, recordedAt: NOON, accolades: [],
        evidence: [{ id: 'trusted-root', kind: 'CONTRACT_HISTORY', subjectId: baselinePlayer('std'), contractId: baselineContract('std'), season: null, effectiveAt: NOON, supersedesId: null, status: 'UNKNOWN', payload: null, reason: 'operator: unknown' }] } as any);
    });
    expect(id(pre, 'std')).toMatchObject({ status: 'UNKNOWN', ref: 'trusted-root' });
    expect(pre.sqlite.prepare("SELECT count(*) n FROM cba_evidence WHERE contract_id=? AND source_kind='SIMULATION'").get(baselineContract('std'))).toEqual({ n: 0 });
  });

  it('materializes a noon refresh only for verified untracked producer heads, then registers continuity; INVALID checkpoints stay closed', () => {
    const s = world(), day = '2026-11-03', clock = extensionClock(day);
    s.db.update(saveMeta).set({ currentDate: day }).run();
    expect(() => refreshProducerHeadsInTransaction(s, baselineContract('std'), clock)).toThrow(/transaction/);
    const run = <T>(f: () => T) => s.sqlite.transaction(f).immediate();
    expect(() => run(() => registerExtensionBaselineInTransaction(s, baselineContract('std'), { teamId: 'BOS', clock }))).toThrow(/current noon/);
    expect(run(() => refreshProducerHeadsInTransaction(s, baselineContract('std'), clock))).toEqual({ refreshed: true });
    const head = history(s, 'std', clock.evidenceAsOf);
    expect(head.ref).toBe(`hist:v1:CONTRACT_HISTORY:${baselineContract('std')}:refresh:${clock.evidenceAsOf}`);
    expect(row(s, head.ref)).toMatchObject({ sourceKind: 'SIMULATION', effectiveAt: clock.evidenceAsOf, recordedAt: clock.evidenceAsOf, supersedesId: `hist:v1:CONTRACT_HISTORY:${baselineContract('std')}:import-baseline` });
    expect(parseProducerReceipt(row(s, head.ref))).toMatchObject({ event: 'CONTINUITY_REFRESH' });
    expect(run(() => refreshProducerHeadsInTransaction(s, baselineContract('std'), clock))).toEqual({ refreshed: false });
    expect(run(() => registerExtensionBaselineInTransaction(s, baselineContract('std'), { teamId: 'BOS', clock }))).toMatchObject({ historyHeadId: head.ref, writerPolicy: 'STANDARD_NO_OPTION_CONTINUITY_V1' });
    expect(checkExtensionContinuity(s, baselineContract('std'), clock.evidenceAsOf)).toMatchObject({ ok: true });
    run(() => refreshProducerHeadsInTransaction(s, baselineContract('vet'), clock));
    expect(run(() => registerExtensionBaselineInTransaction(s, baselineContract('vet'), { teamId: 'BOS', clock }))).toMatchObject({ contractId: baselineContract('vet') });
    run(() => refreshProducerHeadsInTransaction(s, baselineContract('r3'), clock));
    expect(run(() => registerExtensionBaselineInTransaction(s, baselineContract('r3'), { teamId: 'BOS', clock }))).toMatchObject({ writerPolicy: 'ROOKIE_EXERCISED_OPTION_CONTINUITY_V1' });
    run(() => invalidateExtensionContinuityInTransaction(s, baselineContract('std'), clock.evidenceAsOf, 'test invalidation'));
    const next = extensionClock('2026-11-04');
    s.db.update(saveMeta).set({ currentDate: '2026-11-04' }).run();
    const total = s.sqlite.prepare('SELECT count(*) n FROM cba_evidence').get();
    expect(run(() => refreshProducerHeadsInTransaction(s, baselineContract('std'), next))).toEqual({ refreshed: false });
    expect(s.sqlite.prepare('SELECT count(*) n FROM cba_evidence').get()).toEqual(total);
    expect(projectProducerHistoryAt(s, baselineContract('std'), next.evidenceAsOf).status).not.toBe('KNOWN');
  });
});
