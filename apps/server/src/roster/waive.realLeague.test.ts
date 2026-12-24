import { existsSync, readFileSync } from 'node:fs';
import { buildLeagueCalendar } from '@nba/cba';
import type { LeagueFile } from '@nba/league-import';
import { contract, contractYear, rosterSlot } from '@nba/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import type { CapSheetDto, LeagueDto, TeamRosterDto, TeamWaiveOptionsDto, WaivePreviewDto, WaiveResultDto } from '../api/types.js';
import { buildApp } from '../app.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { proratedEarned } from './waive.js';

const hasLeague = existsSync(DEFAULT_LEAGUE);
const USER = 'LAL';

/** In-season round trip on the real 2026-27 league (work-queue Item 8). LAL opens with 16 standard deals. */
describe.skipIf(!hasLeague)('user waive in season (real league)', { timeout: 120_000 }, () => {
  const league = hasLeague ? (JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile) : (undefined as never);
  const save = hasLeague ? createSaveFromLeague(':memory:', league, { name: 'waive-test', saveSeed: 7, userTeamId: USER }) : (undefined as never);
  const app = hasLeague ? buildApp(save) : (undefined as never);
  afterAll(async () => { await app?.close(); save?.close(); });
  const get = async <T>(url: string) => (await app.inject({ method: 'GET', url })).json() as T;
  const standard = async () => (await get<TeamRosterDto>(`/api/teams/${USER}/roster`)).players.filter(p => p.slotType === 'STANDARD').length;

  it.skip('waives a guaranteed multi-year player: the cap sheet carries the dead money and the roster becomes legal', async () => {
    const lg = await get<LeagueDto>('/api/league');
    expect(lg.phase).toMatch(/^REGULAR_SEASON/);
    expect(await standard()).toBe(16);
    const options = await get<TeamWaiveOptionsDto>(`/api/teams/${USER}/waive-options`);
    expect(options.isUserTeam).toBe(true);
    // The cheapest fully guaranteed, option-free deal that runs past this season.
    const multi = save.db.select({ c: contract, y: contractYear }).from(contract).innerJoin(contractYear, eq(contractYear.contractId, contract.id))
      .where(and(eq(contract.teamId, USER), isNull(contract.terminatedDate))).all();
    const target = options.players.filter(p => p.waivable && p.contractId)
      .map(p => ({ id: p.contractId!, years: multi.filter(r => r.c.id === p.contractId).map(r => r.y) }))
      .filter(t => t.years.some(y => y.season === 2027) && t.years.every(y => y.guaranteeType === 'FULL' && y.optionType === 'NONE'))
      .sort((a, b) => a.years[0]!.baseSalary - b.years[0]!.baseSalary || a.id.localeCompare(b.id))[0]!;
    expect(target).toBeDefined();

    const before = await get<CapSheetDto>(`/api/teams/${USER}/cap-sheet`);
    const preview = await get<WaivePreviewDto>(`/api/contracts/${target.id}/waive-preview`);
    const remaining = target.years.filter(y => y.season >= 2026).sort((a, b) => a.season - b.season);
    expect(preview.capYear).toBe(2026);
    expect(preview.deadMoney).toEqual(remaining.map(y => ({ season: y.season, amount: y.baseSalary, stretched: false })));
    expect(preview.roster).toMatchObject({ season: 2026, standardBefore: 16, standardAfter: 15, standardMax: 15 });

    const res = await app.inject({ method: 'POST', url: `/api/contracts/${target.id}/waive`, payload: {} });
    expect(res.statusCode).toBe(200);
    expect((res.json() as WaiveResultDto).deadMoney).toEqual(preview.deadMoney);
    expect(await standard()).toBe(15);

    const after = await get<CapSheetDto>(`/api/teams/${USER}/cap-sheet`);
    const playerId = res.json().playerId as string;
    expect(after.deadMoney.filter(d => d.playerId === playerId).map(d => [d.season, d.amount])).toEqual(remaining.map(y => [y.season, y.baseSalary]));
    // Guaranteed money: every season's team salary is unchanged (the hit moved from the contract to dead money).
    for (const yr of before.seasons) expect(after.totals[yr], `${yr}`).toBe(before.totals[yr]);
    const replay = await app.inject({ method: 'POST', url: `/api/contracts/${target.id}/waive`, payload: {} });
    expect(replay.statusCode).toBe(409);
  });

  it('a non-guaranteed deal waived before Jan 7 books the salary earned through waiver clearance', async () => {
    const lg = await get<LeagueDto>('/api/league');
    const slot = save.db.select().from(rosterSlot).where(and(eq(rosterSlot.teamId, USER), eq(rosterSlot.slotType, 'STANDARD'))).all().sort((a, b) => a.playerId.localeCompare(b.playerId))[0]!;
    const c = save.db.select().from(contract).where(and(eq(contract.playerId, slot.playerId), isNull(contract.terminatedDate))).get()!;
    const y = save.db.select().from(contractYear).where(and(eq(contractYear.contractId, c.id), eq(contractYear.season, 2026))).get()!;
    // Stand-in for a non-guaranteed deal (written directly: the import's LAL deals are all guaranteed).
    save.db.update(contractYear).set({ guaranteeType: 'NONE', guaranteeAmount: 0 }).where(eq(contractYear.contractId, c.id)).run();
    const earned = proratedEarned(y.baseSalary, lg.currentDate, buildLeagueCalendar(2026));
    expect(earned).toBeGreaterThan(0);
    expect(earned).toBeLessThan(y.baseSalary);
    const preview = await get<WaivePreviewDto>(`/api/contracts/${c.id}/waive-preview`);
    expect(preview.years[0]).toMatchObject({ season: 2026, owed: earned, basis: 'PRORATED_EARNED' });
    const before = await get<CapSheetDto>(`/api/teams/${USER}/cap-sheet`);
    expect((await app.inject({ method: 'POST', url: `/api/contracts/${c.id}/waive`, payload: {} })).statusCode).toBe(200);
    const after = await get<CapSheetDto>(`/api/teams/${USER}/cap-sheet`);
    expect(after.deadMoney.filter(d => d.playerId === c.playerId)).toEqual([expect.objectContaining({ season: 2026, amount: earned })]);
    expect(before.totals[2026]! - after.totals[2026]!).toBe(y.capHit - earned);
  });
});
