import { existsSync, readFileSync } from 'node:fs';
import type { LeagueFile } from '@nba/league-import';
import {
  activeListChoice, contract, contractYear, deadMoney, freeAgent, game, gameClock, gameRosterCommit, rosterSlot, saveMeta, transactionLedger,
  twoWayConversion, type SaveHandle,
} from '@nba/schema';
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { liveSessionManager } from '../season/liveSession.js';
import { requireActiveListLeague } from '../season/activeListsTestGate.js';
import type { ActiveListDto } from './activeListService.js';
import type { ConversionPreviewDto, ConversionResultDto } from './twoWayConversion.js';

const hasLeague = existsSync(DEFAULT_LEAGUE);
requireActiveListLeague(hasLeague);

describe.skipIf(!hasLeague)('Task 4A routes: active lists and unilateral two-way conversion', { timeout: 90_000 }, () => {
  const league = hasLeague ? (JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile) : (undefined as never);
  const saves: SaveHandle[] = [];
  const apps: ReturnType<typeof buildApp>[] = [];
  const make = (seed: number) => {
    const s = createSaveFromLeague(':memory:', league, { name: `r-${seed}`, saveSeed: seed, userTeamId: 'BOS' });
    const app = buildApp(s);
    saves.push(s);
    apps.push(app);
    return { s, app };
  };
  afterEach(() => liveSessionManager.clearAll());
  afterAll(async () => {
    for (const a of apps) await a.close();
    for (const s of saves) s.close();
  });
  const next = (s: SaveHandle) => s.db.select().from(game)
    .where(and(eq(game.status, 'SCHEDULED'), or(eq(game.homeTeamId, 'BOS'), eq(game.awayTeamId, 'BOS')))).orderBy(game.date).get()!;
  const TABLES = ['active_list_choice', 'game_roster_commit', 'game_roster_member', 'contract', 'contract_year', 'transaction_ledger', 'two_way_conversion', 'game_clock'] as const;
  const tableCounts = (s: SaveHandle) => Object.fromEntries(TABLES.map((t) => [t, (s.sqlite.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as { n: number }).n])) as Record<(typeof TABLES)[number], number>;

  describe('active list', () => {
    const { s, app } = hasLeague ? make(51) : ({} as never);
    const url = (gameId: string, q = 'teamId=BOS') => `/api/games/${gameId}/active-list?${q}`;

    it('GET is read-only and returns versioned staff proposals for both sides; only the owner may edit', async () => {
      const g = next(s);
      const before = tableCounts(s);
      const mine = await app.inject({ method: 'GET', url: url(g.id) });
      expect(mine.statusCode).toBe(200);
      const dto = mine.json() as ActiveListDto;
      expect(dto).toMatchObject({ teamId: 'BOS', purpose: 'REGULAR_SEASON', lifecycle: 'PRE_TIPOFF', isUserTeam: true, editable: true, selection: 'STAFF', committable: true });
      expect(dto.expectedVersion).toMatch(/^[0-9a-f]{64}$/);
      expect(dto.activeIds.length).toBeLessThanOrEqual(dto.limits.max);
      expect(dto.designations.length).toBeGreaterThanOrEqual(dto.activeIds.length);
      const opp = g.homeTeamId === 'BOS' ? g.awayTeamId : g.homeTeamId;
      const theirs = (await app.inject({ method: 'GET', url: url(g.id, `teamId=${opp}`) })).json() as ActiveListDto;
      expect(theirs).toMatchObject({ isUserTeam: false, editable: false });
      expect(tableCounts(s)).toEqual(before);
    });

    it('GET validates its inputs: 400 unknown/missing fields, 404 missing game or team not in game', async () => {
      const g = next(s);
      expect((await app.inject({ method: 'GET', url: url(g.id, 'teamId=BOS&x=1') })).statusCode).toBe(400);
      expect((await app.inject({ method: 'GET', url: url(g.id, '') })).statusCode).toBe(400);
      expect((await app.inject({ method: 'GET', url: url('nope-game') })).json()).toMatchObject({ statusCode: 404, code: 'GAME_NOT_FOUND' });
      const other = s.db.select().from(game).where(and(sql`${game.homeTeamId} != 'BOS'`, sql`${game.awayTeamId} != 'BOS'`)).get()!;
      expect((await app.inject({ method: 'GET', url: url(other.id) })).json()).toMatchObject({ statusCode: 404, code: 'TEAM_NOT_IN_GAME' });
    });

    it('PUT enforces the status/code contract, persists the choice (no charges) and is idempotent', async () => {
      const g = next(s);
      const get = async () => (await app.inject({ method: 'GET', url: url(g.id) })).json() as ActiveListDto;
      const put = (payload: unknown) => app.inject({ method: 'PUT', url: `/api/games/${g.id}/active-list`, payload: payload as object });
      const cur = await get();
      const ids = cur.activeIds.slice(0, 13);
      const body = { teamId: 'BOS', activePlayerIds: ids, expectedVersion: cur.expectedVersion, idempotencyKey: 'put-key-0001' };
      expect((await put({ ...body, years: 2 })).statusCode).toBe(400);
      expect((await put({ ...body, expectedVersion: 'abc' })).statusCode).toBe(400);
      const opp = g.homeTeamId === 'BOS' ? g.awayTeamId : g.homeTeamId;
      expect((await put({ ...body, teamId: opp })).json()).toMatchObject({ statusCode: 403, code: 'NOT_USER_TEAM' });
      expect((await put({ ...body, expectedVersion: '0'.repeat(64) })).json()).toMatchObject({ statusCode: 409, code: 'STALE_VERSION' });
      const all = cur.designations.map((d) => d.playerId);
      if (all.length >= 16) expect((await put({ ...body, activePlayerIds: all.slice(0, 16), idempotencyKey: 'put-key-0002' })).json()).toMatchObject({ statusCode: 422, code: 'ACTIVE_LIMIT' });
      expect((await put({ ...body, activePlayerIds: ids.slice(0, 10), idempotencyKey: 'put-key-0003' })).json()).toMatchObject({ statusCode: 422, code: 'ACTIVE_MINIMUM' });
      const before = tableCounts(s);
      const ok = await put(body);
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toMatchObject({ selection: 'USER', activeIds: expect.arrayContaining(ids) });
      expect(tableCounts(s)).toEqual({ ...before, active_list_choice: before.active_list_choice + 1 });
      const replay = await put(body);
      expect(replay.statusCode).toBe(200);
      expect((replay.json() as ActiveListDto).expectedVersion).toBe((ok.json() as ActiveListDto).expectedVersion);
      expect((await put({ ...body, activePlayerIds: ids.slice(0, 12) })).json()).toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_CONFLICT' });
      expect(tableCounts(s)).toEqual({ ...before, active_list_choice: before.active_list_choice + 1 });

      // The saved choice is the list the game is played with.
      const r = await app.inject({ method: 'POST', url: '/api/advance', payload: { mode: 'next-game' } });
      expect(r.statusCode).toBe(200);
      const receipt = s.db.select().from(gameRosterCommit).where(and(eq(gameRosterCommit.gameId, g.id), eq(gameRosterCommit.teamId, 'BOS'))).get()!;
      expect(receipt.selection).toBe('USER');
      expect([...receipt.activeIds].sort()).toEqual([...ids].sort());
      // Final game: refused as started.
      const fin = (await app.inject({ method: 'GET', url: url(g.id) })).json() as ActiveListDto;
      expect(fin).toMatchObject({ lifecycle: 'FINAL', editable: false });
      expect((await put({ ...body, expectedVersion: fin.expectedVersion, idempotencyKey: 'put-key-0004' })).json()).toMatchObject({ statusCode: 409, code: 'GAME_STARTED' });
    });

    it('PUT is refused while the game is being played live', async () => {
      const g = next(s);
      while (s.db.select().from(saveMeta).get()!.currentDate < g.date) await app.inject({ method: 'POST', url: '/api/advance', payload: { mode: 'day' } });
      const cur = (await app.inject({ method: 'GET', url: url(g.id) })).json() as ActiveListDto;
      liveSessionManager.startSession(s, g.id);
      const res = await app.inject({ method: 'PUT', url: `/api/games/${g.id}/active-list`, payload: { teamId: 'BOS', activePlayerIds: cur.activeIds, expectedVersion: cur.expectedVersion, idempotencyKey: 'live-key-001' } });
      expect(res.json()).toMatchObject({ statusCode: 409, code: 'LIVE_GAME_ACTIVE' });
      expect(s.db.select().from(activeListChoice).where(eq(activeListChoice.gameId, g.id)).get()).toBeUndefined();
    });
  });

  describe('unilateral two-way conversion', () => {
    const { s, app } = hasLeague ? make(52) : ({} as never);
    const twoWayOf = (teamId: string) => s.db.select().from(contract).where(and(eq(contract.teamId, teamId), eq(contract.type, 'TWO_WAY'), isNull(contract.terminatedDate))).orderBy(contract.id).get()!;
    const preview = async (id: string) => app.inject({ method: 'GET', url: `/api/contracts/${id}/two-way-conversion-preview` });
    const post = (id: string, payload: unknown) => app.inject({ method: 'POST', url: `/api/contracts/${id}/two-way-conversion`, payload: payload as object });
    const openStandardPlace = () => {
      // Fixture: free one standard place so the roster rule does not mask the behaviors under test.
      const std = s.db.select().from(contract).where(and(eq(contract.teamId, 'BOS'), sql`${contract.type} != 'TWO_WAY'`, isNull(contract.terminatedDate))).orderBy(contract.id).all().at(-1)!;
      s.db.update(contract).set({ terminatedDate: s.db.select().from(saveMeta).get()!.currentDate }).where(eq(contract.id, std.id)).run();
      s.db.delete(rosterSlot).where(eq(rosterSlot.playerId, std.playerId)).run();
    };

    it('preview is read-only, retains the original term and offers no negotiated terms; authority and missing subjects are refused', async () => {
      const tw = twoWayOf('BOS');
      const before = tableCounts(s);
      const res = await preview(tw.id);
      expect(res.statusCode).toBe(200);
      const p = res.json() as ConversionPreviewDto;
      expect(p).toMatchObject({ mode: 'UNILATERAL', negotiatedWorkflowAvailable: true, teamId: 'BOS' });
      expect(p.quote.years.map((y) => y.season)).toEqual(p.originalTerm.map((y) => y.season));
      expect(p.deadline).toMatchObject({ lifecycle: 'PRE_TIPOFF', clockSource: 'SIMULATED_SCHEDULE' });
      expect(p.expectedVersion).toMatch(/^[0-9a-f]{64}$/);
      expect(tableCounts(s)).toEqual(before);
      expect((await preview(twoWayOf('NYK').id)).json()).toMatchObject({ statusCode: 403, code: 'NOT_USER_CONTRACT' });
      expect((await preview('missing-contract')).json()).toMatchObject({ statusCode: 404, code: 'CONTRACT_NOT_FOUND' });
    });

    it('a full standard roster refuses; malformed commands are 400; a stale version is 409', async () => {
      const tw = twoWayOf('BOS');
      const p = (await preview(tw.id)).json() as ConversionPreviewDto;
      const cmd = { contractId: tw.id, expectedVersion: p.expectedVersion, idempotencyKey: 'conv-key-0001', mode: 'UNILATERAL' };
      expect((await post(tw.id, { ...cmd, years: 2 })).statusCode).toBe(400);
      expect((await post(tw.id, { ...cmd, salary: 1 })).statusCode).toBe(400);
      expect((await post(tw.id, { ...cmd, mode: 'NEGOTIATED' })).statusCode).toBe(400);
      expect((await post(tw.id, { ...cmd, contractId: 'other' })).statusCode).toBe(400);
      expect((await post(tw.id, { ...cmd, expectedVersion: '1'.repeat(64) })).json()).toMatchObject({ statusCode: 409, code: 'STALE_VERSION' });
      if (p.quote.roster.standardBefore >= 15) expect((await post(tw.id, cmd)).json()).toMatchObject({ statusCode: 422, code: 'STANDARD_ROSTER_FULL' });
    });

    it('converts once: successor STANDARD minimum, predecessor superseded, no waiver/FA/dead-money artifacts; replay and conflicts', async () => {
      openStandardPlace();
      const tw = twoWayOf('BOS');
      const p = (await preview(tw.id)).json() as ConversionPreviewDto;
      expect(p.quote.ok).toBe(true);
      expect(p.payroll.teamSalaryAfter - p.payroll.teamSalaryBefore).toBe(p.quote.capHitDelta);
      const usageBefore = s.sqlite.prepare('SELECT COALESCE(SUM(player_charge),0) n FROM game_roster_member WHERE player_id = ?').get(tw.playerId);
      // Imported history (e.g. a prior team's dead money for this player) may exist; conversion must add none.
      const deadBefore = s.db.select().from(deadMoney).where(eq(deadMoney.playerId, tw.playerId)).all();
      const faBefore = s.db.select().from(freeAgent).where(eq(freeAgent.playerId, tw.playerId)).all();
      const cmd = { contractId: tw.id, expectedVersion: p.expectedVersion, idempotencyKey: 'conv-key-0100', mode: 'UNILATERAL' };
      // 4A5: a saved (pre-tipoff) list for BOS is cleared by the conversion in the same transaction.
      const upcoming = next(s);
      s.db.insert(activeListChoice).values({ gameId: upcoming.id, teamId: 'BOS', activeIds: [tw.playerId], planHash: 'fixture', idempotencyKey: 'fixture-k', requestHash: 'h', savedOn: p.date }).run();
      const res = await post(tw.id, cmd);
      expect(res.statusCode).toBe(200);
      const out = res.json() as ConversionResultDto;
      expect(out).toMatchObject({ applied: true, predecessorContractId: tw.id, roster: { standardAfter: p.quote.roster.standardBefore + 1 } });
      const succ = s.db.select().from(contract).where(eq(contract.id, out.contractId)).get()!;
      expect(succ).toMatchObject({ type: 'MINIMUM', mechanism: 'MINIMUM', playerId: tw.playerId, teamId: 'BOS', signedDate: p.date, terminatedDate: null });
      const years = s.db.select().from(contractYear).where(eq(contractYear.contractId, succ.id)).all();
      expect(years.map((y) => y.season).sort()).toEqual(p.originalTerm.map((y) => y.season));
      for (const y of years) expect(Number.isSafeInteger(y.baseSalary)).toBe(true);
      expect(s.db.select().from(contract).where(eq(contract.id, tw.id)).get()!.terminatedDate).toBe(p.date);
      expect(s.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, tw.playerId)).get()!.slotType).toBe('STANDARD');
      expect(s.db.select().from(activeListChoice).where(and(eq(activeListChoice.gameId, upcoming.id), eq(activeListChoice.teamId, 'BOS'))).get()).toBeUndefined();
      expect(s.db.select().from(deadMoney).where(eq(deadMoney.playerId, tw.playerId)).all()).toEqual(deadBefore);
      expect(s.db.select().from(freeAgent).where(eq(freeAgent.playerId, tw.playerId)).all()).toEqual(faBefore);
      expect(s.db.select().from(transactionLedger).where(eq(transactionLedger.id, out.ledgerId)).get()!.type).toBe('CONVERT_TWO_WAY');
      expect(s.db.select().from(transactionLedger).where(and(eq(transactionLedger.type, 'WAIVE'), sql`exists (select 1 from json_each(${transactionLedger.playerIds}) where value = ${tw.playerId})`)).all()).toEqual([]);
      // Two-way history is retained, not reset.
      expect(s.sqlite.prepare('SELECT COALESCE(SUM(player_charge),0) n FROM game_roster_member WHERE player_id = ?').get(tw.playerId)).toEqual(usageBefore);

      const after = tableCounts(s);
      const again = await post(tw.id, cmd);
      expect(again.statusCode).toBe(200);
      expect(again.json()).toEqual(out);
      expect(tableCounts(s)).toEqual(after);
      expect((await post(tw.id, { ...cmd, expectedVersion: '2'.repeat(64) })).json()).toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_CONFLICT' });
      expect((await post(tw.id, { ...cmd, idempotencyKey: 'conv-key-0101' })).json()).toMatchObject({ statusCode: 409, code: 'ALREADY_CONVERTED' });
      expect(() => s.sqlite.prepare('DELETE FROM two_way_conversion').run()).toThrow(/immutable/);
      expect(s.db.select().from(twoWayConversion).all()).toHaveLength(1);
    });

    it('the window closes at the final regular-season tipoff (live start included), and a live game locks conversion', async () => {
      openStandardPlace();
      const tw = twoWayOf('BOS');
      const last = s.db.select().from(game).where(and(eq(game.seasonType, 'REGULAR_SEASON'), or(eq(game.homeTeamId, 'BOS'), eq(game.awayTeamId, 'BOS')))).orderBy(sql`${game.date} desc`).get()!;
      const g = next(s);
      while (s.db.select().from(saveMeta).get()!.currentDate < g.date) await app.inject({ method: 'POST', url: '/api/advance', payload: { mode: 'day' } });
      const p0 = (await preview(tw.id)).json() as ConversionPreviewDto;
      liveSessionManager.startSession(s, g.id);
      expect((await post(tw.id, { contractId: tw.id, expectedVersion: p0.expectedVersion, idempotencyKey: 'conv-key-0200', mode: 'UNILATERAL' })).json()).toMatchObject({ statusCode: 409, code: 'LIVE_GAME_ACTIVE' });
      liveSessionManager.clearAll();
      s.db.insert(gameClock).values({ gameId: last.id, season: last.season, purpose: 'REGULAR_SEASON', scheduledStartAt: null, lifecycle: 'IN_PROGRESS', clockSource: 'SIMULATED_SCHEDULE', tipoffDate: last.date, finalDate: null })
        .onConflictDoUpdate({ target: gameClock.gameId, set: { lifecycle: 'IN_PROGRESS' } }).run();
      const p = (await preview(tw.id)).json() as ConversionPreviewDto;
      expect(p.quote.blockers.map((b) => b.code)).toContain('CONVERSION_WINDOW_CLOSED');
      expect((await post(tw.id, { contractId: tw.id, expectedVersion: p.expectedVersion, idempotencyKey: 'conv-key-0201', mode: 'UNILATERAL' })).json()).toMatchObject({ statusCode: 409, code: 'CONVERSION_WINDOW_CLOSED' });
    });
  });
});
