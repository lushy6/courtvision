import { createHash } from 'node:crypto';
import { buildLeagueCalendar, type Trade } from '@nba/cba';
import {
  cbaEvidence, contract, contractExtension, contractTradeRestriction, contractYear, extensionDecision, extensionOffer,
  player, playerSeasonAdvanced, playerSeasonStats, saveMeta, type EvidenceContractYear, type SaveHandle,
} from '@nba/schema';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkExtensionContinuity, registerExtensionBaselineInTransaction } from '../contracts/extensionContinuity.js';
import { extensionClock } from '../contracts/extensionClock.js';
import { importTrustedExtensionEvidence } from '../contracts/extensionEvidence.js';
import { cleanup, financialsRowFor, track } from '../draft/testFixture.js';
import { readAcceptedCommitments } from '../save/extensionCommitments.js';
import { acceptanceFixture } from './acceptanceFixture.js';
import * as acceptance from './acceptance.js';
import { runCpuTradeDay } from './cpuTrades.js';
import { commitTrade, inspect, validateTradeProposal } from './tradeService.js';

afterEach(() => { vi.restoreAllMocks(); cleanup(); });
const year = (season: number, amount = 10_000_000): EvidenceContractYear => ({ season, baseSalary: amount, capHit: amount, taxHit: amount, guaranteeType: 'FULL', guaranteeAmount: amount, optionType: 'NONE', optionExercised: null, likelyBonus: 0, unlikelyBonus: 0 });
const extensionYears = () => [year(2027, 12_000_000), year(2028, 12_000_000)];
const proposal: Trade = { teams: ['A', 'B'], assets: [{ kind: 'PLAYER', playerId: 'c', from: 'A', to: 'B' }, { kind: 'PLAYER', playerId: 'b', from: 'B', to: 'A' }] };
const phase = 'REGULAR_SEASON_PRE_DEADLINE' as const;
function contents(s: SaveHandle) {
  const tables = s.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  return JSON.stringify(tables.map(t => [t.name, s.sqlite.prepare(`SELECT * FROM "${t.name}" ORDER BY rowid`).all()]));
}
/** Entirely fictional contracts and sourced history; no imported League player facts are reconstructed. */
function fixture() {
  const s = track(acceptanceFixture());
  s.sqlite.exec("UPDATE contract SET team_id='A' WHERE player_id='c'; UPDATE contract_year SET team_id='A' WHERE contract_id='c-c'; UPDATE roster_slot SET team_id='A' WHERE player_id='c'");
  for (const [id, teamId, bpm] of [['b', 'B', 0], ['c', 'A', 6]] as const) {
    s.db.insert(playerSeasonAdvanced).values({ playerId: id, teamId, season: 2026, seasonType: 'REGULAR_SEASON', dirty: false, computedAt: '2026-12-20', bpm }).run();
    s.db.insert(playerSeasonStats).values({ playerId: id, teamId, season: 2026, seasonType: 'REGULAR_SEASON', gp: 20, gs: 20, secondsDs: 600 * 600, pts: 100, fgm: 40, fga: 80, fg3m: 10, fg3a: 30, ftm: 10, fta: 12, orb: 5, drb: 20, ast: 30, stl: 5, blk: 2, tov: 10, pf: 20, plusMinus: 0 }).run();
  }
  s.db.update(contract).set({ signedDate: '2024-07-10', startSeason: 2024 }).where(eq(contract.id, 'c-c')).run();
  const at = extensionClock('2026-12-20').evidenceAsOf;
  const source = 'SYNTHETIC I1 TEST SOURCE: wholly fictional three-year original contract and complete history.';
  importTrustedExtensionEvidence(s, { version: 1, source: { ref: 'fixture:i1', content: source, digest: createHash('sha256').update(source).digest('hex') }, recordedAt: at, accolades: [], evidence: [{ id: 'history', kind: 'CONTRACT_HISTORY', subjectId: 'c', contractId: 'c-c', season: null, effectiveAt: at, supersedesId: null, status: 'KNOWN', reason: null, payload: { playerId: 'c', teamId: 'A', originalExecutedOn: '2024-07-10', originalTermSeasons: [2024, 2025, 2026], latestExtension: null, latestRenegotiation: null, etoExercised: false, optionResolution: { kind: 'NO_OPTION' }, firstContractTeamId: 'A', firstContractSeason: 2024, movements: [], completionBird: 'NOT_FULL_BIRD', isCurrentUnterminatedContract: true, priorSeasonOpeners: [], coverage: { firstSeason: 2024, through: at, originalTerm: true, latestExtendedTerm: true, movements: true, renegotiations: true, options: true }, termYears: [year(2024), year(2025), year(2026)] } }] });
  const originalTerm = { historyId: 'history', originalExecutedOn: '2024-07-10', originalTermSeasons: [2024, 2025, 2026], latestExtension: null, years: [year(2024), year(2025), year(2026)] };
  const agreement = { version: 1 as const, data: { kind: 'STANDARD_VETERAN_FIXED', playerId: 'c', contractId: 'c-c', negotiatingTeamId: 'A', firstSeason: 2027, execution: { at, onET: '2026-12-20', clockPolicy: 'EXTENSION_NOON_ET_V1' }, originalTerm, firstYearTerms: { kind: 'FIXED', amount: 12_000_000 }, agreedYears: extensionYears(), adjustmentPolicy: 'CBA_2023_FIXED_EXTENSION_START_RECONCILIATION_V1', evidenceIds: ['history'], validationInputHash: 'a'.repeat(64) } };
  const snapshot = { version: 1 as const, data: {} };
  s.db.insert(extensionOffer).values({ id: 'offer', teamId: 'A', playerId: 'c', contractId: 'c-c', kind: 'VETERAN', status: 'ACCEPTED', createdAt: at, respondOn: at, expiresAt: at, idempotencyKey: 'fixture', requestHash: 'a', stateVersion: 'a', proposal: agreement, evidenceIds: ['history'], inputHash: 'a', ruleVersion: 'fixture', modelVersion: 'fixture', originalTermSnapshot: snapshot }).run();
  s.db.insert(contractExtension).values({ id: 'extension', offerId: 'offer', contractId: 'c-c', kind: 'VETERAN', executedAt: at, executedOnET: '2026-12-20', firstSeason: 2027, agreedTerms: agreement, originalTermSnapshot: { version: 1, data: { playerId: 'c', contractId: 'c-c', originalTerm } }, validationSnapshot: snapshot, evidenceIds: ['history'], resolutionState: 'PENDING_START_YEAR' }).run();
  return s;
}
function trackOrdinaryCounterparty(s: SaveHandle) {
  const at = extensionClock('2026-12-20').evidenceAsOf;
  const source = 'SYNTHETIC I1 TEST SOURCE: complete ordinary counterparty history and service.';
  const original = s.db.select().from(cbaEvidence).where(eq(cbaEvidence.id, 'history')).get()!.payload as any;
  const history = { ...original, playerId: 'b', teamId: 'B', originalExecutedOn: '2025-07-10', originalTermSeasons: [2026], firstContractTeamId: 'B', firstContractSeason: 2026, coverage: { ...original.coverage, firstSeason: 2026 }, termYears: [year(2026)] };
  importTrustedExtensionEvidence(s, { version: 1, source: { ref: 'fixture:i1-counterparty', content: source, digest: createHash('sha256').update(source).digest('hex') }, recordedAt: at, accolades: [], evidence: [
    { id: 'b-history', kind: 'CONTRACT_HISTORY', subjectId: 'b', contractId: 'c-b', season: null, effectiveAt: at, supersedesId: null, status: 'KNOWN', reason: null, payload: history },
    { id: 'b-service', kind: 'SERVICE_HISTORY', subjectId: 'b', contractId: 'c-b', season: null, effectiveAt: at, supersedesId: null, status: 'KNOWN', reason: null, payload: { playerId: 'b', yosAtSigning: 4, yosAtExtensionStart: 4, completionBird: 'NOT_FULL_BIRD', firstSeason: 2026, through: at, creditPolicyRef: 'fixture:i1-counterparty' } },
  ] });
  s.sqlite.transaction(() => registerExtensionBaselineInTransaction(s, 'c-b', { teamId: 'B', clock: extensionClock('2026-12-20') })).immediate();
  expect(checkExtensionContinuity(s, 'c-b', at).ok).toBe(true);
}
function restrict(s: SaveHandle, eligibleOnET = '2027-01-05', effectiveAt = extensionClock('2026-12-20').evidenceAsOf) {
  s.db.insert(contractTradeRestriction).values({ id: 'lock', contractId: 'c-c', playerId: 'c', kind: 'EXTENSION_SIX_MONTHS', effectiveAt, eligibleOnET, sourceExtensionId: 'extension', evidenceIds: ['history'], ruleVersion: 'fixture' }).run();
}
function resolve(s: SaveHandle) {
  for (const y of extensionYears()) s.db.insert(contractYear).values({ id: `resolved-${y.season}`, contractId: 'c-c', teamId: 'A', ...y, isReimbursedMin: false }).run();
  s.db.update(contractExtension).set({ resolutionState: 'RESOLVED', resolvedSchedule: extensionYears(), financialAuthorityHash: 'b'.repeat(64), resolvedAt: extensionClock('2027-07-01').evidenceAsOf }).run();
}
const codes = (s: SaveHandle, date: string) => {
  const v = inspect(s, proposal, { clock: { date, dayIndex: 99, phase }, version: false }).preview;
  return [...v.blockers, ...v.validation.violations].map(b => b.code);
};

describe('trade accepted-extension authority', () => {
  it('overlays pending future pay once on the original identity in books, matching and real valuation, then transfers it', () => {
    const s = fixture(); restrict(s, '2026-12-20');
    const before = contents(s), i = inspect(s, proposal);
    expect(i.models.get('c-c')!.years.map(y => y.season)).toEqual([2026, 2027, 2028]);
    expect(i.ctx.teams.A!.books.contracts.filter(c => c.id === 'c-c')).toHaveLength(1);
    expect(i.ctx.players.c!.contract).toEqual(i.models.get('c-c'));
    expect(i.preview.validation.teams.A).toMatchObject({ incoming: 10_000_000, outgoing: 10_000_000 });
    expect(i.preview.acceptance!.components.find(c => c.id === 'c')!.years.map(y => y.salary)).toEqual([10_000_000, 12_000_000, 12_000_000]);
    expect(i.preview.committable).toBe(true); expect(contents(s)).toBe(before);
    const command = { proposal, expectedVersion: i.preview.version, idempotencyKey: 'move' };
    expect(commitTrade(s, command)).toEqual({ tradeId: 'trade-move', applied: true });
    expect(readAcceptedCommitments(s).commitments[0]).toMatchObject({ teamId: 'B', agreement: { data: { negotiatingTeamId: 'A' } } });
    expect(inspect(s, proposal).ctx.teams.B!.books.contracts.find(c => c.id === 'c-c')!.years).toHaveLength(3);
    expect(s.db.select().from(contractTradeRestriction).get()!.id).toBe('lock');
    s.db.update(contractExtension).set({ resolutionState: 'BLOCKED' }).run();
    const after = contents(s); expect(commitTrade(s, command).applied).toBe(false); expect(contents(s)).toBe(after);
  });
  it('never doubles resolved materialized seasons', () => {
    const s = fixture(); resolve(s);
    expect(inspect(s, proposal).models.get('c-c')!.years.map(y => y.season)).toEqual([2026, 2027, 2028]);
  });
  it.each(['PENDING_START_YEAR', 'BLOCKED'] as const)('refuses current %s even without a raw current year and honors the explicit trade clock', state => {
    const s = fixture(); s.db.update(contractExtension).set({ resolutionState: state }).run();
    s.db.update(saveMeta).set({ settings: { ...s.db.select().from(saveMeta).get()!.settings, offseason: { financials: { 2027: financialsRowFor(2027, []) } } } }).run();
    const before = contents(s);
    const i = inspect(s, proposal, { clock: { date: '2027-07-02', dayIndex: 300, phase: 'FREE_AGENCY_OPEN' }, version: false });
    expect(i.models.get('c-c')!.years.some(y => y.season === 2027)).toBe(true);
    expect(i.preview.blockers.map(b => b.code)).toContain('EXTENSION_ACTIVATION_UNRESOLVED');
    expect(i.preview.committable).toBe(false); expect(contents(s)).toBe(before);
  });
  it.each(['malformed', 'overlap', 'orphan'])('fails closed for %s accepted authority before writes', attack => {
    const s = fixture();
    if (attack === 'malformed') s.sqlite.prepare("UPDATE contract_extension SET agreed_terms='invalid'").run();
    if (attack === 'overlap') s.db.insert(contractYear).values({ id: 'premature', contractId: 'c-c', teamId: 'A', ...year(2027), isReimbursedMin: false }).run();
    if (attack === 'orphan') { s.sqlite.pragma('foreign_keys = OFF'); s.sqlite.prepare("UPDATE contract_extension SET contract_id='missing'").run(); }
    const before = contents(s), v = validateTradeProposal(s, proposal);
    expect(v.blockers.map(b => b.code)).toContain('EXTENSION_COMMITMENT_INVALID'); expect(v.committable).toBe(false);
    expect(() => commitTrade(s, { proposal, expectedVersion: v.version, idempotencyKey: 'invalid' })).toThrow(expect.objectContaining({ code: 'TRADE_REJECTED' }));
    expect(contents(s)).toBe(before);
  });
  it.each(['active', 'malformed'] as const)('scopes %s obligations to participant teams', state => {
    const s = fixture(); s.db.update(saveMeta).set({ settings: { ...s.db.select().from(saveMeta).get()!.settings, offseason: { financials: { 2027: financialsRowFor(2027, []) } } } }).run();
    if (state === 'malformed') s.sqlite.prepare("UPDATE contract_extension SET agreed_terms='invalid'").run();
    const i = inspect(s, { teams: ['B', 'C'], assets: [{ kind: 'CASH', amount: 1, from: 'B', to: 'C' }] }, { cpuProposerTeamId: 'B', clock: { date: '2027-07-02', dayIndex: 300, phase: 'FREE_AGENCY_OPEN' }, version: false });
    expect(i.preview.blockers.map(b => b.code).filter(code => code.startsWith('EXTENSION_'))).toEqual([]);
  });
  it.each([null, '2026-12-01'])('enforces a restriction-table-only lock with compatibility=%s and allows exact eligible ET day', compatibility => {
    const s = fixture(); restrict(s); s.db.update(player).set({ tradeEligibleDate: compatibility }).where(eq(player.personId, 'c')).run();
    expect(codes(s, '2027-01-04')).toContain('NEWLY_SIGNED_RESTRICTION');
    expect(codes(s, '2027-01-05')).not.toContain('NEWLY_SIGNED_RESTRICTION');
    s.db.update(player).set({ tradeEligibleDate: '2027-02-01' }).where(eq(player.personId, 'c')).run();
    expect(codes(s, '2027-01-05')).toContain('NEWLY_SIGNED_RESTRICTION');
  });
  it('honors effectiveAt equality and explicit reached-day clock during a multi-day advance', () => {
    const s = fixture(); restrict(s, '2027-01-05', extensionClock('2026-12-22').evidenceAsOf);
    expect(codes(s, '2026-12-21')).not.toContain('NEWLY_SIGNED_RESTRICTION');
    expect(codes(s, '2026-12-22')).toContain('NEWLY_SIGNED_RESTRICTION');
    expect(s.db.select().from(saveMeta).get()!.currentDate).toBe('2026-12-20');
  });
  it.each(['extension', 'restriction', 'evidence', 'offer', 'decision'])('invalidates a preview after an authoritative %s-only change', changed => {
    const s = fixture(), v = validateTradeProposal(s, proposal);
    if (changed === 'extension') s.db.update(contractExtension).set({ resolutionState: 'BLOCKED' }).run();
    if (changed === 'restriction') restrict(s);
    if (changed === 'evidence') s.db.insert(cbaEvidence).values({ id: 'new-evidence', kind: 'ESTIMATED_AVERAGE', subjectId: 'league', season: 2026, status: 'UNKNOWN', reason: 'Synthetic unavailable authority revision', sourceKind: 'TRUSTED_IMPORT', sourceRef: 'fixture', sourceDigest: 'a'.repeat(64), recordedAt: extensionClock('2026-12-20').evidenceAsOf, effectiveAt: extensionClock('2026-12-20').evidenceAsOf }).run();
    if (changed === 'offer') s.db.update(extensionOffer).set({ modelVersion: 'fixture-revision' }).run();
    if (changed === 'decision') s.db.insert(extensionDecision).values({ id: 'decision', playerId: 'c', teamId: 'A', contractId: 'c-c', decisionDate: '2026-12-20', modelVersion: 'fixture', seedKey: 'fixture', inputHash: 'fixture', willingnessInputs: { version: 1, data: {} }, draw: { version: 1, data: {} }, decision: 'ACCEPT', offerId: 'offer', responseReasons: [] }).run();
    const before = contents(s);
    expect(() => commitTrade(s, { proposal, expectedVersion: v.version, idempotencyKey: 'stale' })).toThrow(expect.objectContaining({ code: 'STALE_TRADE' }));
    expect(contents(s)).toBe(before);
  });
  it.each(['pending', 'resolved'])('rolls back %s authority, ownership, settings and all trade effects after movement failure', state => {
    const s = fixture(); if (state === 'resolved') resolve(s); trackOrdinaryCounterparty(s);
    const v = validateTradeProposal(s, proposal); expect(v.committable).toBe(true);
    s.sqlite.exec("CREATE TRIGGER fail_trade_after_movement BEFORE INSERT ON transaction_ledger BEGIN SELECT RAISE(ABORT,'I1 movement rollback'); END");
    const before = contents(s);
    expect(() => commitTrade(s, { proposal, expectedVersion: v.version, idempotencyKey: 'rollback' })).toThrow(/I1 movement rollback/);
    expect(contents(s)).toBe(before); expect(readAcceptedCommitments(s).blockers).toEqual([]);
    expect(checkExtensionContinuity(s, 'c-b', extensionClock('2026-12-20').evidenceAsOf).ok).toBe(true);
  });
  it('keeps real CPU valuation on the canonical forecast and version:false on the restriction gate', () => {
    const s = fixture(); const date = buildLeagueCalendar(2026).keyDates.tradeDeadline;
    s.db.update(saveMeta).set({ userTeamId: null }).run();
    const valued = vi.spyOn(acceptance, 'valuePlayer');
    s.sqlite.transaction(() => runCpuTradeDay(s, date, { dayIndex: 100, phase })).immediate();
    const values = valued.mock.results.filter(r => r.type === 'return').map(r => r.value).filter(v => v && !('reason' in v) && v.id === 'c');
    expect(values.length).toBeGreaterThan(0);
    const first = values[0]; expect(first && !('reason' in first) ? first.salaries : []).toEqual([10_000_000, 12_000_000, 12_000_000]);
    restrict(s, '2027-06-20');
    const i = inspect(s, proposal, { cpuProposerTeamId: 'A', clock: { date, dayIndex: 100, phase }, version: false });
    expect(i.preview.version).toBe(''); expect(i.preview.validation.violations.map(v => v.code)).toContain('NEWLY_SIGNED_RESTRICTION');
    expect(i.preview.committable).toBe(false);
  });
  it('reports malformed CPU books without aborting the daily loop or producing trades', () => {
    const s = fixture(); s.sqlite.prepare("UPDATE contract_extension SET agreed_terms='invalid'").run();
    const before = contents(s), date = buildLeagueCalendar(2026).keyDates.tradeDeadline;
    const valued = vi.spyOn(acceptance, 'valuePlayer');
    const r = s.sqlite.transaction(() => runCpuTradeDay(s, date, { dayIndex: 100, phase })).immediate();
    expect(r.rejectedCodes.EXTENSION_COMMITMENT_INVALID).toBeGreaterThan(0);
    expect(r.proposers).not.toContain('A'); expect(r.proposers).toContain('B');
    expect(valued.mock.calls.some(([, id]) => id === 'b')).toBe(true);
    expect(valued.mock.calls.some(([, id]) => id === 'c')).toBe(false);
    expect(r.committed).toEqual([]); expect(r.offers).toEqual([]); expect(contents(s)).toBe(before);
  });
});





