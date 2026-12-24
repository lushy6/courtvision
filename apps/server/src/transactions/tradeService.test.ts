import { setMarketTag, tradeMarketView } from '../trades/market.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Trade } from '@nba/cba';
import {
  capException, capHold, contract, contractYear, draftPick, leagueFinancials, openSaveDb, person,
  player, roleAssignment, rosterSlot, rotationPlan, saveMeta, season, swapRight, team, teamFinanceSeason,
  teamSeasonSnapshot, trade, tradeAsset, transactionLedger, tradeOffer, inboxMessage, type SaveHandle,
} from '@nba/schema';
import { eq } from 'drizzle-orm';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { financialsRowFor, testRookieScale, insertFinancials } from '../draft/testFixture.js';
import { tradeRightsInventory } from '../draft/tradeRights.js';
import { commitCounteroffer, saveCounteroffer, counterofferView } from '../trades/counteroffers.js';
import { cpuOfferLegality } from './cpuTrades.js';
import { registerTradeRoutes } from './routes.js';
import { commitTrade, TradeError, validateTradeProposal } from './tradeService.js';

// Exercise the atomic executor independently of valuation. There is no runtime opt-in.
// acceptance and seededAcceptance suites cover the real production boundary.
vi.mock('./acceptance.js', async importOriginal => ({ ...(await importOriginal<typeof import('./acceptance.js')>()), counterpartyAcceptanceBlocker: () => null }));

const saves: SaveHandle[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of saves.splice(0)) if (s.sqlite.open) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { force: true, recursive: true });
});
const track = (s: SaveHandle) => { saves.push(s); return s; };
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
  s.db.insert(rosterSlot).values({ id: `slot-${id}`, playerId: id, teamId, slotType: 'STANDARD', since: '2025-07-10', twoWayActiveGames: 7, isInactive: false }).run();
}
function fixture(path = ':memory:') {
  const s = track(openSaveDb(path));
  for (const id of ['A', 'B', 'C']) s.db.insert(team).values({ id, abbrev: id, city: id, name: id,
    conference: 'EAST', division: 'ATLANTIC', baeUsedSeasons: [], designatedPlayerSlotsUsed: 0 }).run();
  s.db.insert(saveMeta).values({ id: 'save', name: 'Trade test', saveSeed: 41, engineVersion: 'test', schemaVersion: 1,
    currentDate: '2026-12-20', dayIndex: 80, userTeamId: 'A', createdAt: '2026-10-01', settings: { unrelated: { keep: true }, pickSource: { version: 1, season: 2026, asOf: '2026-10-01', records: [], conditions: [] } } }).run();
  s.db.insert(season).values({ season: 2026, phase: 'REGULAR_SEASON_PRE_DEADLINE' }).run();
  s.db.insert(leagueFinancials).values(financialsRowFor(2026, [])).run();
  addPlayer(s, 'a', 'A', 10e6); addPlayer(s, 'b', 'B', 10e6);
  addPlayer(s, 'a-ballast', 'A', 170e6); addPlayer(s, 'b-ballast', 'B', 170e6);
  for (const year of [2027, 2028, 2029, 2030, 2031, 2032, 2033]) {
    for (const teamId of ['A', 'B', 'C']) for (const round of [1, 2]) s.db.insert(draftPick).values({
      id: `${year}-${round}-${teamId}`, draftYear: year, round, originalOwnerId: teamId, currentOwnerId: teamId,
      frozenPermanent: false, penaltyMoveToEnd: false, extinguished: false }).run();
  }
  s.db.insert(roleAssignment).values({ id: 'role-a', teamId: 'A', playerId: 'a', archetype: 'PRIMARY_INITIATOR', playingTimeRole: 'STARTER', targetMpg: 30, startedAt: '2026-10-01' }).run();
  for (const teamId of ['A', 'B']) s.db.insert(rotationPlan).values({ id: `rotation-${teamId}`, teamId, autoSubs: false, entries: [], updatedAt: '2026-10-01' }).run();
  return s;
}
const proposal = (): Trade => ({ teams: ['A', 'B'], assets: [
  { kind: 'PLAYER', playerId: 'a', from: 'A', to: 'B' }, { kind: 'PLAYER', playerId: 'b', from: 'B', to: 'A' },
  { kind: 'PICK', pickId: '2028-2-A', from: 'A', to: 'B' }, { kind: 'CASH', amount: 100_000, from: 'B', to: 'A' },
] });
const command = (s: SaveHandle, p = proposal(), key = 'one') => ({ proposal: p, expectedVersion: validateTradeProposal(s, p).version, idempotencyKey: key });
/** Every persistent table, sorted by serialized row. Exact content includes historical ledger and settings. */
function contents(s: SaveHandle) {
  const tables = s.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  return JSON.stringify(tables.map(t => [t.name, s.sqlite.prepare(`SELECT * FROM "${t.name}"`).all().map(r => JSON.stringify(r)).sort()]));
}
function rejected(fn: () => unknown, statusCode: number, code: string) {
  expect(fn).toThrowError(TradeError);
  try { fn(); } catch (e) { expect(e).toMatchObject({ statusCode, code }); }
}
function salary(s: SaveHandle, id: string, value: number) {
  s.db.update(contractYear).set({ baseSalary: value, capHit: value, taxHit: value, guaranteeAmount: value }).where(eq(contractYear.contractId, `c-${id}`)).run();
}

describe('E1 atomic trade service', () => {
  it('executes an edited CPU offer with linked original history, no silent parent acceptance and replay-safe receipts', () => {
    const s = fixture(), original = proposal(), meta = s.db.select().from(saveMeta).get()!;
    s.db.insert(tradeOffer).values({ id: 'incoming', createdDate: meta.currentDate, proposerTeamId: 'B', teamIds: ['A', 'B'], isUserInvolved: true, status: 'PROPOSED', roundNumber: 1,
      legalityResult: cpuOfferLegality({ proposal: original, expires: '2026-12-30', window: 'WEEKLY', motive: 'BUY', proposer: 'B', proposerUtility: 1, userUtility: null }, {}) }).run();
    s.db.insert(inboxMessage).values({ id: 'offer-incoming', date: meta.currentDate, category: 'TRADE', from: 'GM', subject: 'Offer', body: '', actions: [], read: false, resolved: false }).run();
    const edit: Trade = { ...original, assets: original.assets.filter(a => a.kind !== 'CASH') };
    saveCounteroffer(s, 'incoming', edit);
    const preview = validateTradeProposal(s, edit);
    const cmd = { proposal: edit, expectedVersion: preview.version, idempotencyKey: 'counter-one' };
    expect(commitCounteroffer(s, 'incoming', cmd).applied).toBe(true);
    const before = contents(s);
    expect(commitCounteroffer(s, 'incoming', cmd).applied).toBe(false);
    expect(contents(s)).toBe(before);
    expect(counterofferView(s, 'incoming').original.assets).toEqual(original.assets);
    expect(s.db.select().from(tradeOffer).where(eq(tradeOffer.id, 'incoming')).get()!.status).toBe('COUNTERED');
    expect(() => commitCounteroffer(s, 'incoming', { ...cmd, idempotencyKey: 'second' })).toThrow(/already executed/);
  });
  it('trades unsigned rights with zero matching salary, preserves pedigree and serializes the future scale hold', () => {
    const s = fixture();
    s.db.update(saveMeta).set({ currentDate: '2027-06-24' }).run();
    s.db.update(season).set({ phase: 'DRAFT' }).run();
    insertFinancials(s, 2027, testRookieScale());
    s.db.insert(person).values({ id: 'rookie-right', firstName: 'Unsigned', lastName: 'Rookie', nationality: [], kind: 'PLAYER' }).run();
    s.db.insert(player).values({ personId: 'rookie-right', positions: ['PG'], yos: 0, draftTeamId: 'A', draftYear: 2027, draftRound: 1, draftPick: 3, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
    s.db.update(draftPick).set({ resolvedPlayerId: 'rookie-right', resolvedPickNumber: 3 }).where(eq(draftPick.id, '2027-1-A')).run();
    const p: Trade = { teams: ['A', 'B'], assets: [{ kind: 'DRAFT_RIGHTS', playerId: 'rookie-right', from: 'A', to: 'B' }, { kind: 'PICK', pickId: '2028-2-B', from: 'B', to: 'A' }] };
    const preview = validateTradeProposal(s, p);
    expect(preview.blockers).toEqual([]); expect(preview.committable).toBe(true);
    expect(preview.validation.teams.A!.outgoing).toBe(0);
    const cmd = { proposal: p, expectedVersion: preview.version, idempotencyKey: 'rights-move' };
    const rosterBefore = s.db.select().from(rosterSlot).all();
    s.sqlite.exec("CREATE TRIGGER reject_right_hold BEFORE INSERT ON cap_hold WHEN NEW.player_id='rookie-right' BEGIN SELECT RAISE(ABORT,'injected rights hold failure'); END");
    const before = contents(s);
    expect(() => commitTrade(s, cmd)).toThrow(/injected rights hold failure/);
    expect(contents(s)).toBe(before);
    s.sqlite.exec('DROP TRIGGER reject_right_hold');
    commitTrade(s, cmd); expect(commitTrade(s, cmd).applied).toBe(false);
    expect(s.db.select().from(rosterSlot).all()).toEqual(rosterBefore);
    expect(s.db.select().from(player).where(eq(player.personId, 'rookie-right')).get()!.draftTeamId).toBe('A');
    expect(s.db.select().from(capHold).where(eq(capHold.playerId, 'rookie-right')).get()).toMatchObject({ teamId: 'B', season: 2027, amount: 11_400_000 });
    const restored = track(openSaveDb(s.sqlite.serialize()));
    expect(tradeRightsInventory(restored).find(r => r.playerId === 'rookie-right')).toMatchObject({ owner: 'B', draftedBy: 'A', capHold: 11_400_000 });
    expect(s.db.select().from(tradeAsset).where(eq(tradeAsset.tradeId, 'trade-rights-move')).all()).toContainEqual(expect.objectContaining({ assetType: 'DRAFT_RIGHTS', refId: 'rookie-right' }));
    expect(validateTradeProposal(s, p).committable).toBe(false);
  });
  it('includes unsigned rookie holds even when the offseason proposal trades only cash', () => {
    const s = fixture();
    s.db.update(saveMeta).set({ currentDate: '2027-07-06' }).run();
    s.db.update(season).set({ phase: 'FREE_AGENCY_OPEN' }).run();
    insertFinancials(s, 2027, testRookieScale());
    const cash: Trade = { teams: ['A', 'B'], assets: [{ kind: 'CASH', from: 'A', to: 'B', amount: 1 }] };
    const before = validateTradeProposal(s, cash).validation.teams.A!.preSalary;
    s.db.insert(person).values({ id: 'held-rookie', firstName: 'Held', lastName: 'Rookie', nationality: [], kind: 'PLAYER' }).run();
    s.db.insert(player).values({ personId: 'held-rookie', positions: ['PG'], yos: 0, draftTeamId: 'A', draftYear: 2027, draftRound: 1, draftPick: 3, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
    s.db.update(draftPick).set({ resolvedPlayerId: 'held-rookie', resolvedPickNumber: 3 }).where(eq(draftPick.id, '2027-1-A')).run();
    const preview = validateTradeProposal(s, cash);
    // The unsigned first also replaces one offseason incomplete-roster charge.
    expect(preview.validation.teams.A!.preSalary - before).toBe(11_400_000 - financialsRowFor(2027, testRookieScale()).minSalaryByYos[0]!);
    expect(preview.blockers.some(b => b.code === 'SALARY_PROJECTION_UNSUPPORTED')).toBe(false);
    // A persisted hold must not count a second time alongside its derived equivalent.
    s.db.insert(capHold).values({ id: 'held-row', playerId: 'held-rookie', teamId: 'A', season: 2027, kind: 'FIRST_ROUND_PICK', amount: 11_400_000, renounced: false }).run();
    expect(validateTradeProposal(s, cash).validation.teams.A!.preSalary).toBe(preview.validation.teams.A!.preSalary);
  });
  it('permits a numbered unselected current-draft pick while still blocking its selected form', () => {
    const s = fixture(); s.db.update(saveMeta).set({ currentDate: '2027-06-24' }).run(); s.db.update(season).set({ phase: 'DRAFT' }).run();
    s.db.update(draftPick).set({ resolvedPickNumber: 3 }).where(eq(draftPick.id, '2027-1-A')).run();
    const p: Trade = { teams: ['A', 'B'], assets: [{ kind: 'PICK', pickId: '2027-1-A', from: 'A', to: 'B' }, { kind: 'PICK', pickId: '2028-2-B', from: 'B', to: 'A' }] };
    expect(validateTradeProposal(s, p).blockers.some(b => b.code === 'PICK_UNAVAILABLE')).toBe(false);
    s.db.update(draftPick).set({ resolvedPlayerId: 'a' }).where(eq(draftPick.id, '2027-1-A')).run();
    expect(validateTradeProposal(s, p).committable).toBe(false);
  });
  it('serves read-only persisted history, directed assets and ledger after replay and reopen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trade-history-')); dirs.push(dir);
    const path = join(dir, 'save.sqlite');
    const s = fixture(path);
    const app = Fastify(); registerTradeRoutes(app, s);
    const before = contents(s);
    expect((await app.inject('/api/transactions')).json()).toEqual({ ledger: [], trades: [], assets: [], playerNames: {} });
    expect(contents(s)).toBe(before);
    const cmd = command(s); commitTrade(s, cmd); commitTrade(s, cmd);
    const committed = contents(s);
    const response = await app.inject('/api/transactions');
    expect(response.statusCode).toBe(200);
    const history = response.json();
    expect(history.ledger).toHaveLength(2); expect(history.trades).toHaveLength(1); expect(history.assets).toHaveLength(4);
    expect(history.assets).toContainEqual(expect.objectContaining({ assetType: 'PLAYER', refId: 'a', fromTeamId: 'A', toTeamId: 'B' }));
    expect(history.ledger).toContainEqual(expect.objectContaining({ teamId: 'A', cashDelta: 100_000, salaryDelta: 0 }));
    expect(history.trades[0]).not.toHaveProperty('matchingPlan');
    expect(JSON.stringify(history)).not.toContain('requestHash');
    expect(contents(s)).toBe(committed);
    await app.close(); s.close();
    const reopened = track(openSaveDb(path));
    const app2 = Fastify(); registerTradeRoutes(app2, reopened);
    expect((await app2.inject('/api/transactions')).json()).toEqual(history);
    // Later live ownership is not used to reconstruct historical destinations.
    reopened.db.update(contract).set({ teamId: 'C' }).where(eq(contract.id, 'c-a')).run();
    expect((await app2.inject('/api/transactions')).json()).toEqual(history);
    await app2.close();
  });
  it('validates without any writes and returns shared CBA outcomes', () => {
    const s = fixture(); const before = contents(s);
    const changes = s.sqlite.prepare('SELECT total_changes() n').get();
    const v = validateTradeProposal(s, proposal());
    expect(v).toMatchObject({ committable: true, season: 2026, date: '2026-12-20', blockers: [], validation: { legal: true } });
    expect(v.validation.teams.B).toMatchObject({ path: 'MATCHING', hardCapAfter: 'APRON2', incoming: 10e6, outgoing: 10e6 });
    expect(contents(s)).toBe(before); expect(s.sqlite.prepare('SELECT total_changes() n').get()).toEqual(changes);
    expect(validateTradeProposal(s, proposal()).version).toBe(v.version);
  });

  it('commits rosters, live/future contract references, picks, cash, hard caps and append-only history together', () => {
    const s = fixture(); const cmd = command(s);
    expect(commitTrade(s, cmd)).toEqual({ tradeId: 'trade-one', applied: true });
    expect(s.db.select().from(contract).where(eq(contract.id, 'c-a')).get()?.teamId).toBe('B');
    expect(s.db.select().from(contractYear).where(eq(contractYear.id, 'y-a-2025')).get()?.teamId).toBe('A');
    for (const year of [2026, 2027]) expect(s.db.select().from(contractYear).where(eq(contractYear.id, `y-a-${year}`)).get()?.teamId).toBe('B');
    expect(s.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, 'a')).get()).toMatchObject({ teamId: 'B', since: '2026-12-20', twoWayActiveGames: 7 });
    expect(s.db.select().from(player).where(eq(player.personId, 'a')).get()).toMatchObject({ aggregationEligibleDate: '2027-02-20', birdClock: { teamId: 'B', seasons: 4 } });
    expect(s.db.select().from(roleAssignment).get()?.endedAt).toBe('2026-12-20');
    expect(s.db.select().from(rotationPlan).all().every(r => r.autoSubs)).toBe(true);
    expect(s.db.select().from(draftPick).where(eq(draftPick.id, '2028-2-A')).get()?.currentOwnerId).toBe('B');
    expect(s.db.select().from(teamFinanceSeason).where(eq(teamFinanceSeason.teamId, 'A')).get()).toMatchObject({ cashReceivedInTrades: 100_000, operatingProfit: 100_000 });
    expect(s.db.select().from(teamFinanceSeason).where(eq(teamFinanceSeason.teamId, 'B')).get()).toMatchObject({ cashSentInTrades: 100_000, operatingProfit: -100_000 });
    expect(s.db.select().from(teamSeasonSnapshot).where(eq(teamSeasonSnapshot.teamId, 'B')).get()?.hardCapLevel).toBe('APRON2');
    const ledger = s.db.select().from(transactionLedger).all();
    expect(ledger).toHaveLength(2); expect(ledger.map(l => l.cashDelta).sort()).toEqual([-100_000, 100_000]);
    expect(ledger[0]).toMatchObject({ tradeId: 'trade-one', date: '2026-12-20', playerIds: ['a', 'b'], pickIds: ['2028-2-A'] });
    expect(JSON.parse(ledger[0]!.notes!)).toContainEqual({ kind: 'PLAYER', playerId: 'a', from: 'A', to: 'B' });
    expect(s.db.select().from(tradeAsset).all()).toHaveLength(4);
    expect(s.db.select().from(saveMeta).get()?.settings).toMatchObject({ unrelated: { keep: true }, pickSource: { version: 1 } });
    const committed = contents(s);
    expect(commitTrade(s, cmd)).toEqual({ tradeId: 'trade-one', applied: false });
    expect(contents(s)).toBe(committed);
    rejected(() => commitTrade(s, { ...cmd, proposal: { ...proposal(), consents: ['a'] } }), 409, 'IDEMPOTENCY_CONFLICT');
    rejected(() => commitTrade(s, { ...cmd, idempotencyKey: 'another' }), 409, 'STALE_TRADE');
    expect(contents(s)).toBe(committed);
  });

  it.each([false, true])('keeps a validated trade usable across a playtime heartbeat (existing namespace: %s)', async existing => {
    const s = fixture();
    if (existing) {
      const meta = s.db.select().from(saveMeta).get()!;
      s.db.update(saveMeta).set({ settings: { ...meta.settings, franchise: { displayName: 'Clock test', playtimeMs: 0, lastPlayedAt: '2026-01-01T00:00:00Z' } } }).run();
    }
    const app = Fastify(); registerTradeRoutes(app, s);
    try {
      const preview = await app.inject({ method: 'POST', url: '/api/trades/validate', payload: proposal() });
      expect(preview.statusCode).toBe(200);
      expect(preview.json().committable).toBe(true);
      const meta = s.db.select().from(saveMeta).get()!;
      s.db.update(saveMeta).set({ settings: { ...meta.settings, franchise: { ...(meta.settings.franchise as object ?? {}), playtimeMs: 60000, lastPlayedAt: '2026-01-01T00:01:00Z' } } }).run();
      const result = await app.inject({ method: 'POST', url: '/api/trades/commit', payload: { proposal: proposal(), expectedVersion: preview.json().version, idempotencyKey: 'heartbeat' } });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json()).toEqual({ applied: true, tradeId: 'trade-heartbeat' });
    } finally { await app.close(); }
  });

  it('still invalidates a trade when other franchise settings change', () => {
    const s = fixture(), cmd = command(s);
    const meta = s.db.select().from(saveMeta).get()!;
    s.db.update(saveMeta).set({ settings: { ...meta.settings, franchise: { futureAuthority: 'changed', playtimeMs: 60000 } } }).run();
    const before = contents(s);
    rejected(() => commitTrade(s, cmd), 409, 'STALE_TRADE');
    expect(contents(s)).toBe(before);
  });

  it.each(['ownership', 'salary', 'cash', 'exception', 'hardCap', 'date', 'financials', 'roster'])('rejects stale %s state without writes', changed => {
    const s = fixture(); const cmd = command(s);
    switch (changed) {
      case 'ownership': s.db.update(draftPick).set({ currentOwnerId: 'C' }).where(eq(draftPick.id, '2028-2-A')).run(); break;
      case 'salary': salary(s, 'a', 11e6); break;
      case 'cash': s.db.insert(teamFinanceSeason).values({ teamId: 'A', season: 2026, revenueTotal: 0, expenseTotal: 0, operatingProfit: 0, taxPaid: 0, isRepeater: false, taxpayerHistory: [], cashSentInTrades: 1, cashReceivedInTrades: 0 }).run(); break;
      case 'exception': s.db.insert(capException).values({ id: 'tpe', teamId: 'A', type: 'TPE_STANDARD', season: 2026, originalAmount: 10, remainingAmount: 10, createdDate: '2026-12-01', expiryDate: '2027-12-01', hardCapOnUse: 'NONE', usedBy: [] }).run(); break;
      case 'hardCap': s.db.insert(teamSeasonSnapshot).values({ id: 'snap', teamId: 'A', season: 2026, hardCapLevel: 'APRON1', usedRoomThisSeason: false, isRepeater: false, apron2Above: false }).run(); break;
      case 'date': s.db.update(saveMeta).set({ currentDate: '2026-12-21' }).run(); break;
      case 'financials': s.db.update(leagueFinancials).set({ cashLimit: 1 }).run(); break;
      case 'roster': s.db.update(rosterSlot).set({ teamId: 'C' }).where(eq(rosterSlot.playerId, 'a')).run(); break;
    }
    const before = contents(s); rejected(() => commitTrade(s, cmd), 409, 'STALE_TRADE'); expect(contents(s)).toBe(before);
  });

  it.each(['not-owner', 'salary-match', 'apron', 'consent', 'window', 'cash-limit', 'roster', 'frozen', 'selected', 'kicker', 'conditional', 'reacquire'])('rejects %s and preserves every table', reason => {
    const s = fixture();
    switch (reason) {
      case 'not-owner': s.db.update(draftPick).set({ currentOwnerId: 'C' }).where(eq(draftPick.id, '2028-2-A')).run(); break;
      case 'salary-match': salary(s, 'a', 40e6); salary(s, 'b', 1e6); break;
      case 'apron': salary(s, 'b-ballast', 230e6); break;
      case 'consent': s.db.update(player).set({ noTradeClause: true }).where(eq(player.personId, 'a')).run(); break;
      case 'window': s.db.update(season).set({ phase: 'PLAYOFFS' }).run(); break;
      case 'cash-limit': s.db.update(leagueFinancials).set({ cashLimit: 1 }).run(); break;
      case 'roster': for (let i = 0; i < 14; i++) addPlayer(s, `extra-${i}`, 'B', 1); break;
      case 'frozen': s.db.update(draftPick).set({ frozenPermanent: true }).where(eq(draftPick.id, '2028-2-A')).run(); break;
      case 'selected': s.db.update(draftPick).set({ resolvedPlayerId: 'a' }).where(eq(draftPick.id, '2028-2-A')).run(); break;
      case 'kicker': s.db.update(contract).set({ tradeKickerPct: .15 }).where(eq(contract.id, 'c-a')).run(); break;
      case 'conditional': s.db.update(draftPick).set({ chainParentId: '2027-2-A' }).where(eq(draftPick.id, '2028-2-A')).run(); break;
      case 'reacquire': s.db.update(player).set({ reacquireBlocks: [{ teamId: 'B', until: '2027-07-01' }] }).where(eq(player.personId, 'a')).run(); break;
    }
    const before = contents(s); const p = validateTradeProposal(s, proposal()); expect(p.committable).toBe(false);
    rejected(() => commitTrade(s, { proposal: proposal(), expectedVersion: p.version, idempotencyKey: reason }), 422, 'TRADE_REJECTED');
    expect(contents(s)).toBe(before);
  });

  it('an unrelated frozen pick in another team\'s swap pool does not block a legal trade or change validation', () => {
    const r1: Trade = { teams: ['A', 'B'], assets: [...proposal().assets.filter(a => a.kind !== 'PICK'), { kind: 'PICK', pickId: '2029-1-A', from: 'A', to: 'B' }] };
    const plain = fixture();
    const baseline = { legal: validateTradeProposal(plain, proposal()), r1: validateTradeProposal(plain, r1) };
    const s = fixture();
    // C holds a swap with B over their 2030 firsts; C's pick is frozen by the B8 lifecycle.
    s.db.update(draftPick).set({ frozenTriggerSeason: 2022 }).where(eq(draftPick.id, '2030-1-C')).run();
    s.db.insert(swapRight).values({ id: 'c-b-2030', holderTeamId: 'C', counterpartyTeamId: 'B', draftYear: 2030, round: 1, kind: 'FAVORABLE', pool: ['2030-1-C', '2030-1-B'] }).run();
    const legal = validateTradeProposal(s, proposal());
    expect(legal).toMatchObject({ committable: true, blockers: [], validation: { legal: true } });
    expect(legal.validation).toEqual(baseline.legal.validation);
    // Stepien/swap validation of a first-round trade is unchanged by the unrelated pool (the service's
    // separate future-swap evidence blocker is pre-existing and not a validation result).
    const first = validateTradeProposal(s, r1);
    expect(first.validation).toEqual(baseline.r1.validation);
    expect(first.validation.violations.map(v => v.code)).not.toContain('FROZEN_PICK');
    expect(commitTrade(s, command(s))).toEqual({ tradeId: 'trade-one', applied: true });
  });

  it('a trade moving a pick out of a pool that holds a frozen pick reports FROZEN_PICK for that pool pick', () => {
    const s = fixture();
    s.db.update(draftPick).set({ frozenTriggerSeason: 2022 }).where(eq(draftPick.id, '2030-1-C')).run();
    s.db.insert(swapRight).values({ id: 'c-b-2030', holderTeamId: 'C', counterpartyTeamId: 'B', draftYear: 2030, round: 1, kind: 'FAVORABLE', pool: ['2030-1-C', '2030-1-B'] }).run();
    const p: Trade = { teams: ['A', 'B'], assets: [...proposal().assets.filter(a => a.kind !== 'PICK'), { kind: 'PICK', pickId: '2030-1-B', from: 'B', to: 'A' }] };
    const v = validateTradeProposal(s, p);
    expect(v.committable).toBe(false);
    expect(v.validation.violations).toContainEqual(expect.objectContaining({ code: 'FROZEN_PICK', assetId: '2030-1-C' }));
  });

  it.each(['noTradeClause', 'implicitVetoUntil'] as const)('rejects caller assertions for %s; signing eligibility stays authoritative', field => {
    const s = fixture();
    s.db.update(player).set(field === 'noTradeClause' ? { noTradeClause: true } : { implicitVetoUntil: '2027-07-01' }).where(eq(player.personId, 'a')).run();
    expect(validateTradeProposal(s, proposal()).validation.violations.map(v => v.code)).toContain('PLAYER_CONSENT_REQUIRED');
    const p = { ...proposal(), consents: ['a'] };
    const before = contents(s);
    expect(validateTradeProposal(s, p)).toMatchObject({ committable: false, blockers: expect.arrayContaining([expect.objectContaining({ code: 'CONSENT_AUTHORITY_UNAVAILABLE' })]) });
    expect(validateTradeProposal(s, p).validation.violations.map(v => v.code)).toContain('PLAYER_CONSENT_REQUIRED');
    rejected(() => commitTrade(s, command(s, p)), 422, 'TRADE_REJECTED');
    expect(contents(s)).toBe(before);
    s.db.update(player).set({ tradeEligibleDate: '2027-01-15' }).where(eq(player.personId, 'a')).run();
    expect(validateTradeProposal(s, p).validation.violations.map(v => v.code)).toContain('NEWLY_SIGNED_RESTRICTION');
  });

  it.each([1, 2])('blocks round-%s pick transfers without portable source evidence, but permits player/cash legs', async round => {
    const s = fixture();
    s.db.update(saveMeta).set({ settings: {} }).run();
    const p: Trade = { teams: ['A', 'B'], assets: [{ kind: 'PICK', pickId: `2028-${round}-A`, from: 'A', to: 'B' }] };
    const before = contents(s);
    const preview = validateTradeProposal(s, p);
    expect(preview).toMatchObject({ committable: false, blockers: expect.arrayContaining([expect.objectContaining({ code: 'PICK_SOURCE_REQUIRED' })]) });
    const app = Fastify(); registerTradeRoutes(app, s);
    const response = await app.inject({ method: 'POST', url: '/api/trades/commit', payload: command(s, p) });
    expect(response.statusCode).toBe(422); expect(response.json().blockers).toContainEqual(expect.objectContaining({ code: 'PICK_SOURCE_REQUIRED' }));
    expect(contents(s)).toBe(before); await app.close();
    expect(validateTradeProposal(s, { ...proposal(), assets: proposal().assets.filter(a => a.kind !== 'PICK') }).committable).toBe(true);
  });

  it('rejects outsider and unmanaged commands through validation and HTTP without writes', async () => {
    const s = fixture(); addPlayer(s, 'c', 'C', 10e6);
    setMarketTag(s, { kind: 'PLAYER', assetId: 'a', status: 'UNTOUCHABLE' }); addPlayer(s, 'c-ballast', 'C', 170e6);
    const p: Trade = { teams: ['B', 'C'], assets: [{ kind: 'PLAYER', playerId: 'b', from: 'B', to: 'C' }, { kind: 'PLAYER', playerId: 'c', from: 'C', to: 'B' }] };
    const app = Fastify(); registerTradeRoutes(app, s);
    for (const managed of ['A', null]) {
      s.db.update(saveMeta).set({ userTeamId: managed }).run();
      const before = contents(s);
      expect(validateTradeProposal(s, p)).toMatchObject({ committable: false, blockers: expect.arrayContaining([expect.objectContaining({ code: 'TRADE_AUTHORITY_REQUIRED' })]) });
      const response = await app.inject({ method: 'POST', url: '/api/trades/commit', payload: command(s, p) });
      expect(response.statusCode).toBe(422); expect(response.json().blockers).toContainEqual(expect.objectContaining({ code: 'TRADE_AUTHORITY_REQUIRED' }));
      expect(contents(s)).toBe(before);
    }
    s.db.update(saveMeta).set({ userTeamId: 'A' }).run();
    const bystander = { ...p, teams: ['A', 'B', 'C'] };
    expect(validateTradeProposal(s, bystander).blockers).toContainEqual(expect.objectContaining({ code: 'TRADE_AUTHORITY_REQUIRED' }));
    expect((await app.inject({ method: 'POST', url: '/api/trades/commit', payload: command(s, bystander) })).statusCode).toBe(422);
    await app.close();
  });

  it('HTTP refuses NTC consent assertions even with a legal salary match', async () => {
    const s = fixture(); s.db.update(player).set({ noTradeClause: true }).where(eq(player.personId, 'a')).run();
    const app = Fastify(); registerTradeRoutes(app, s); const p = { ...proposal(), consents: ['a'] };
    const before = contents(s);
    const response = await app.inject({ method: 'POST', url: '/api/trades/commit', payload: command(s, p) });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ code: 'TRADE_REJECTED', blockers: expect.arrayContaining([expect.objectContaining({ code: 'CONSENT_AUTHORITY_UNAVAILABLE' })]) });
    expect(contents(s)).toBe(before); await app.close();
  });

  it('atomically routes three-team execution and replays its receipt', () => {
    const s = fixture(); addPlayer(s, 'c', 'C', 10e6);
    setMarketTag(s, { kind: 'PLAYER', assetId: 'a', status: 'UNTOUCHABLE' });
    s.db.insert(teamFinanceSeason).values({ teamId: 'B', season: 2026, revenueTotal: 200, expenseTotal: 100, operatingProfit: 100,
      taxPaid: 50, isRepeater: true, taxpayerHistory: [true], cashSentInTrades: 100, cashReceivedInTrades: 200 }).run();
    s.db.insert(teamSeasonSnapshot).values({ id: 'old-snapshot', teamId: 'B', season: 2026, hardCapLevel: 'APRON1',
      usedRoomThisSeason: false, isRepeater: true, apron2Above: false, taxBill: 123 }).run();
    const p: Trade = { teams: ['A', 'B', 'C'], assets: [
      { kind: 'PLAYER', playerId: 'a', from: 'A', to: 'C' }, { kind: 'PLAYER', playerId: 'c', from: 'C', to: 'B' },
      { kind: 'PLAYER', playerId: 'b', from: 'B', to: 'A' }, { kind: 'CASH', amount: 1000, from: 'B', to: 'C' },
    ] };
    const preview = validateTradeProposal(s, p);
    expect(preview.committable).toBe(true);
    const cmd = { proposal: p, expectedVersion: preview.version, idempotencyKey: 'multi' };
    expect(commitTrade(s, cmd)).toEqual({ tradeId: 'trade-multi', applied: true });
    expect(tradeMarketView(s).tags).toEqual([]);
    for (const [id, teamId] of [['a', 'C'], ['b', 'A'], ['c', 'B']])
      expect(s.db.select().from(contract).all().find(c => c.playerId === id)?.teamId).toBe(teamId);
    const after = contents(s);
    expect(commitTrade(s, cmd)).toEqual({ tradeId: 'trade-multi', applied: false });
    expect(contents(s)).toBe(after);
  });

  it('detects a player going away and back even when its original roster and contract owner return', () => {
    const s = fixture(); const old = command(s);
    commitTrade(s, old);
    const back: Trade = { teams: ['A', 'B'], assets: [
      { kind: 'PLAYER', playerId: 'a', from: 'B', to: 'A' }, { kind: 'PLAYER', playerId: 'b', from: 'A', to: 'B' },
    ] };
    commitTrade(s, command(s, back, 'back'));
    expect(s.db.select().from(contract).where(eq(contract.id, 'c-a')).get()?.teamId).toBe('A');
    const before = contents(s); rejected(() => commitTrade(s, { ...old, idempotencyKey: 'aba' }), 409, 'STALE_TRADE');
    expect(contents(s)).toBe(before);
  });

  it('uses the new cap year before rollover, transfers future years and rejects unsupported offseason book changes', () => {
    const s = fixture();
    s.db.update(saveMeta).set({ currentDate: '2027-07-10', settings: { ...s.db.select().from(saveMeta).get()!.settings, offseason: { financials: { 2027: financialsRowFor(2027, []) } } } }).run();
    s.db.update(season).set({ phase: 'FREE_AGENCY_OPEN' }).run();
    const p = proposal(); expect(validateTradeProposal(s, p)).toMatchObject({ committable: true, season: 2027 });
    commitTrade(s, command(s, p));
    expect(s.db.select().from(contractYear).where(eq(contractYear.id, 'y-a-2026')).get()?.teamId).toBe('A');
    expect(s.db.select().from(contractYear).where(eq(contractYear.id, 'y-a-2027')).get()?.teamId).toBe('B');
    expect(s.db.select().from(teamFinanceSeason).all().every(f => f.season === 2027)).toBe(true);
    const unequal: Trade = { teams: ['A', 'B'], assets: [{ kind: 'PLAYER', playerId: 'a', from: 'B', to: 'A' }] };
    expect(validateTradeProposal(s, unequal).blockers.map(b => b.code)).toContain('SALARY_PROJECTION_UNSUPPORTED');
  });

  it.each(['terminated', 'declined', 'mismatch', 'special'])('blocks a %s contract instead of assigning stale or unsupported salary', reason => {
    const s = fixture();
    if (reason === 'terminated') s.db.update(contract).set({ terminatedDate: '2026-12-19' }).where(eq(contract.id, 'c-a')).run();
    if (reason === 'declined') s.db.update(contractYear).set({ optionExercised: false }).where(eq(contractYear.id, 'y-a-2026')).run();
    if (reason === 'mismatch') s.db.update(contractYear).set({ teamId: 'C' }).where(eq(contractYear.id, 'y-a-2027')).run();
    if (reason === 'special') s.db.update(contract).set({ poisonPillActive: true }).where(eq(contract.id, 'c-a')).run();
    const before = contents(s); const v = validateTradeProposal(s, proposal()); expect(v.committable).toBe(false);
    rejected(() => commitTrade(s, { proposal: proposal(), expectedVersion: v.version, idempotencyKey: reason }), 422, 'TRADE_REJECTED');
    expect(contents(s)).toBe(before);
  });

  it('treats prototype-looking IDs as unknown assets and parties', () => {
    const s = fixture();
    const p: Trade = { teams: ['A', 'toString'], assets: [{ kind: 'PLAYER', playerId: '__proto__', from: 'A', to: 'toString' }] };
    expect(validateTradeProposal(s, p)).toMatchObject({ committable: false, validation: { legal: false } });
  });

  it('records a permitted waived kicker without inventing bonus inputs', () => {
    const s = fixture(); s.db.update(contract).set({ tradeKickerPct: .15, tradeKickerWaived: true }).where(eq(contract.id, 'c-a')).run();
    expect(validateTradeProposal(s, proposal()).committable).toBe(true); expect(commitTrade(s, command(s)).applied).toBe(true);
  });

  it('uses full future inventory for Stepien and rejects consecutive first-round disposals', () => {
    const s = fixture();
    const p: Trade = { teams: ['A', 'B'], assets: [2027, 2028].map(y => ({ kind: 'PICK', pickId: `${y}-1-A`, from: 'A', to: 'B' })) };
    expect(validateTradeProposal(s, p).validation.violations.map(v => v.code)).toContain('STEPIEN_VIOLATION');
    expect(validateTradeProposal(s, { ...p, assets: p.assets.slice(0, 1) }).committable).toBe(true);
  });

  it('creates and consumes TPEs using the validator matching plan and persists future salary unchanged', () => {
    const s = fixture(); salary(s, 'a', 20e6); salary(s, 'a-ballast', 180e6); salary(s, 'b', 1e6);
    s.db.insert(capException).values({ id: 'incoming-tpe', teamId: 'B', type: 'TPE_STANDARD', season: 2026, originalAmount: 25e6,
      remainingAmount: 25e6, createdDate: '2026-12-01', expiryDate: '2027-12-01', hardCapOnUse: 'NONE', usedBy: [] }).run();
    const cmd = command(s); const v = validateTradeProposal(s, cmd.proposal);
    expect(v).toMatchObject({ committable: true, validation: { teams: { A: { tpeCreated: 19e6 }, B: { path: 'TPE', usedTpeId: 'incoming-tpe' } } } });
    commitTrade(s, cmd);
    expect(s.db.select().from(capException).where(eq(capException.id, 'incoming-tpe')).get()).toMatchObject({ remainingAmount: 5e6, usedBy: ['c-a'] });
    expect(s.db.select().from(capException).where(eq(capException.id, 'trade-one-tpe-A')).get()).toMatchObject({ originalAmount: 19e6, sourceTradeId: 'trade-one', expiryDate: '2027-12-20', type: 'TPE_STANDARD' });
    expect(s.db.select().from(trade).get()?.createdTpeIds).toEqual(['trade-one-tpe-A']);
    expect(s.db.select().from(transactionLedger).where(eq(transactionLedger.teamId, 'B')).get()?.exceptionUsed).toBe('TPE_STANDARD');
  });

  it.each(['expired', 'future', 'prior-apron'])('does not use a %s TPE', kind => {
    const s = fixture(); salary(s, 'a', 20e6); salary(s, 'b', 1e6);
    if (kind === 'prior-apron') salary(s, 'b-ballast', 205e6);
    s.db.insert(capException).values({ id: 'bad-tpe', teamId: 'B', type: 'TPE_STANDARD', season: kind === 'prior-apron' ? 2025 : 2026,
      originalAmount: 25e6, remainingAmount: 25e6, createdDate: kind === 'future' ? '2026-12-21' : '2025-12-01',
      expiryDate: kind === 'expired' ? '2026-12-19' : '2027-12-01', hardCapOnUse: 'NONE', usedBy: [] }).run();
    expect(validateTradeProposal(s, proposal()).committable).toBe(false);
  });

  it.each([
    ['trade', 'INSERT'], ['trade_asset', 'INSERT'], ['contract', 'UPDATE'], ['contract_year', 'UPDATE'],
    ['roster_slot', 'UPDATE'], ['player', 'UPDATE'], ['role_assignment', 'UPDATE'], ['draft_pick', 'UPDATE'],
    ['cap_hold', 'UPDATE'], ['team_finance_season', 'INSERT'], ['cap_exception', 'INSERT'], ['cap_exception', 'UPDATE'],
    ['team_season_snapshot', 'INSERT'], ['team_season_snapshot', 'UPDATE'], ['team_finance_season', 'UPDATE'],
    ['rotation_plan', 'UPDATE'], ['transaction_ledger', 'INSERT'],
  ])('rolls everything back on an injected %s %s failure, then permits the same request', (table, operation) => {
    const s = fixture(); salary(s, 'a', 20e6); salary(s, 'a-ballast', 180e6); salary(s, 'b', 1e6);
    s.db.insert(capHold).values({ id: 'pick-hold', teamId: 'A', pickId: '2028-2-A', kind: 'FIRST_ROUND_PICK', amount: 0, season: 2026, renounced: false }).run();
    s.db.insert(capException).values({ id: 'incoming-tpe', teamId: 'B', type: 'TPE_STANDARD', season: 2026, originalAmount: 25e6,
      remainingAmount: 25e6, createdDate: '2026-12-01', expiryDate: '2027-12-01', hardCapOnUse: 'NONE', usedBy: [] }).run();
    if (table === 'team_season_snapshot' && operation === 'UPDATE') s.db.insert(teamSeasonSnapshot).values({ id: 'prior-snapshot', teamId: 'B', season: 2026,
      hardCapLevel: 'NONE', usedRoomThisSeason: false, isRepeater: false, apron2Above: false }).run();
    if (table === 'team_finance_season' && operation === 'UPDATE') s.db.insert(teamFinanceSeason).values({ teamId: 'B', season: 2026,
      revenueTotal: 0, expenseTotal: 0, operatingProfit: 0, taxPaid: 0, isRepeater: false, taxpayerHistory: [], cashSentInTrades: 0, cashReceivedInTrades: 0 }).run();
    const cmd = command(s); expect(validateTradeProposal(s, cmd.proposal).committable).toBe(true);
    const before = contents(s);
    // Failing on the final team's ledger row proves rollback even after earlier ledger writes.
    s.sqlite.exec(`CREATE TRIGGER fail_write AFTER ${operation} ON ${table} ${table === 'transaction_ledger' ? "WHEN NEW.team_id = 'B'" : ''} BEGIN SELECT RAISE(ABORT, 'injected write failure'); END`);
    expect(() => commitTrade(s, cmd)).toThrow('injected write failure');
    expect(contents(s)).toBe(before); expect(s.sqlite.inTransaction).toBe(false);
    s.sqlite.exec('DROP TRIGGER fail_write');
    expect(commitTrade(s, cmd).applied).toBe(true);
  });

  it('rejects malformed and duplicate assets at the boundary', () => {
    const s = fixture(); const before = contents(s);
    for (const raw of [null, {}, { ...proposal(), teams: ['A', 'A'] }, { ...proposal(), assets: [{ kind: 'CASH', amount: -1, from: 'A', to: 'B' }] },
      { ...proposal(), assets: [{ kind: 'SWAP', refId: 'x', from: 'A', to: 'B' }] }]) rejected(() => validateTradeProposal(s, raw), 400, 'INVALID_PROPOSAL');
    rejected(() => validateTradeProposal(s, { ...proposal(), assets: [proposal().assets[0], proposal().assets[0]] }), 400, 'DUPLICATE_ASSET');
    rejected(() => commitTrade(s, { proposal: proposal() }), 400, 'INVALID_COMMAND'); expect(contents(s)).toBe(before);
  });

  it('preserves replay receipts after reopen and rejects competing writers and stale connections', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-trade-')); dirs.push(dir); const path = join(dir, 'save.sqlite');
    const s = fixture(path); const second = track(openSaveDb(path)); const cmd = command(s);
    second.sqlite.pragma('busy_timeout = 1');
    s.sqlite.exec('BEGIN IMMEDIATE');
    rejected(() => commitTrade(second, cmd), 409, 'SAVE_BUSY'); s.sqlite.exec('ROLLBACK');
    expect(commitTrade(s, cmd).applied).toBe(true);
    expect(commitTrade(second, cmd).applied).toBe(false);
    rejected(() => commitTrade(second, { ...cmd, idempotencyKey: 'competitor' }), 409, 'STALE_TRADE');
    s.close(); second.close(); const reopened = track(openSaveDb(path)); const before = contents(reopened);
    expect(commitTrade(reopened, cmd).applied).toBe(false); expect(contents(reopened)).toBe(before);
  });

  it('exposes distinct validation and commit routes with typed errors and replay behavior', async () => {
    const s = fixture(); const app = Fastify(); registerTradeRoutes(app, s);
    try {
      const before = contents(s);
      const preview = await app.inject({ method: 'POST', url: '/api/trades/validate', payload: proposal() });
      expect(preview.statusCode).toBe(200); expect(contents(s)).toBe(before);
      const cmd = { proposal: proposal(), expectedVersion: preview.json().version, idempotencyKey: 'route' };
      const r = await app.inject({ method: 'POST', url: '/api/trades/commit', payload: cmd });
      expect(r.statusCode).toBe(200); expect(r.json()).toEqual({ applied: true, tradeId: 'trade-route' });
      expect((await app.inject({ method: 'POST', url: '/api/trades/commit', payload: cmd })).json().applied).toBe(false);
      const stale = await app.inject({ method: 'POST', url: '/api/trades/commit', payload: { ...cmd, idempotencyKey: 'stale' } });
      expect(stale.statusCode).toBe(409); expect(stale.json().code).toBe('STALE_TRADE');
      const p: Trade = { teams: ['A', 'B'], assets: [{ kind: 'PLAYER', playerId: 'a', from: 'A', to: 'B' }] };
      const invalid = await app.inject({ method: 'POST', url: '/api/trades/validate', payload: p });
      const rejected = await app.inject({ method: 'POST', url: '/api/trades/commit', payload: { proposal: p, expectedVersion: invalid.json().version, idempotencyKey: 'invalid' } });
      expect(rejected.statusCode).toBe(422); expect(rejected.json().validation.violations.map((v: { code: string }) => v.code)).toContain('NOT_OWNER');
      expect((await app.inject({ method: 'POST', url: '/api/trades/validate', payload: {} })).statusCode).toBe(400);
    } finally { await app.close(); }
  });
});
