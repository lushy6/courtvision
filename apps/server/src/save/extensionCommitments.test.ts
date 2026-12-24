import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { capHold, freeAgent, offerSheet, contract, contractYear, contractExtension, extensionOffer, openSaveDb, type EvidenceContractYear, type SaveHandle } from '@nba/schema';
import { importTrustedExtensionEvidence } from '../contracts/extensionEvidence.js';
import { syntheticExtensionLeague } from '../contracts/syntheticExtensionLeague.fixture.js';
import { eq } from 'drizzle-orm';
import { createSaveFromLeague } from './newSave.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { cleanup, track } from '../draft/testFixture.js';
import { SaveReader } from './readModel.js';
import { teamSigningState } from '../offseason/freeAgency.js';
import { extensionClock } from '../contracts/extensionClock.js';
import { expiringContracts } from '../offseason/qualifyingOffers.js';
import { assertActivationResolved, hasAcceptedFutureSeason, overlayAcceptedExtensionYears, parseFixedExtensionAgreement, readAcceptedCommitments } from './extensionCommitments.js';

afterEach(cleanup);
// This world replaces contract terms and supplies its own trusted history. Keep it outside the
// automatic League import baseline, as the other synthetic extension consumer fixtures do.
const league = syntheticExtensionLeague(JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')));
const year = (season: number, amount = 10_000_000): EvidenceContractYear => ({ season, baseSalary: amount, capHit: amount, taxHit: amount, guaranteeType: 'FULL', guaranteeAmount: amount, optionType: 'NONE', optionExercised: null, likelyBonus: 0, unlikelyBonus: 0 });
const EXECUTED = extensionClock('2026-11-12').evidenceAsOf;
const SOURCE = 'SYNTHETIC TEST SOURCE: fixture contract history, not real League facts.';
/** Real trusted-importer write; the importer's own validator runs on every fixture source. */
function importHistory(save: SaveHandle, o: { id: string; playerId: string; contractId: string; teamId: string; effectiveAt?: string; through?: string; recordedAt?: string; supersedesId?: string | null; status?: 'KNOWN' | 'UNKNOWN'; kind?: 'CONTRACT_HISTORY' | 'SERVICE_HISTORY'; termYears?: EvidenceContractYear[]; movements?: unknown[] }) {
  const effectiveAt = o.effectiveAt ?? EXECUTED, through = o.through ?? effectiveAt;
  const history = { playerId: o.playerId, teamId: o.teamId, originalExecutedOn: '2024-07-01', originalTermSeasons: [2024, 2025, 2026], latestExtension: null, latestRenegotiation: null, etoExercised: false, optionResolution: { kind: 'NO_OPTION' }, firstContractTeamId: 'CHI', firstContractSeason: 2024, movements: o.movements ?? [], completionBird: 'FULL_BIRD', isCurrentUnterminatedContract: true, priorSeasonOpeners: [], coverage: { firstSeason: 2024, through, originalTerm: true, latestExtendedTerm: true, movements: true, renegotiations: true, options: true }, termYears: o.termYears ?? [year(2024), year(2025), year(2026)] };
  const service = { playerId: o.playerId, yosAtSigning: 2, yosAtExtensionStart: 5, completionBird: 'FULL_BIRD', firstSeason: 2024, through, creditPolicyRef: 'fixture:service' };
  const kind = o.kind ?? 'CONTRACT_HISTORY', unknown = o.status === 'UNKNOWN';
  importTrustedExtensionEvidence(save, { version: 1, source: { ref: 'fixture:synthetic', content: SOURCE, digest: createHash('sha256').update(SOURCE).digest('hex') }, recordedAt: o.recordedAt ?? through, accolades: [],
    evidence: [{ id: o.id, kind, subjectId: o.playerId, contractId: o.contractId, season: null, effectiveAt, supersedesId: o.supersedesId ?? null, status: unknown ? 'UNKNOWN' : 'KNOWN', payload: unknown ? null : kind === 'CONTRACT_HISTORY' ? history : service, reason: unknown ? 'Fixture explicitly unavailable' : null }] });
}
/** Point the accepted envelope, snapshot and evidence list at a different cited history revision. */
function retarget(save: SaveHandle, agreement: any, historyId: string) {
  agreement.data.originalTerm.historyId = historyId;
  agreement.data.evidenceIds = [historyId];
  save.db.update(contractExtension).set({ agreedTerms: agreement, originalTermSnapshot: { version: 1, data: { playerId: agreement.data.playerId, contractId: agreement.data.contractId, originalTerm: agreement.data.originalTerm } }, evidenceIds: [historyId] }).run();
}
function fixture(path = ':memory:', source: Partial<Parameters<typeof importHistory>[1]> | null = {}) {
  const save = track(createSaveFromLeague(path, league, { name: 'commitments', saveSeed: 41, userTeamId: 'CHI' }));
  const c = save.db.select().from(contract).where(eq(contract.teamId, 'CHI')).all().find(c => c.type === 'STANDARD')!;
  save.db.delete(contractYear).where(eq(contractYear.contractId, c.id)).run();
  save.db.insert(contractYear).values({ id: 'original', contractId: c.id, teamId: c.teamId, ...year(2026), isReimbursedMin: false }).run();
  if (source) importHistory(save, { id: 'fixture:history', playerId: c.playerId, contractId: c.id, teamId: c.teamId, ...source });
  const originalTerm = { historyId: 'fixture:history', originalExecutedOn: '2024-07-01', originalTermSeasons: [2024, 2025, 2026], latestExtension: null, years: [year(2024), year(2025), year(2026)] };
  const agreement = { version: 1 as const, data: { kind: 'STANDARD_VETERAN_FIXED' as const, playerId: c.playerId, contractId: c.id, negotiatingTeamId: c.teamId, firstSeason: 2027,
    execution: { at: extensionClock('2026-11-12').evidenceAsOf, onET: '2026-11-12', clockPolicy: 'EXTENSION_NOON_ET_V1' as const }, originalTerm,
    firstYearTerms: { kind: 'FIXED' as const, amount: 10_000_000 }, agreedYears: [year(2027), year(2028)], adjustmentPolicy: 'CBA_2023_FIXED_EXTENSION_START_RECONCILIATION_V1' as const, evidenceIds: ['fixture:history'], validationInputHash: 'a'.repeat(64) } };
  const snapshot = { version: 1 as const, data: {} };
  save.db.insert(extensionOffer).values({ id: 'offer', teamId: c.teamId, playerId: c.playerId, contractId: c.id, kind: 'VETERAN', status: 'ACCEPTED', createdAt: agreement.data.execution.at, respondOn: agreement.data.execution.at, expiresAt: agreement.data.execution.at, idempotencyKey: 'fixture', requestHash: 'a', stateVersion: 'a', proposal: agreement, evidenceIds: [], inputHash: 'a', ruleVersion: 'fixture', modelVersion: 'fixture', originalTermSnapshot: snapshot }).run();
  save.db.insert(contractExtension).values({ id: 'extension', offerId: 'offer', contractId: c.id, kind: 'VETERAN', executedAt: agreement.data.execution.at, executedOnET: agreement.data.execution.onET, firstSeason: 2027, agreedTerms: agreement, originalTermSnapshot: { version: 1, data: { playerId: c.playerId, contractId: c.id, originalTerm } }, validationSnapshot: snapshot, evidenceIds: ['fixture:history'], resolutionState: 'PENDING_START_YEAR' }).run();
  return { save, c, agreement };
}
describe('accepted fixed commitment books', () => {
  it.each(['2026-11-12', '2026-07-12'])('accepts the actual shared execution clock on %s and rejects civil noon before the policy instant', civilDate => {
    const { agreement } = fixture();
    const clock = extensionClock(civilDate);
    agreement.data.execution.at = clock.evidenceAsOf;
    agreement.data.execution.onET = clock.executedOnET;
    expect(() => parseFixedExtensionAgreement(agreement)).not.toThrow();
    agreement.data.execution.at = clock.evidenceAsOf.replace(':01:00.', ':00:00.');
    expect(() => parseFixedExtensionAgreement(agreement)).toThrow(/clock policy/i);
  });
  it('overlays one existing identity in reader and signing books, preserving original current salary and expiration', () => {
    const { save, c } = fixture();
    const reader = new SaveReader(save);
    const model = reader.teamContracts('CHI').filter(k => k.id === c.id);
    expect(model).toHaveLength(1);
    expect(model[0]!.years.map(y => [y.season, y.baseSalary])).toEqual([[2026, 10_000_000], [2027, 10_000_000], [2028, 10_000_000]]);
    expect(teamSigningState(save, 'CHI', 2026).books.contracts.find(k => k.id === c.id)).toEqual(model[0]);
    expect(expiringContracts(save, 2026).some(e => e.c.id === c.id)).toBe(false);
    expect(reader.extensionCommitmentStatus('CHI').pending).toHaveLength(1);
    expect(reader.capSheet('CHI')!.extensionCommitments.pending[0]).toMatchObject({ contractId: c.id, provisional: true });
    expect(() => assertActivationResolved(save, 2027)).toThrow(/activation/i);
  });
  it('does not count a resolved persisted schedule twice and rejects conflicting materialization', () => {
    const { save, c } = fixture();
    for (const y of [year(2027), year(2028)]) save.db.insert(contractYear).values({ id: `resolved-${y.season}`, contractId: c.id, teamId: c.teamId, ...y, isReimbursedMin: false }).run();
    save.db.update(contractExtension).set({ resolutionState: 'RESOLVED', resolvedSchedule: [year(2027), year(2028)], financialAuthorityHash: 'b'.repeat(64), resolvedAt: '2027-07-01T17:00:00.000Z' }).run();
    expect(new SaveReader(save).teamContracts('CHI').find(k => k.id === c.id)!.years).toHaveLength(3);
    expect(() => assertActivationResolved(save, 2027)).not.toThrow();
    save.db.update(contractYear).set({ capHit: 1 }).where(eq(contractYear.id, 'resolved-2028')).run();
    expect(readAcceptedCommitments(save).blockers.length).toBeGreaterThan(0);
    expect(() => new SaveReader(save).teamContracts('CHI')).toThrow(/schedule|materializ/i);
  });
  it.each(['fraction', 'duplicate', 'identity', 'missing-original', 'pending-materialization', 'malformed-json', 'varying-pending'])('fails closed for %s', attack => {
    const { save, c, agreement } = fixture();
    if (attack === 'fraction') agreement.data.agreedYears[0]!.baseSalary = 1.5;
    if (attack === 'duplicate') agreement.data.agreedYears[1]!.season = 2027;
    if (attack === 'identity') agreement.data.playerId = 'foreign';
    if (attack === 'varying-pending') agreement.data.agreedYears[1] = year(2028, 11_000_000);
    save.db.update(contractExtension).set({ agreedTerms: agreement }).run();
    if (attack === 'missing-original') save.db.delete(contractYear).where(eq(contractYear.contractId, c.id)).run();
    if (attack === 'pending-materialization') save.db.insert(contractYear).values({ id: 'premature', contractId: c.id, teamId: c.teamId, ...year(2027), isReimbursedMin: false }).run();
    if (attack === 'malformed-json') save.sqlite.prepare("UPDATE contract_extension SET agreed_terms='invalid'").run();
    expect(readAcceptedCommitments(save).blockers.length).toBeGreaterThan(0);
    expect(() => new SaveReader(save).teamContracts('CHI')).toThrow();
  });
  it('rejects absent base models, duplicate extension identities, and overlapping accepted books', () => {
    const { save, c } = fixture();
    expect(overlayAcceptedExtensionYears(save, [], { mode: 'FORECAST' }).blockers.length).toBeGreaterThan(0);
    const original = save.db.select().from(contractExtension).get()!;
    const offer = save.db.select().from(extensionOffer).get()!;
    save.db.insert(extensionOffer).values({ ...offer, id: 'offer2', idempotencyKey: 'fixture2' }).run();
    save.db.insert(contractExtension).values({ ...original, id: 'extension2', offerId: 'offer2' }).run();
    expect(readAcceptedCommitments(save, { contractId: c.id }).blockers.length).toBeGreaterThan(0);
  });
  it('moves obligation with current owner and never resurrects a terminated contract', () => {
    const { save, c } = fixture();
    save.db.update(contract).set({ teamId: 'ATL' }).where(eq(contract.id, c.id)).run();
    save.db.update(contractYear).set({ teamId: 'ATL' }).where(eq(contractYear.contractId, c.id)).run();
    expect(new SaveReader(save).teamContracts('CHI').some(k => k.id === c.id)).toBe(false);
    expect(new SaveReader(save).teamContracts('ATL').find(k => k.id === c.id)!.years).toHaveLength(3);
    expect(readAcceptedCommitments(save).commitments[0]).toMatchObject({ teamId: 'ATL', agreement: { data: { negotiatingTeamId: 'CHI' } } });
    save.db.update(contract).set({ terminatedDate: '2026-11-12' }).where(eq(contract.id, c.id)).run();
    expect(overlayAcceptedExtensionYears(save, [], { mode: 'FORECAST' }).contracts).toEqual([]);
    expect(overlayAcceptedExtensionYears(save, [], { mode: 'FORECAST' }).blockers.some(b => b.code === 'EXTENSION_TERMINATED_OBLIGATION')).toBe(true);
  });
  it('rejects a second contract booking the same player in an accepted future season', () => {
    const { save, c } = fixture();
    save.db.insert(contract).values({ ...c, id: 'duplicate-book' }).run();
    save.db.insert(contractYear).values({ id: 'duplicate-year', contractId: 'duplicate-book', teamId: c.teamId, ...year(2027), isReimbursedMin: false }).run();
    expect(readAcceptedCommitments(save).blockers.some(b => /overlap|another contract/i.test(b.detail))).toBe(true);
  });
  it('uses the latest complete extended term without appending original seasons twice', () => {
    const { agreement } = fixture();
    const amended: any = structuredClone(agreement);
    amended.data.originalTerm.originalTermSeasons = [2024, 2025];
    amended.data.originalTerm.latestExtension = { executedOn: '2025-07-01', termSeasons: [2024, 2025, 2026] };
    expect(parseFixedExtensionAgreement(amended).data.originalTerm.years).toHaveLength(3);
    amended.data.originalTerm.latestExtension.termSeasons = [2024, 2025, 2025];
    expect(() => parseFixedExtensionAgreement(amended)).toThrow(/overlap|gap|identity/i);
  });
  it('replaces only the committed player future FA hold while preserving draft and offer sheet holds', () => {
    const { save, c } = fixture();
    save.db.insert(capHold).values({ id: 'old-fa', teamId: 'CHI', playerId: c.playerId, season: 2027, kind: 'FULL_BIRD', amount: 25_000_000, renounced: false }).run();
    save.db.insert(freeAgent).values({ id: 'old-fa-player', playerId: c.playerId, season: 2027, type: 'UFA', priorTeamId: 'CHI', birdLevel: 'FULL_BIRD', capHoldId: 'old-fa' }).run();
    save.db.insert(capHold).values({ id: 'draft-keep', teamId: 'CHI', playerId: c.playerId, season: 2027, kind: 'FIRST_ROUND_PICK', amount: 123, renounced: false }).run();
    save.db.insert(offerSheet).values({ id: 'reserved-keep', playerId: c.playerId, offeringTeamId: 'CHI', priorTeamId: 'ATL', terms: { type: 'STANDARD', mechanism: 'CAP_ROOM', years: [{ season: 2027, baseSalary: 456, guaranteeAmount: 456, optionType: 'NONE' }] }, signedDate: '2027-07-07', matchDeadline: '2027-07-08', arenasProvision: false, status: 'PENDING' }).run();
    const books = teamSigningState(save, 'CHI', 2026).books;
    expect(books.capHolds).not.toContainEqual(expect.objectContaining({ amount: 25_000_000 }));
    expect(books.capHolds).toContainEqual(expect.objectContaining({ amount: 123 }));
    expect(books.capHolds).toContainEqual(expect.objectContaining({ playerId: 'offer-sheet:reserved-keep', amount: 456 }));
    expect(books.contracts.filter(k => k.id === c.id)).toHaveLength(1);
  });
  it('reports an orphaned accepted contract instead of dropping it from team filters', () => {
    const { save, c } = fixture();
    save.sqlite.exec('PRAGMA foreign_keys=OFF');
    save.db.delete(contract).where(eq(contract.id, c.id)).run();
    expect(readAcceptedCommitments(save, { teamId: 'CHI' }).blockers).toHaveLength(1);
  });
  it('validates current denormalized ownership without rejecting historical ownership', () => {
    const { save, c } = fixture();
    save.db.insert(contractYear).values({ id: 'history-owner', contractId: c.id, teamId: 'ATL', ...year(2025), isReimbursedMin: false }).run();
    expect(readAcceptedCommitments(save).blockers).toHaveLength(0);
    save.db.update(contractYear).set({ teamId: 'ATL' }).where(eq(contractYear.id, 'original')).run();
    expect(readAcceptedCommitments(save).blockers.some(b => /ownership/i.test(b.detail))).toBe(true);
  });
  it('is read-only across disk reopen and rolled-back ownership transfer', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'extension-books-')), 'save.sqlite');
    const { save, c } = fixture(path);
    const before = JSON.stringify(save.sqlite.prepare('SELECT * FROM contract_extension').all());
    expect(() => save.sqlite.transaction(() => {
      save.db.update(contract).set({ teamId: 'ATL' }).where(eq(contract.id, c.id)).run();
      save.db.update(contractYear).set({ teamId: 'ATL' }).where(eq(contractYear.contractId, c.id)).run();
      expect(new SaveReader(save).teamContracts('ATL').find(k => k.id === c.id)!.years).toHaveLength(3);
      throw new Error('rollback ownership');
    })()).toThrow('rollback ownership');
    expect(new SaveReader(save).teamContracts('CHI').find(k => k.id === c.id)!.years).toHaveLength(3);
    const reopened = track(openSaveDb(path));
    expect(new SaveReader(reopened).teamContracts('CHI').find(k => k.id === c.id)!.years).toHaveLength(3);
    expect(JSON.stringify(reopened.sqlite.prepare('SELECT * FROM contract_extension').all())).toBe(before);
    const base = new SaveReader(reopened).teamContracts('CHI');
    const active = overlayAcceptedExtensionYears(reopened, base, { mode: 'ACTIVE', season: 2027, teamId: 'CHI' });
    expect(active.blockers.some(b => b.code === 'EXTENSION_ACTIVATION_UNRESOLVED')).toBe(true);
    expect(active.contracts.find(k => k.id === c.id)!.years.some(y => y.season === 2027 && y.baseSalary > 0)).toBe(true);
  });
});

describe('accepted commitment original-term source integrity', () => {
  const later = extensionClock('2026-11-13').evidenceAsOf;
  const setups: Record<string, () => ReturnType<typeof fixture>> = {
    missing: () => { const f = fixture(); retarget(f.save, f.agreement, 'absent'); return f; },
    'foreign-player-contract': () => {
      const f = fixture();
      const other = f.save.db.select().from(contract).where(eq(contract.teamId, 'CHI')).all().find(k => k.type === 'STANDARD' && k.id !== f.c.id && k.playerId !== f.c.playerId)!;
      f.save.db.delete(contractYear).where(eq(contractYear.contractId, other.id)).run();
      f.save.db.insert(contractYear).values({ id: 'other-original', contractId: other.id, teamId: other.teamId, ...year(2026), isReimbursedMin: false }).run();
      importHistory(f.save, { id: 'foreign', playerId: other.playerId, contractId: other.id, teamId: other.teamId });
      retarget(f.save, f.agreement, 'foreign'); return f;
    },
    unknown: () => { const f = fixture(); importHistory(f.save, { id: 'unknown', playerId: f.c.playerId, contractId: f.c.id, teamId: f.c.teamId, status: 'UNKNOWN', supersedesId: 'fixture:history' }); retarget(f.save, f.agreement, 'unknown'); return f; },
    'wrong-kind': () => { const f = fixture(); importHistory(f.save, { id: 'service', playerId: f.c.playerId, contractId: f.c.id, teamId: f.c.teamId, kind: 'SERVICE_HISTORY' }); retarget(f.save, f.agreement, 'service'); return f; },
    'insufficient-coverage': () => fixture(':memory:', { effectiveAt: extensionClock('2026-10-01').evidenceAsOf }),
    'recorded-after-execution': () => fixture(':memory:', { recordedAt: later }),
    'contradictory-original-term': () => fixture(':memory:', { termYears: [year(2024, 9_000_000), year(2025), year(2026)] }),
    'original-execution-mismatch': () => { const f = fixture(); f.agreement.data.originalTerm.originalExecutedOn = '2024-07-02'; retarget(f.save, f.agreement, 'fixture:history'); return f; },
    'latest-extension-mismatch': () => { const f = fixture(); (f.agreement.data.originalTerm as any).originalTermSeasons = [2024, 2025]; (f.agreement.data.originalTerm as any).latestExtension = { executedOn: '2025-07-01', termSeasons: [2024, 2025, 2026] }; retarget(f.save, f.agreement, 'fixture:history'); return f; },
    'missing-secondary-evidence': () => { const f = fixture(); retarget(f.save, f.agreement, 'fixture:history'); f.agreement.data.evidenceIds = ['fixture:history', 'absent-service']; f.save.db.update(contractExtension).set({ agreedTerms: f.agreement, evidenceIds: f.agreement.data.evidenceIds }).run(); return f; },
  };
  const expected: Record<string, RegExp> = {
    missing: /^Referenced source evidence does not exist: absent$/,
    'foreign-player-contract': /^Original-term source belongs to a different player\/contract identity$/,
    unknown: /^Original-term source is not KNOWN authority$/,
    'wrong-kind': /^Original-term source must be a version 1 CONTRACT_HISTORY revision$/,
    'insufficient-coverage': /^Original-term source coverage does not extend through execution$/,
    'recorded-after-execution': /^Original-term source was not effective and recorded before execution$/,
    'contradictory-original-term': /^Original-term snapshot contradicts its cited source revision$/,
    'original-execution-mismatch': /^Original-term snapshot contradicts its cited source revision$/,
    'latest-extension-mismatch': /^Original-term snapshot contradicts its cited source revision$/,
    'missing-secondary-evidence': /^Referenced source evidence does not exist: absent-service$/,
  };
  it.each(Object.keys(setups))('blocks numeric books but exposes status for a %s source', name => {
    const { save, c } = setups[name]!();
    const read = readAcceptedCommitments(save);
    expect(read.commitments).toHaveLength(0);
    expect(read.blockers).toEqual([expect.objectContaining({ code: 'EXTENSION_COMMITMENT_INVALID', contractId: c.id, detail: expect.stringMatching(expected[name]!) })]);
    expect(() => new SaveReader(save).teamContracts('CHI')).toThrow(/source/i);
    expect(() => hasAcceptedFutureSeason(save, c.id, 2027)).toThrow(/source/i);
    expect(new SaveReader(save).extensionCommitmentStatus('CHI').blockers).toEqual(read.blockers);
    // The persisted obligation is preserved, never deleted, while blocked.
    expect(save.sqlite.prepare('SELECT count(*) n FROM contract_extension').get()).toEqual({ n: 1 });
  });
  it('keeps a legitimate historical source after a newer immutable revision and current-owner trade', () => {
    const { save, c } = fixture();
    save.db.update(contract).set({ teamId: 'ATL' }).where(eq(contract.id, c.id)).run();
    save.db.update(contractYear).set({ teamId: 'ATL' }).where(eq(contractYear.contractId, c.id)).run();
    importHistory(save, { id: 'fixture:history:traded', playerId: c.playerId, contractId: c.id, teamId: 'ATL', supersedesId: 'fixture:history', effectiveAt: later,
      movements: [{ at: later, season: 2026, fromTeamId: 'CHI', toTeamId: 'ATL', kind: 'TRADE' }] });
    expect(save.sqlite.prepare("SELECT count(*) n FROM cba_evidence WHERE kind='CONTRACT_HISTORY' AND contract_id=?").get(c.id)).toEqual({ n: 2 });
    const read = readAcceptedCommitments(save);
    expect(read.blockers).toEqual([]);
    expect(read.commitments[0]).toMatchObject({ teamId: 'ATL', agreement: { data: { negotiatingTeamId: 'CHI', originalTerm: { historyId: 'fixture:history' } } } });
    expect(new SaveReader(save).teamContracts('ATL').find(k => k.id === c.id)!.years.map(y => y.season)).toEqual([2026, 2027, 2028]);
  });
});
