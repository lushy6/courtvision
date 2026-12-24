import { buildLeagueCalendar, type Trade } from '@nba/cba';
import {
  contract, contractYear, draftPick, leagueFinancials, lotteryResult, openSaveDb, person, pickProtection, player,
  playerSeasonAdvanced, playerSeasonStats, playoffSeries, rosterSlot, saveMeta, season, team, trade, tradeAsset, tradeOffer, transactionLedger, type SaveHandle,
} from '@nba/schema';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, financialsRowFor, insertFinancials, tempPath, testRookieScale, track } from '../draft/testFixture.js';
import { ensureDraftClass } from '../draft/service.js';
import { draftOrder } from '../draft/order.js';
import { draftRoomView } from '../draft/room.js';
import { selectProspect, simulateDraft } from '../draft/select.js';
import { pickToRows } from '../save/picks.js';
import { resolveFirstRoundRights, savedPickRights } from '../season/pickRights.js';
import { commitTrade, executeTrade, inspect, TradeError, validateTradeProposal } from './tradeService.js';
import { cpuOfferLegality, cpuPickInventory, cpuPickLeg, listCpuOffers, respondToCpuOffer, type StoredCpuOffer } from './cpuTrades.js';

/**
 * Task 2E: transfer one existing, evidenced, single-year TOP_N + explicit EXTINGUISH first-round
 * entitlement through the real inspection -> commit -> receipt -> rights -> draft-selection path.
 * Every source record here is labelled synthetic test evidence; none claims a real League transaction.
 * Acceptance is the real production evaluator (no mock); fixtures are funded, legal rosters.
 */
const SYNTHETIC = 'Synthetic test evidence (fictional fixture, not a real League transaction)';
const T = (i: number) => `T${String(i).padStart(2, '0')}`;
const TEAMS = Array.from({ length: 30 }, (_, i) => T(i));
type SourceRecord = { id: string; draftYear: number; round: 1 | 2; originalOwnerId: string; currentOwnerId: string;
  protection?: { kind: 'TOP_N'; n: number }; ifProtected?: { kind: 'EXTINGUISH' } | { kind: 'ROLLOVER'; protection?: { kind: 'TOP_N'; n: number } } | undefined;
  conditionText: string; source: string };
const claim = (year: number, debtor: string, creditor: string, n: number, over: Partial<SourceRecord> = {}): SourceRecord => ({
  id: `${year}-R1-${debtor}`, draftYear: year, round: 1, originalOwnerId: debtor, currentOwnerId: creditor,
  protection: { kind: 'TOP_N', n }, ifProtected: { kind: 'EXTINGUISH' },
  conditionText: `${debtor} ${year} first owed to ${creditor}, top-${n} protected; if protected the obligation is extinguished.`, source: SYNTHETIC, ...over });
const owed = (year: number, debtor: string, creditor: string): SourceRecord => ({ id: `${year}-R1-${debtor}`, draftYear: year, round: 1,
  originalOwnerId: debtor, currentOwnerId: creditor, conditionText: `${debtor} ${year} first owed unprotected to ${creditor}.`, source: SYNTHETIC });
const pickSource = (records: SourceRecord[], conditions: unknown[] = []) => ({ version: 1, season: 2026, asOf: '2026-10-01', records, conditions });

function addPlayer(s: SaveHandle, id: string, teamId: string, salary: number) {
  s.db.insert(person).values({ id, firstName: id, lastName: 'Player', nationality: ['USA'], kind: 'PLAYER' }).run();
  s.db.insert(player).values({ personId: id, positions: ['PG'], yos: 4, noTradeClause: false, injuryStatus: 'HEALTHY',
    birdClock: { teamId, seasons: 4, level: 'FULL_BIRD' } }).run();
  s.db.insert(contract).values({ id: `c-${id}`, playerId: id, teamId, type: 'STANDARD', mechanism: 'CAP_ROOM',
    signedDate: '2025-07-10', startSeason: 2025, tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false,
    poisonPillActive: false, over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false }).run();
  for (const year of [2025, 2026, 2027]) s.db.insert(contractYear).values({ id: `y-${id}-${year}`, contractId: `c-${id}`, teamId,
    season: year, baseSalary: salary, capHit: salary, taxHit: salary, guaranteeType: 'FULL', guaranteeAmount: salary,
    optionType: 'NONE', likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false }).run();
  s.db.insert(rosterSlot).values({ id: `slot-${id}`, playerId: id, teamId, slotType: 'STANDARD', since: '2025-07-10', twoWayActiveGames: 0, isInactive: false }).run();
}

/** 30 teams, a complete 2027-2033 inventory, the saved source and its relational rows kept in agreement. */
function fixture(records: SourceRecord[], opts: { path?: string; user?: string; conditions?: unknown[] } = {}) {
  const s = track(openSaveDb(opts.path ?? ':memory:'));
  TEAMS.forEach((id, i) => s.db.insert(team).values({ id, abbrev: id, city: `City ${i}`, name: `Team ${i}`,
    conference: i < 15 ? 'EAST' : 'WEST', division: 'ATLANTIC', baeUsedSeasons: [], designatedPlayerSlotsUsed: 0 }).run());
  s.db.insert(saveMeta).values({ id: 'save', name: 'Claim assignment', saveSeed: 41, engineVersion: 'test', schemaVersion: 1,
    currentDate: '2026-12-20', dayIndex: 80, userTeamId: opts.user ?? 'T01', createdAt: '2026-10-01',
    settings: { pickSource: pickSource(records, opts.conditions) } }).run();
  s.db.insert(season).values({ season: 2026, phase: 'REGULAR_SEASON_PRE_DEADLINE' }).run();
  s.db.insert(leagueFinancials).values(financialsRowFor(2026, [])).run();
  const byId = new Map(records.map(r => [r.id, r]));
  for (let y = 2027; y <= 2033; y++) for (const round of [1, 2] as const) for (const t of TEAMS) {
    const id = `${y}-R${round}-${t}`;
    const rows = pickToRows((byId.get(id) ?? { id, draftYear: y, round, originalOwnerId: t, currentOwnerId: t }) as Parameters<typeof pickToRows>[0]);
    s.db.insert(draftPick).values(rows.pick).run();
    for (const p of rows.protections) s.db.insert(pickProtection).values(p).run();
  }
  for (const t of ['T00', 'T01', 'T02', 'T03', 'T04']) { addPlayer(s, `${t}-a`, t, 12e6); addPlayer(s, `${t}-b`, t, 9e6); }
  return s;
}
const ASSIGN = 'CONDITIONAL_CLAIM' as const;
const assign = (pickId: string, from: string, to: string) => ({ kind: 'PICK' as const, pickId, from, to, assignment: ASSIGN });
const plain = (pickId: string, from: string, to: string) => ({ kind: 'PICK' as const, pickId, from, to });
const changes = (s: SaveHandle) => (s.sqlite.prepare('SELECT total_changes() n').get() as { n: number }).n;
function contents(s: SaveHandle) {
  const tables = s.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  return JSON.stringify(tables.map(t => [t.name, s.sqlite.prepare(`SELECT * FROM "${t.name}"`).all().map(r => JSON.stringify(r)).sort()]));
}
const pick = (s: SaveHandle, id: string) => s.db.select().from(draftPick).where(eq(draftPick.id, id)).get()!;
const protectionRows = (s: SaveHandle, id: string) => s.db.select().from(pickProtection).where(eq(pickProtection.pickId, id)).all();
function tradeError(fn: () => unknown): TradeError {
  try { fn(); } catch (error) { expect(error).toBeInstanceOf(TradeError); return error as TradeError; }
  throw new Error('expected a TradeError');
}
const codes = (preview: { blockers: { code: string }[] }) => preview.blockers.map(b => b.code);
const BASE = () => [claim(2028, 'T00', 'T01', 4)];
/** User T01 sends the claim; the CPU counterparty T02 sends its own 2028 second. */
const sale = (): Trade => ({ teams: ['T01', 'T02'], assets: [assign('2028-R1-T00', 'T01', 'T02'), plain('2028-R2-T02', 'T02', 'T01')] });

describe('Task 2E own-team inspection of a conditional claim assignment', () => {
  it('previews exact conditional outcomes without writes while plain PICK stays refused', () => {
    const s = fixture(BASE());
    const before = contents(s), n = changes(s);
    const outright = validateTradeProposal(s, { teams: ['T01', 'T02'], assets: [plain('2028-R1-T00', 'T01', 'T02'), plain('2028-R2-T02', 'T02', 'T01')] });
    expect(codes(outright)).toContain('CONDITIONAL_PICK_UNSUPPORTED');
    const preview = validateTradeProposal(s, sale());
    expect(preview.blockers).toEqual([]);
    expect(preview).toMatchObject({ committable: true, validation: { legal: true }, acceptance: { accepted: true } });
    expect(preview.pickAssignments).toEqual([expect.objectContaining({
      pickId: '2028-R1-T00', from: 'T01', to: 'T02', debtorTeamId: 'T00', draftYear: 2028, round: 1, mode: ASSIGN,
      condition: { kind: 'TOP_N', n: 4 }, fallback: 'EXTINGUISH', sourceRecordId: '2028-R1-T00', sequence: 0,
      outcomes: { protectedSlots: [1, 4], retainedBy: 'T00', ifProtected: 'EXTINGUISH', conveysSlots: [5, 30], conveysTo: 'T02' },
      sourceDigest: expect.stringMatching(/^[a-f0-9]{64}$/), termsDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    })]);
    expect(contents(s)).toBe(before);
    expect(changes(s)).toBe(n);
  });

  it.each([
    ['unknown mode', { ...plain('2028-R1-T00', 'T01', 'T02'), assignment: 'CONDITIONAL' }],
    ['null mode', { ...plain('2028-R1-T00', 'T01', 'T02'), assignment: null }],
    ['mode on a player leg', { kind: 'PLAYER', playerId: 'T01-a', from: 'T01', to: 'T02', assignment: ASSIGN }],
    ['mode on a cash leg', { kind: 'CASH', amount: 1000, from: 'T01', to: 'T02', assignment: ASSIGN }],
    ['client-supplied protection terms', { ...assign('2028-R1-T00', 'T01', 'T02'), protection: { kind: 'TOP_N', n: 1 } }],
    ['client-supplied fallback', { ...assign('2028-R1-T00', 'T01', 'T02'), ifProtected: { kind: 'ROLLOVER' } }],
  ])('rejects a malformed or forged request (%s) before inspection, without writes', (_label, leg) => {
    const s = fixture(BASE()); const n = changes(s);
    expect(tradeError(() => validateTradeProposal(s, { teams: ['T01', 'T02'], assets: [leg, plain('2028-R2-T02', 'T02', 'T01')] })))
      .toMatchObject({ statusCode: 400, code: 'INVALID_PROPOSAL' });
    expect(changes(s)).toBe(n);
  });

  it('refuses the same pick in both outright and claim modes as one duplicated asset', () => {
    const s = fixture(BASE());
    expect(tradeError(() => validateTradeProposal(s, { teams: ['T01', 'T02'], assets: [assign('2028-R1-T00', 'T01', 'T02'), plain('2028-R1-T00', 'T01', 'T02')] })))
      .toMatchObject({ statusCode: 400, code: 'DUPLICATE_ASSET' });
  });

  it('refuses foreign, missing, debtor-recipient and non-claim requests with actionable reasons and no writes', () => {
    const s = fixture(BASE()); const before = contents(s);
    const foreign = validateTradeProposal(s, { teams: ['T01', 'T02'], assets: [assign('2028-R1-T00', 'T02', 'T01'), plain('2028-R2-T01', 'T01', 'T02')] });
    expect(foreign.committable).toBe(false);
    expect(foreign.validation.violations).toContainEqual(expect.objectContaining({ code: 'NOT_OWNER', assetId: '2028-R1-T00' }));
    expect(codes(foreign)).toContain('CONDITIONAL_ASSIGNMENT_AUTHORITY');
    const missing = validateTradeProposal(s, { teams: ['T01', 'T02'], assets: [assign('2028-R1-NOPE', 'T01', 'T02'), plain('2028-R2-T02', 'T02', 'T01')] });
    expect(missing.committable).toBe(false);
    expect(missing.validation.violations).toContainEqual(expect.objectContaining({ code: 'UNKNOWN_ASSET' }));
    const debtor = validateTradeProposal(s, { teams: ['T01', 'T00'], assets: [assign('2028-R1-T00', 'T01', 'T00'), plain('2028-R2-T00', 'T00', 'T01')] });
    expect(debtor.committable).toBe(false);
    expect(debtor.blockers).toContainEqual(expect.objectContaining({ code: 'CONDITIONAL_ASSIGNMENT_TO_DEBTOR', assetId: '2028-R1-T00', detail: expect.stringMatching(/debtor/i) }));
    const own = validateTradeProposal(s, { teams: ['T01', 'T02'], assets: [assign('2029-R1-T01', 'T01', 'T02'), plain('2028-R2-T02', 'T02', 'T01')] });
    expect(own.blockers).toContainEqual(expect.objectContaining({ code: 'CONDITIONAL_ASSIGNMENT_UNSUPPORTED', assetId: '2029-R1-T01' }));
    const consent = validateTradeProposal(s, { ...sale(), consents: ['T01-a'] });
    expect(codes(consent)).toContain('CONSENT_AUTHORITY_UNAVAILABLE');
    expect(contents(s)).toBe(before);
  });

  it('keeps the real counterparty policy: an over-ask for two firsts is rejected', () => {
    const s = fixture(BASE());
    const preview = validateTradeProposal(s, { teams: ['T01', 'T02'], assets: [assign('2028-R1-T00', 'T01', 'T02'),
      plain('2027-R1-T02', 'T02', 'T01'), plain('2029-R1-T02', 'T02', 'T01')] });
    expect(preview.validation.legal).toBe(true);
    expect(preview.committable).toBe(false);
    expect(codes(preview)).toContain('COUNTERPARTY_REJECTED');
  });
});

describe('Task 2E atomic commit, immutable receipt and receipt chain', () => {
  it('changes only the creditor, writes one immutable receipt and replays across reopen', () => {
    const path = tempPath();
    let s = fixture(BASE(), { path });
    const beforeProtections = protectionRows(s, '2028-R1-T00');
    const beforeSource = s.db.select().from(saveMeta).get()!.settings.pickSource;
    const otherPicks = s.db.select().from(draftPick).all().filter(p => !['2028-R1-T00', '2028-R2-T02'].includes(p.id));
    const p = sale();
    const preview = validateTradeProposal(s, p);
    const cmd = { proposal: p, expectedVersion: preview.version, idempotencyKey: 'claim-one' };
    expect(commitTrade(s, cmd)).toEqual({ tradeId: 'trade-claim-one', applied: true });
    expect(pick(s, '2028-R1-T00')).toMatchObject({ originalOwnerId: 'T00', currentOwnerId: 'T02', chainParentId: null, extinguished: false,
      frozenPermanent: false, penaltyMoveToEnd: false, frozenTriggerSeason: null, resolvedPickNumber: null, conveyed: null, resolvedPlayerId: null });
    expect(pick(s, '2028-R2-T02').currentOwnerId).toBe('T01');
    expect(protectionRows(s, '2028-R1-T00')).toEqual(beforeProtections);
    expect(s.db.select().from(saveMeta).get()!.settings.pickSource).toEqual(beforeSource);
    expect(s.db.select().from(draftPick).all().filter(p => !['2028-R1-T00', '2028-R2-T02'].includes(p.id))).toEqual(otherPicks);
    const executed = s.db.select().from(trade).where(eq(trade.id, 'trade-claim-one')).get()!;
    expect(executed.matchingPlan._pickAssignments).toEqual([expect.objectContaining({ version: 1, pickId: '2028-R1-T00', mode: ASSIGN, sequence: 0,
      previousCreditorId: 'T01', newCreditorId: 'T02', debtorTeamId: 'T00', draftYear: 2028, round: 1,
      condition: { kind: 'TOP_N', n: 4 }, fallback: 'EXTINGUISH', sourceRecordId: '2028-R1-T00',
      sourceDigest: preview.pickAssignments![0]!.sourceDigest, termsDigest: preview.pickAssignments![0]!.termsDigest, stateVersion: preview.version })]);
    expect(s.db.select().from(tradeAsset).where(eq(tradeAsset.tradeId, 'trade-claim-one')).all())
      .toContainEqual(expect.objectContaining({ assetType: 'PICK', refId: '2028-R1-T00', fromTeamId: 'T01', toTeamId: 'T02' }));
    const ledger = s.db.select().from(transactionLedger).where(eq(transactionLedger.tradeId, 'trade-claim-one')).all();
    expect(ledger).toHaveLength(2);
    for (const row of ledger) expect(row.notes).toContain(ASSIGN);
    const committed = contents(s);
    expect(commitTrade(s, cmd)).toEqual({ tradeId: 'trade-claim-one', applied: false });
    expect(contents(s)).toBe(committed);
    s.close(); s = track(openSaveDb(path));
    expect(commitTrade(s, cmd)).toEqual({ tradeId: 'trade-claim-one', applied: false });
    expect(contents(s)).toBe(committed);
    expect(s.db.select().from(trade).all().filter(t => t.matchingPlan._pickAssignments)).toHaveLength(1);
    // The same key cannot be reused with the outright mode or other terms.
    expect(tradeError(() => commitTrade(s, { ...cmd, proposal: { ...p, assets: [plain('2028-R1-T00', 'T01', 'T02'), plain('2028-R2-T02', 'T02', 'T01')] } })))
      .toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_CONFLICT' });
    expect(contents(s)).toBe(committed);
  });

  it('accepts a later assignment of its own receipted claim after reopen without inventing imported history', () => {
    const path = tempPath();
    let s = fixture(BASE(), { path });
    const p = sale();
    commitTrade(s, { proposal: p, expectedVersion: validateTradeProposal(s, p).version, idempotencyKey: 'leg-one' });
    s.close(); s = track(openSaveDb(path));
    const sourceBefore = s.db.select().from(saveMeta).get()!.settings.pickSource;
    // The user re-acquires the claim from its new creditor (B -> C -> B), offering its own first.
    const back: Trade = { teams: ['T01', 'T02'], assets: [assign('2028-R1-T00', 'T02', 'T01'), plain('2029-R1-T01', 'T01', 'T02')] };
    const preview = validateTradeProposal(s, back);
    expect(preview.blockers).toEqual([]);
    expect(preview.committable).toBe(true);
    expect(preview.pickAssignments).toEqual([expect.objectContaining({ from: 'T02', to: 'T01', sequence: 1 })]);
    expect(commitTrade(s, { proposal: back, expectedVersion: preview.version, idempotencyKey: 'leg-two' })).toMatchObject({ applied: true });
    expect(pick(s, '2028-R1-T00')).toMatchObject({ originalOwnerId: 'T00', currentOwnerId: 'T01' });
    const receipts = s.db.select().from(trade).all().flatMap(t => (t.matchingPlan._pickAssignments as { sequence: number; previousCreditorId: string; newCreditorId: string }[] | undefined) ?? [])
      .sort((a, b) => a.sequence - b.sequence);
    expect(receipts.map(r => [r.sequence, r.previousCreditorId, r.newCreditorId])).toEqual([[0, 'T01', 'T02'], [1, 'T02', 'T01']]);
    expect(s.db.select().from(saveMeta).get()!.settings.pickSource).toEqual(sourceBefore);
  });

  it('refuses a second assignment when the receipt chain is missing or the source no longer matches', () => {
    const forced = fixture(BASE(), { user: 'T02' });
    // Creditor changed with no executed assignment receipt: authority cannot be proven.
    forced.db.update(draftPick).set({ currentOwnerId: 'T02' }).where(eq(draftPick.id, '2028-R1-T00')).run();
    const p: Trade = { teams: ['T02', 'T03'], assets: [assign('2028-R1-T00', 'T02', 'T03'), plain('2028-R2-T03', 'T03', 'T02')] };
    const unproven = validateTradeProposal(forced, p);
    expect(unproven.committable).toBe(false);
    expect(unproven.blockers).toContainEqual(expect.objectContaining({ code: 'CONDITIONAL_ASSIGNMENT_AUTHORITY', assetId: '2028-R1-T00', detail: expect.stringMatching(/receipt/i) }));
    const mismatch = fixture(BASE());
    const meta = mismatch.db.select().from(saveMeta).get()!;
    mismatch.db.update(saveMeta).set({ settings: { ...meta.settings, pickSource: pickSource([claim(2028, 'T00', 'T01', 5)]) } }).run();
    const stale = validateTradeProposal(mismatch, sale());
    expect(stale.committable).toBe(false);
    expect(stale.blockers).toContainEqual(expect.objectContaining({ code: 'CONDITIONAL_ASSIGNMENT_AUTHORITY', detail: expect.stringMatching(/source/i) }));
    const absent = fixture(BASE());
    const m2 = absent.db.select().from(saveMeta).get()!;
    absent.db.update(saveMeta).set({ settings: { ...m2.settings, pickSource: pickSource([]) } }).run();
    expect(validateTradeProposal(absent, sale()).blockers).toContainEqual(expect.objectContaining({ code: 'CONDITIONAL_ASSIGNMENT_AUTHORITY' }));
  });

  it('makes a preview stale when the threshold or source settings change before commit', () => {
    const s = fixture(BASE());
    const p = sale();
    const v1 = validateTradeProposal(s, p).version;
    s.db.update(pickProtection).set({ rangeMax: 5 }).where(eq(pickProtection.pickId, '2028-R1-T00')).run();
    const before = contents(s);
    expect(tradeError(() => commitTrade(s, { proposal: p, expectedVersion: v1, idempotencyKey: 'stale-terms' }))).toMatchObject({ statusCode: 409, code: 'STALE_TRADE' });
    expect(contents(s)).toBe(before);
    // Threshold now disagrees with the exact source record: even a fresh preview is uncommittable.
    const fresh = validateTradeProposal(s, p);
    expect(fresh.committable).toBe(false);
    expect(codes(fresh)).toContain('CONDITIONAL_ASSIGNMENT_AUTHORITY');
    const other = fixture(BASE());
    const v2 = validateTradeProposal(other, p).version;
    const meta = other.db.select().from(saveMeta).get()!;
    const src = structuredClone(meta.settings.pickSource) as ReturnType<typeof pickSource>;
    src.records[0]!.conditionText += ' (amended)';
    other.db.update(saveMeta).set({ settings: { ...meta.settings, pickSource: src } }).run();
    expect(tradeError(() => commitTrade(other, { proposal: p, expectedVersion: v2, idempotencyKey: 'stale-source' }))).toMatchObject({ code: 'STALE_TRADE' });
    expect(other.db.select().from(trade).all()).toEqual([]);
  });
});

describe('Task 2E rollback safety', () => {
  it('rolls back creditor, receipt, cash and player legs when a late ledger write fails', () => {
    const s = fixture(BASE());
    const p: Trade = { teams: ['T01', 'T02'], assets: [assign('2028-R1-T00', 'T01', 'T02'), { kind: 'CASH', amount: 100_000, from: 'T01', to: 'T02' },
      { kind: 'PLAYER', playerId: 'T02-b', from: 'T02', to: 'T01' }, plain('2028-R2-T02', 'T02', 'T01')] };
    // Public production evidence so the real evaluator can value the player leg.
    s.db.insert(playerSeasonAdvanced).values({ playerId: 'T02-b', teamId: 'T02', season: 2026, seasonType: 'REGULAR_SEASON', dirty: false, computedAt: '2026-12-20', bpm: -2 }).run();
    s.db.insert(playerSeasonStats).values({ playerId: 'T02-b', teamId: 'T02', season: 2026, seasonType: 'REGULAR_SEASON', gp: 20, gs: 0, secondsDs: 600 * 600,
      pts: 60, fgm: 25, fga: 60, fg3m: 5, fg3a: 20, ftm: 5, fta: 8, orb: 4, drb: 12, ast: 10, stl: 3, blk: 1, tov: 8, pf: 15, plusMinus: -20 }).run();
    const preview = validateTradeProposal(s, p);
    expect(preview.validation.violations).toEqual([]);
    expect(preview.blockers).toEqual([]);
    expect(preview.committable).toBe(true);
    // Fail on the LAST ledger row (second team) so every earlier write in the transaction already happened.
    s.sqlite.exec("CREATE TEMP TRIGGER fail_late BEFORE INSERT ON transaction_ledger WHEN NEW.team_id = 'T02' BEGIN SELECT RAISE(ABORT, 'late ledger failure'); END");
    const before = contents(s);
    expect(() => commitTrade(s, { proposal: p, expectedVersion: preview.version, idempotencyKey: 'late-failure' })).toThrow('late ledger failure');
    expect(contents(s)).toBe(before);
    expect(pick(s, '2028-R1-T00').currentOwnerId).toBe('T01');
    expect(s.db.select().from(trade).all()).toEqual([]);
    expect(s.db.select().from(tradeOffer).all()).toEqual([]);
    s.sqlite.exec('DROP TRIGGER fail_late');
  });

  it('refuses a wrong affected-row count inside the locked transaction and commits nothing', () => {
    const s = fixture(BASE());
    const p = sale();
    const before = contents(s);
    expect(() => s.sqlite.transaction(() => {
      const inspection = inspect(s, p);
      expect(inspection.preview.committable).toBe(true);
      // A concurrent-looking creditor change after inspection: the guarded update must match zero rows.
      s.db.update(draftPick).set({ currentOwnerId: 'T03' }).where(eq(draftPick.id, '2028-R1-T00')).run();
      executeTrade(s, p, inspection, { tradeId: 'trade-guard', receipt: { version: 1 }, timestamp: '2026-12-20T00:00:00.000Z' });
    }).immediate()).toThrow(expect.objectContaining({ code: 'STALE_TRADE' }));
    expect(contents(s)).toBe(before);
  });
});

describe('Task 2E correlated Stepien gap through actual inspection and commit', () => {
  // T01 holds two different 2029 top-1-protected claims (T00, T03); its own 2029 and 2030 firsts are owed away.
  const records = () => [claim(2029, 'T00', 'T01', 1), claim(2029, 'T03', 'T01', 1), owed(2029, 'T01', 'T04'), owed(2030, 'T01', 'T04')];

  it('refuses selling one claim when a feasible branch leaves zero firsts in 2029 and 2030', () => {
    const s = fixture(records());
    const before = contents(s);
    const p: Trade = { teams: ['T01', 'T02'], assets: [assign('2029-R1-T00', 'T01', 'T02'), plain('2028-R2-T02', 'T02', 'T01')] };
    const preview = validateTradeProposal(s, p);
    expect(preview.validation.legal).toBe(false);
    expect(preview.validation.violations).toContainEqual(expect.objectContaining({ code: 'STEPIEN_VIOLATION', teamId: 'T01', detail: expect.stringContaining('2029 and 2030') }));
    expect(tradeError(() => commitTrade(s, { proposal: p, expectedVersion: preview.version, idempotencyKey: 'stepien-gap' }))).toMatchObject({ code: 'TRADE_REJECTED' });
    expect(contents(s)).toBe(before);
  });

  it('accepts the sale once a guaranteed substitute 2029 first is acquired', () => {
    const s = fixture(records());
    const p: Trade = { teams: ['T01', 'T02'], assets: [assign('2029-R1-T00', 'T01', 'T02'), plain('2033-R1-T01', 'T01', 'T02'), plain('2029-R1-T02', 'T02', 'T01')] };
    const preview = validateTradeProposal(s, p);
    expect(preview.validation.violations.filter(v => v.code === 'STEPIEN_VIOLATION')).toEqual([]);
    expect(preview.blockers).toEqual([]);
    expect(preview.committable).toBe(true);
    expect(commitTrade(s, { proposal: p, expectedVersion: preview.version, idempotencyKey: 'stepien-cured' })).toMatchObject({ applied: true });
    expect(pick(s, '2029-R1-T00').currentOwnerId).toBe('T02');
    expect(pick(s, '2029-R1-T02').currentOwnerId).toBe('T01');
  });
});

describe('Task 2E negative matrix through the actual inspector', () => {
  it.each([
    ['rollover', [claim(2028, 'T00', 'T01', 4, { ifProtected: { kind: 'ROLLOVER', protection: { kind: 'TOP_N', n: 4 } } })], [], 'CONDITIONAL_ASSIGNMENT_UNSUPPORTED'],
    ['unspecified fallback', [claim(2028, 'T00', 'T01', 4, { ifProtected: undefined })], [], 'CONDITIONAL_ASSIGNMENT_UNSUPPORTED'],
    ['source-conditioned record', BASE(), [{ kind: 'CONDITION', draftYear: 2028, round: 1, originalOwnerId: 'T00', involvedTeamIds: ['T00', 'T01'], conditionText: 'Unmodelled', source: SYNTHETIC }], 'CONDITIONAL_ASSIGNMENT_UNSUPPORTED'],
  ] as const)('refuses %s without writes', (_label, records, conditions, code) => {
    const s = fixture(records as unknown as SourceRecord[], { conditions: conditions as unknown as unknown[] });
    const n = changes(s);
    const preview = validateTradeProposal(s, sale());
    expect(preview.committable).toBe(false);
    expect(preview.blockers).toContainEqual(expect.objectContaining({ code, assetId: '2028-R1-T00' }));
    expect(preview.pickAssignments ?? []).toEqual([]);
    expect(changes(s)).toBe(n);
  });

  it.each([
    ['frozen', { frozenTriggerSeason: 2026 }],
    ['permanently frozen', { frozenPermanent: true }],
    ['move-to-end penalty', { penaltyMoveToEnd: true }],
    ['chain child', { chainParentId: '2027-R1-T00' }],
  ])('refuses a %s claim', (_label, flags) => {
    const s = fixture(BASE());
    s.db.update(draftPick).set(flags).where(eq(draftPick.id, '2028-R1-T00')).run();
    expect(codes(validateTradeProposal(s, sale()))).toContain('CONDITIONAL_ASSIGNMENT_UNSUPPORTED');
  });
});

describe('Task 2E rights materialization and real draft selection', () => {
  /** User T02 acquires T00's 2027 top-4 claim from CPU T01, then the 2027 draft resolves it. */
  function drafted(debtorSlot: number, path: string) {
    let s = fixture([claim(2027, 'T00', 'T01', 4)], { path, user: 'T02' });
    const p: Trade = { teams: ['T02', 'T01'], assets: [assign('2027-R1-T00', 'T01', 'T02'), plain('2029-R1-T02', 'T02', 'T01')] };
    const preview = validateTradeProposal(s, p);
    expect(preview.blockers).toEqual([]);
    expect(commitTrade(s, { proposal: p, expectedVersion: preview.version, idempotencyKey: 'claim-draft' })).toMatchObject({ applied: true });
    expect(pick(s, '2027-R1-T00')).toMatchObject({ originalOwnerId: 'T00', currentOwnerId: 'T02' });
    // Arranged draft history (not a simulated season): Finals, lottery and positions recorded as data.
    s.db.update(saveMeta).set({ currentDate: buildLeagueCalendar(2026).keyDates.draftLottery }).run();
    s.db.update(season).set({ phase: 'POST_FINALS_PRE_DRAFT' }).where(eq(season.season, 2026)).run();
    s.db.insert(playoffSeries).values({ id: '2026-FINALS', season: 2026, round: 'FINALS', conference: null, highSeedTeamId: 'T29', lowSeedTeamId: 'T14',
      highSeed: 1, lowSeed: 1, bestOf: 7, format: '2-2-1-1-1', gameIds: [], highWins: 4, lowWins: 2, winnerTeamId: 'T29' }).run();
    const others = TEAMS.filter(t => t !== 'T00');
    const order = [...others.slice(0, debtorSlot - 1), 'T00', ...others.slice(debtorSlot - 1)];
    order.forEach((t, i) => s.db.update(draftPick).set({ resolvedPickNumber: i + 1 }).where(eq(draftPick.id, `2027-R1-${t}`)).run());
    s.db.insert(lotteryResult).values({ season: 2026, seeds: order.slice(0, 14), combos: [], draws: [], finalOrder: order.slice(0, 14), tieBreaks: [] }).run();
    ensureDraftClass(s, 2027);
    insertFinancials(s, 2027, testRookieScale());
    expect(resolveFirstRoundRights(s)).toBe(true);
    const materialized = s.db.select().from(draftPick).all();
    expect(resolveFirstRoundRights(s)).toBe(false);
    expect(s.db.select().from(draftPick).all()).toEqual(materialized);
    s.close(); s = track(openSaveDb(path));
    expect(resolveFirstRoundRights(s)).toBe(false);
    expect(s.db.select().from(draftPick).all()).toEqual(materialized);
    // Draft through the debtor's slot with the real selection services.
    for (let guard = 0; guard < 40; guard++) {
      const slot = draftOrder(s, 2027).find(x => x.pickId === '2027-R1-T00')!;
      if (slot.status === 'MADE') break;
      const result = simulateDraft(s, 'round');
      if (result.stoppedReason === 'USER_ON_CLOCK') {
        const room = draftRoomView(s);
        selectProspect(s, { pickId: room.onClock!.pickId, prospectId: room.available[0]!.id });
      }
    }
    return s;
  }
  function firstRoundAccounting(s: SaveHandle) {
    const round1 = draftOrder(s, 2027).filter(x => x.round === 1);
    expect(round1).toHaveLength(30);
    expect(new Set(round1.map(x => x.originalTeamId)).size).toBe(30);
    expect(s.db.select().from(draftPick).where(and(eq(draftPick.draftYear, 2027), eq(draftPick.round, 1), eq(draftPick.originalOwnerId, 'T00'))).all()).toHaveLength(1);
    return round1;
  }

  it('slot N: protected, retained and selected by the original debtor; the entitlement extinguishes', () => {
    const s = drafted(4, tempPath());
    expect(pick(s, '2027-R1-T00')).toMatchObject({ currentOwnerId: 'T00', conveyed: false, resolvedPickNumber: 4, extinguished: false });
    expect(savedPickRights(s, 2026)!.entries.find(e => e.pickId === '2027-R1-T00')).toMatchObject({ ownerId: 'T00', status: 'RETAINED', reason: expect.stringMatching(/expires/) });
    const round1 = firstRoundAccounting(s);
    expect(round1.find(x => x.pickId === '2027-R1-T00')).toMatchObject({ teamId: 'T00', status: 'MADE', number: 4 });
    expect(s.db.select().from(draftPick).all().filter(p => p.chainParentId === '2027-R1-T00')).toEqual([]);
    expect(s.db.select().from(draftPick).where(eq(draftPick.id, '2028-R1-T00')).get()!.currentOwnerId).toBe('T00');
  });

  it('slot N+1: conveys to and is selected by the new creditor', () => {
    const s = drafted(5, tempPath());
    expect(pick(s, '2027-R1-T00')).toMatchObject({ currentOwnerId: 'T02', conveyed: true, resolvedPickNumber: 5 });
    expect(savedPickRights(s, 2026)!.entries.find(e => e.pickId === '2027-R1-T00')).toMatchObject({ ownerId: 'T02', status: 'CONVEYED' });
    const round1 = firstRoundAccounting(s);
    expect(round1.find(x => x.pickId === '2027-R1-T00')).toMatchObject({ teamId: 'T02', status: 'MADE', number: 5 });
    const selected = pick(s, '2027-R1-T00').resolvedPlayerId!;
    expect(s.db.select().from(transactionLedger).where(eq(transactionLedger.id, `draft-2027-2027-R1-T00`)).get()).toMatchObject({ teamId: 'T02', playerIds: [selected] });
  });
});

// ── Task 2E-E2: service hardening reached by the CPU consumers ───────────────────────────────────

const receiptsOf = (s: SaveHandle, tradeId: string) =>
  (s.db.select().from(trade).where(eq(trade.id, tradeId)).get()!.matchingPlan._pickAssignments as Record<string, unknown>[] | undefined);
const forged = { version: 1, mode: ASSIGN, pickId: '2028-R1-T00', sequence: 0, previousCreditorId: 'T09', newCreditorId: 'T02', debtorTeamId: 'T00',
  draftYear: 2028, round: 1, condition: { kind: 'TOP_N', n: 4 }, fallback: 'EXTINGUISH', sourceRecordId: '2028-R1-T00', sourceDigest: 'f'.repeat(64), termsDigest: 'f'.repeat(64), stateVersion: 'forged' };

describe('Task 2E-E2 executeTrade derives every receipt and re-checks authority inside the lock', () => {
  it('a caller-supplied plan cannot inject _pickAssignments into an outright or a claim trade', () => {
    const s = fixture(BASE(), { user: 'T04' });
    const outright: Trade = { teams: ['T02', 'T03'], assets: [plain('2027-R1-T02', 'T02', 'T03'), plain('2028-R2-T03', 'T03', 'T02')] };
    const claimTrade: Trade = { teams: ['T01', 'T02'], assets: [assign('2028-R1-T00', 'T01', 'T02'), plain('2028-R2-T02', 'T02', 'T01')] };
    s.sqlite.transaction(() => {
      const a = inspect(s, outright, { cpuProposerTeamId: 'T02', version: false });
      expect(a.preview.committable).toBe(true);
      executeTrade(s, outright, a, { tradeId: 'inject-outright', receipt: { version: 1 }, timestamp: '2026-12-20T12:00:00.000Z', plan: { _pickAssignments: [forged], _note: 'kept' } });
      const b = inspect(s, claimTrade, { cpuProposerTeamId: 'T01', version: false });
      expect(b.preview.committable).toBe(true);
      executeTrade(s, claimTrade, b, { tradeId: 'inject-claim', receipt: { version: 1 }, timestamp: '2026-12-20T12:00:00.000Z', plan: { _pickAssignments: [forged, forged] } });
    }).immediate();
    expect(receiptsOf(s, 'inject-outright')).toBeUndefined();
    expect(s.db.select().from(trade).where(eq(trade.id, 'inject-outright')).get()!.matchingPlan._note).toBe('kept');
    const stored = receiptsOf(s, 'inject-claim')!;
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ previousCreditorId: 'T01', newCreditorId: 'T02', sequence: 0, stateVersion: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(stored[0]!.sourceDigest).not.toBe(forged.sourceDigest);
  });

  it('refuses execution when the source record changes after an unversioned inspection (source digest, not only terms)', () => {
    const s = fixture(BASE(), { user: 'T04' });
    const p: Trade = { teams: ['T01', 'T02'], assets: [assign('2028-R1-T00', 'T01', 'T02'), plain('2028-R2-T02', 'T02', 'T01')] };
    const before = contents(s);
    expect(() => s.sqlite.transaction(() => {
      const inspection = inspect(s, p, { cpuProposerTeamId: 'T01', version: false });
      expect(inspection.preview.committable).toBe(true);
      const meta = s.db.select().from(saveMeta).get()!;
      const src = structuredClone(meta.settings.pickSource) as ReturnType<typeof pickSource>;
      src.records[0]!.conditionText += ' (re-hydrated)';
      s.db.update(saveMeta).set({ settings: { ...meta.settings, pickSource: src } }).run();
      executeTrade(s, p, inspection, { tradeId: 'source-moved', receipt: { version: 1 }, timestamp: '2026-12-20T12:00:00.000Z' });
    }).immediate()).toThrow(expect.objectContaining({ code: 'STALE_TRADE' }));
    expect(contents(s)).toBe(before);
  });

  it('records the in-lock state version on receipts from unversioned (CPU) inspections', () => {
    const s = fixture(BASE(), { user: 'T04' });
    const p: Trade = { teams: ['T01', 'T02'], assets: [assign('2028-R1-T00', 'T01', 'T02'), plain('2028-R2-T02', 'T02', 'T01')] };
    const versioned = s.sqlite.transaction(() => inspect(s, p, { cpuProposerTeamId: 'T01' }).preview.version)();
    s.sqlite.transaction(() => {
      const inspection = inspect(s, p, { cpuProposerTeamId: 'T01', version: false });
      expect(inspection.preview.version).toBe('');
      executeTrade(s, p, inspection, { tradeId: 'cpu-versioned', receipt: { version: 1, kind: 'CPU_GENERATED' }, timestamp: '2026-12-20T12:00:00.000Z' });
    }).immediate();
    expect(receiptsOf(s, 'cpu-versioned')).toEqual([expect.objectContaining({ stateVersion: versioned })]);
  });
});

describe('Task 2E-E2 outright refusal text and claim-mode eligibility by cause', () => {
  it('offers the claim mode only for a pick the shared classifier accepts on that leg', () => {
    const s = fixture(BASE());
    const eligible = validateTradeProposal(s, { teams: ['T01', 'T02'], assets: [plain('2028-R1-T00', 'T01', 'T02'), plain('2028-R2-T02', 'T02', 'T01')] });
    expect(eligible.claimAssignable).toEqual(['2028-R1-T00']);
    expect(eligible.blockers).toContainEqual(expect.objectContaining({ code: 'CONDITIONAL_PICK_UNSUPPORTED', assetId: '2028-R1-T00', detail: expect.stringContaining('CONDITIONAL_CLAIM') }));
    // To the debtor: the same pick is not offered the mode, and the text says why.
    const toDebtor = validateTradeProposal(s, { teams: ['T01', 'T00'], assets: [plain('2028-R1-T00', 'T01', 'T00'), plain('2028-R2-T00', 'T00', 'T01')] });
    expect(toDebtor.claimAssignable).toBeUndefined();
    const debtorText = toDebtor.blockers.find(b => b.code === 'CONDITIONAL_PICK_UNSUPPORTED')!.detail;
    expect(debtorText).toMatch(/debtor/i);
    expect(debtorText).not.toContain('resend');
  });

  it.each([
    ['rollover', [claim(2028, 'T00', 'T01', 4, { ifProtected: { kind: 'ROLLOVER', protection: { kind: 'TOP_N', n: 4 } } })], [], /protection ladders|fallbacks are not part/],
    ['source-conditioned', BASE(), [{ kind: 'CONDITION', draftYear: 2028, round: 1, originalOwnerId: 'T00', involvedTeamIds: ['T00', 'T01'], conditionText: 'Unmodelled', source: SYNTHETIC }], /source condition/],
  ] as const)('does not suggest claim mode for an ineligible %s pick and gives its cause', (_label, records, conditions, cause) => {
    const s = fixture(records as unknown as SourceRecord[], { conditions: conditions as unknown as unknown[] });
    const preview = validateTradeProposal(s, { teams: ['T01', 'T02'], assets: [plain('2028-R1-T00', 'T01', 'T02'), plain('2028-R2-T02', 'T02', 'T01')] });
    expect(preview.claimAssignable).toBeUndefined();
    const detail = preview.blockers.find(b => b.code === 'CONDITIONAL_PICK_UNSUPPORTED' && b.assetId === '2028-R1-T00')!.detail;
    expect(detail).not.toContain('resend');
    expect(detail).toMatch(cause);
  });
});

describe('Task 2E-E2 correlated claims kept by the seller (actual inspector)', () => {
  it('counts two correlated top-1 claims as a guaranteed first: trading an unrelated first stays legal', () => {
    const s = fixture([claim(2029, 'T00', 'T01', 1), claim(2029, 'T03', 'T01', 1), owed(2029, 'T01', 'T04'), owed(2030, 'T01', 'T04')]);
    // T01 keeps both 2029 claims and sends its 2032 first (it owns 2031 and 2033).
    const p: Trade = { teams: ['T01', 'T02'], assets: [plain('2032-R1-T01', 'T01', 'T02'), plain('2028-R2-T02', 'T02', 'T01')] };
    const preview = validateTradeProposal(s, p);
    expect(preview.validation.violations.filter(v => v.code === 'STEPIEN_VIOLATION')).toEqual([]);
    expect(preview.committable).toBe(true);
    expect(commitTrade(s, { proposal: p, expectedVersion: preview.version, idempotencyKey: 'keep-both' })).toMatchObject({ applied: true });
    expect([pick(s, '2029-R1-T00').currentOwnerId, pick(s, '2029-R1-T03').currentOwnerId]).toEqual(['T01', 'T01']);
  });
});

describe('Task 2E-E2 CPU consumers: same classifier, same service, persisted mode', () => {
  /** The user is T04; T01 (CPU) holds T00's 2028 top-4 claim. */
  const cpuFixture = (records = BASE(), opts: { path?: string; conditions?: unknown[] } = {}) => fixture(records, { ...opts, user: 'T04' });
  const inventory = (s: SaveHandle, team: string) => cpuPickInventory(s, '2026-12-20', 'REGULAR_SEASON_PRE_DEADLINE').get(team) ?? [];

  it('the CPU snapshot emits CONDITIONAL_CLAIM only for a claim the shared classifier accepts', () => {
    const s = cpuFixture();
    const mine = inventory(s, 'T01');
    expect(mine.filter(k => k.assignment)).toEqual([expect.objectContaining({ id: '2028-R1-T00', assignment: ASSIGN, round: 1, draftYear: 2028, debtorTeamId: 'T00' })]);
    expect(mine.find(k => k.id === '2028-R1-T00')!.value).toBeGreaterThan(0);
    // Plain own picks stay outright (no mode); the debtor never lists its owed pick.
    expect(mine.find(k => k.id === '2028-R1-T01')).toMatchObject({ round: 1 });
    expect(mine.find(k => k.id === '2028-R1-T01')!.assignment).toBeUndefined();
    expect(inventory(s, 'T00').some(k => k.id === '2028-R1-T00')).toBe(false);
  });

  it.each([
    ['rollover', () => cpuFixture([claim(2028, 'T00', 'T01', 4, { ifProtected: { kind: 'ROLLOVER', protection: { kind: 'TOP_N', n: 4 } } })])],
    ['unspecified fallback', () => cpuFixture([claim(2028, 'T00', 'T01', 4, { ifProtected: undefined })])],
    ['source-conditioned', () => cpuFixture(BASE(), { conditions: [{ kind: 'CONDITION', draftYear: 2028, round: 1, originalOwnerId: 'T00', involvedTeamIds: ['T00', 'T01'], conditionText: 'Unmodelled', source: SYNTHETIC }] })],
    ['unreceipted creditor', () => { const s = cpuFixture(); s.db.update(draftPick).set({ currentOwnerId: 'T02' }).where(eq(draftPick.id, '2028-R1-T00')).run(); return s; }],
    ['frozen', () => { const s = cpuFixture(); s.db.update(draftPick).set({ frozenTriggerSeason: 2026 }).where(eq(draftPick.id, '2028-R1-T00')).run(); return s; }],
  ])('never offers an unsupported %s claim', (_label, make) => {
    const s = make();
    for (const t of TEAMS) expect(inventory(s, t).some(k => k.id === '2028-R1-T00')).toBe(false);
  });

  it('a CPU claim trade executes through the same inspect/execute path and its receipt authorizes a later user assignment after reopen', () => {
    const path = tempPath();
    let s = cpuFixture(BASE(), { path });
    const k = inventory(s, 'T01').find(x => x.id === '2028-R1-T00')!;
    const p: Trade = { teams: ['T01', 'T02'], assets: [cpuPickLeg(k, 'T01', 'T02'), plain('2028-R2-T02', 'T02', 'T01')] };
    expect(p.assets[0]).toEqual(assign('2028-R1-T00', 'T01', 'T02'));
    expect(cpuPickLeg(inventory(s, 'T01').find(x => x.id === '2028-R1-T01')!, 'T01', 'T02')).toEqual(plain('2028-R1-T01', 'T01', 'T02'));
    s.sqlite.transaction(() => {
      const inspection = inspect(s, p, { cpuProposerTeamId: 'T01', version: false });
      expect(inspection.preview.blockers).toEqual([]);
      expect(inspection.preview.committable).toBe(true);
      executeTrade(s, p, inspection, { tradeId: 'cpu-2026-12-20-1', receipt: { version: 1, kind: 'CPU_GENERATED', proposer: 'T01', seed: 1 }, timestamp: '2026-12-20T12:00:00.000Z' });
    }).immediate();
    s.close(); s = track(openSaveDb(path));
    expect(pick(s, '2028-R1-T00')).toMatchObject({ originalOwnerId: 'T00', currentOwnerId: 'T02' });
    expect(receiptsOf(s, 'cpu-2026-12-20-1')).toEqual([expect.objectContaining({ sequence: 0, previousCreditorId: 'T01', newCreditorId: 'T02' })]);
    expect(protectionRows(s, '2028-R1-T00')).toHaveLength(1);
    // The CPU receipt is the chain link for the next holder: the user now buys it from T02.
    const next: Trade = { teams: ['T04', 'T02'], assets: [assign('2028-R1-T00', 'T02', 'T04'), plain('2027-R1-T04', 'T04', 'T02')] };
    const preview = validateTradeProposal(s, next);
    expect(preview.blockers).toEqual([]);
    expect(preview.pickAssignments).toEqual([expect.objectContaining({ sequence: 1, from: 'T02', to: 'T04' })]);
    expect(commitTrade(s, { proposal: next, expectedVersion: preview.version, idempotencyKey: 'after-cpu' })).toMatchObject({ applied: true });
    expect(pick(s, '2028-R1-T00').currentOwnerId).toBe('T04');
  });

  it('the same correlated Stepien gap refuses the CPU seller in the pre-screen and in actual inspection', () => {
    const s = cpuFixture([claim(2029, 'T00', 'T01', 1), claim(2029, 'T03', 'T01', 1), owed(2029, 'T01', 'T04'), owed(2030, 'T01', 'T04')]);
    const claims = inventory(s, 'T01').filter(k => k.assignment);
    expect(claims.map(k => k.id).sort()).toEqual(['2029-R1-T00', '2029-R1-T03']);
    // Pre-screen: neither claim is sendable alone (the generator never proposes it).
    expect(claims.every(k => k.sendable === false)).toBe(true);
    const p: Trade = { teams: ['T01', 'T02'], assets: [assign('2029-R1-T00', 'T01', 'T02'), plain('2028-R2-T02', 'T02', 'T01')] };
    const before = contents(s);
    expect(() => s.sqlite.transaction(() => {
      const inspection = inspect(s, p, { cpuProposerTeamId: 'T01', version: false });
      expect(inspection.preview.validation.violations).toContainEqual(expect.objectContaining({ code: 'STEPIEN_VIOLATION', teamId: 'T01' }));
      expect(inspection.preview.committable).toBe(false);
      executeTrade(s, p, inspection, { tradeId: 'cpu-gap', receipt: { version: 1 }, timestamp: '2026-12-20T12:00:00.000Z' });
    }).immediate()).toThrow('executeTrade needs a committable inspection');
    expect(contents(s)).toBe(before);
  });

  /** A pending CPU offer to the user (T04), stored exactly as the generator stores it. */
  function storeOffer(s: SaveHandle, proposal: Trade, legality = cpuOfferLegality({ proposal, expires: '2026-12-23', window: 'WEEKLY', motive: 'SELL', proposer: 'T01',
    proposerUtility: 1, userUtility: null }, { version: 1 })) {
    const id = 'cpuoffer-2026-12-20-T01';
    s.db.insert(tradeOffer).values({ id, createdDate: '2026-12-20', proposerTeamId: 'T01', teamIds: ['T01', 'T04'], isUserInvolved: true, status: 'PROPOSED',
      roundNumber: 1, parentOfferId: null, legalityResult: legality }).run();
    return id;
  }
  const offerProposal = (): Trade => ({ teams: ['T01', 'T04'], assets: [assign('2028-R1-T00', 'T01', 'T04'), plain('2027-R1-T04', 'T04', 'T01')] });

  it('a pending offer keeps its claim mode across reopen and executes once through the same service', () => {
    const path = tempPath();
    let s = cpuFixture(BASE(), { path });
    const id = storeOffer(s, offerProposal());
    expect(JSON.parse(s.db.select().from(tradeOffer).get()!.legalityResult!.warnings[0]!.detail)).toMatchObject({ pickModes: { '2028-R1-T00': ASSIGN, '2027-R1-T04': 'OUTRIGHT' } });
    s.close(); s = track(openSaveDb(path));
    const [offer] = listCpuOffers(s);
    expect(offer!.assets.find(a => a.id === '2028-R1-T00')!.label).toMatch(/conditional claim.*top-4.*extinguish/i);
    expect(respondToCpuOffer(s, id, 'ACCEPT')).toEqual({ offerId: id, status: 'ACCEPTED', tradeId: `trade-${id}` });
    expect(pick(s, '2028-R1-T00')).toMatchObject({ originalOwnerId: 'T00', currentOwnerId: 'T04' });
    expect(receiptsOf(s, `trade-${id}`)).toEqual([expect.objectContaining({ previousCreditorId: 'T01', newCreditorId: 'T04', stateVersion: expect.stringMatching(/^[a-f0-9]{64}$/) })]);
    const done = contents(s);
    expect(respondToCpuOffer(s, id, 'ACCEPT')).toEqual({ offerId: id, status: 'ACCEPTED', tradeId: `trade-${id}` });
    expect(contents(s)).toBe(done);
  });

  it.each([
    ['missing mode authority', (p: Trade) => ({ legal: true, violations: [], warnings: [{ code: 'CPU_TRADE_OFFER_V1', detail: JSON.stringify({ proposal: p, expires: '2026-12-23', window: 'WEEKLY', motive: 'SELL', proposer: 'T01', proposerUtility: 1, userUtility: null }) }] }), /mode/i],
    ['mode authority that disagrees with the leg', (p: Trade) => ({ legal: true, violations: [], warnings: [{ code: 'CPU_TRADE_OFFER_V1', detail: JSON.stringify({ proposal: p, expires: '2026-12-23', window: 'WEEKLY', motive: 'SELL', proposer: 'T01', proposerUtility: 1, userUtility: null, pickModes: { '2028-R1-T00': 'OUTRIGHT', '2027-R1-T04': 'OUTRIGHT' } }) }] }), /mode/i],
    ['a forged mode value', (p: Trade) => cpuOfferLegality({ proposal: { ...p, assets: [{ ...p.assets[0]!, assignment: 'CONDITIONAL' as never }, p.assets[1]!] }, expires: '2026-12-23', window: 'WEEKLY', motive: 'SELL', proposer: 'T01', proposerUtility: 1, userUtility: null } as StoredCpuOffer, {}), /INVALID_PROPOSAL/],
  ])('refuses a stored offer with %s, never treating it as outright, and writes no trade', (_label, legality, reason) => {
    const s = cpuFixture();
    const id = storeOffer(s, offerProposal(), legality(offerProposal()));
    const r = respondToCpuOffer(s, id, 'ACCEPT');
    expect(r).toMatchObject({ offerId: id, status: 'EXPIRED', reason: expect.stringMatching(reason) });
    expect(s.db.select().from(trade).all()).toEqual([]);
    expect(pick(s, '2028-R1-T00').currentOwnerId).toBe('T01');
  });
});
