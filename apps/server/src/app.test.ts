import { existsSync, readFileSync } from 'node:fs';
import { LEAGUE_FINANCIALS_2026 } from '@nba/cba';
import type { LeagueFile } from '@nba/league-import';
import { afterAll, describe, expect, it } from 'vitest';
import type { CapSheetDto, LeagueDto, PlayerDto, TeamPicksDto, TeamRosterDto, TeamSummaryDto } from './api/types.js';
import { buildApp } from './app.js';
import { DEFAULT_LEAGUE } from './paths.js';
import { createSaveFromLeague } from './save/newSave.js';
import { SaveReader, ageOn } from './save/readModel.js';

describe('ageOn', () => {
  it('counts whole years, birthday-exact', () => {
    expect(ageOn('2000-11-02', '2026-11-01')).toBe(25);
    expect(ageOn('2000-11-01', '2026-11-01')).toBe(26);
    expect(ageOn(null, '2026-11-01')).toBeNull();
  });
});

const hasLeague = existsSync(DEFAULT_LEAGUE);

describe.skipIf(!hasLeague)('M1 read-only API (real 2026-27 league file)', () => {
  const league = hasLeague ? (JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile) : (undefined as never);
  const save = hasLeague ? createSaveFromLeague(':memory:', league, { name: 'api-test', saveSeed: 1, userTeamId: 'BOS' }) : (undefined as never);
  const app = hasLeague ? buildApp(save) : (undefined as never);
  afterAll(async () => {
    await app?.close();
    save?.close();
  });
  const get = async <T>(url: string) => {
    const r = await app.inject({ method: 'GET', url });
    return { status: r.statusCode, body: r.json() as T };
  };

  it('financials survive the round trip through SQLite exactly', () => {
    expect(new SaveReader(save).financials(2026)).toEqual(LEAGUE_FINANCIALS_2026);
  });

  it('GET /api/league', async () => {
    const { status, body } = await get<LeagueDto>('/api/league');
    expect(status).toBe(200);
    expect(body).toMatchObject({ season: 2026, userTeamId: 'BOS', phase: 'REGULAR_SEASON_PRE_DEADLINE' });
    expect(body.financials.cap).toBe(164_961_000);
    expect(body.keyDates.tradeDeadline).toMatch(/^2027-02-/);
  });

  it('GET /api/teams payrolls match the import validation', async () => {
    const { body } = await get<TeamSummaryDto[]>('/api/teams');
    expect(body).toHaveLength(30);
    for (const v of league.validation) {
      expect(body.find((t) => t.id === v.teamId)!.payroll, v.teamId).toBe(v.computed + v.derivedSalary);
    }
    // BBRef's Nov 1 snapshot lists 16 standard deals for LAC and LAL (one likely already released);
    // roster legality is enforced by the transaction layer, not by the seed import.
    expect(body.every((t) => t.rosterCount >= 12 && t.rosterCount <= 16)).toBe(true);
  });

  it('GET /api/teams/:id/roster', async () => {
    const { status, body } = await get<TeamRosterDto>('/api/teams/bos/roster');
    expect(status).toBe(200);
    expect(body.team.id).toBe('BOS');
    expect(body.players.length).toBeGreaterThanOrEqual(14);
    // Sorted by cap hit, descending.
    const hits = body.players.map((p) => p.capHit);
    expect([...hits].sort((a, b) => b - a)).toEqual(hits);
    expect((await get('/api/teams/XXX/roster')).status).toBe(404);
  });

  it('GET /api/teams/:id/cap-sheet totals are cba team salary', async () => {
    const { body } = await get<CapSheetDto>('/api/teams/BOS/cap-sheet');
    const teams = (await get<TeamSummaryDto[]>('/api/teams')).body;
    expect(body.totals[2026]).toBe(teams.find((t) => t.id === 'BOS')!.payroll);
    expect(body.summary.salary).toBe(body.totals[2026]);
    expect(body.seasons).toEqual([2026, 2027, 2028, 2029, 2030]);
    expect(body.exceptions.some((e) => e.type === 'MINIMUM')).toBe(true);
    // Rows + dead money add up to the total (two-ways excluded).
    const rowSum = body.rows.filter((r) => r.contractType !== 'TWO_WAY').reduce((s, r) => s + (r.hits[2026] ?? 0), 0);
    const deadSum = body.deadMoney.filter((d) => d.season === 2026).reduce((s, d) => s + d.amount, 0);
    expect(rowSum + deadSum).toBe(body.totals[2026]);
  });

  it.skip('GET /api/teams/:id/picks normalizes IDs and preserves league ownership', async () => {
    const { status, body: phoenix } = await get<TeamPicksDto>('/api/teams/phx/picks');
    expect(status).toBe(200);
    expect(phoenix.teamId).toBe('PHX');
    expect(phoenix.owedAway).toEqual(expect.arrayContaining([
      expect.objectContaining({ draftYear: 2027, round: 1, originalOwnerId: 'PHX', currentOwnerId: 'HOU' }),
    ]));
    expect((await get('/api/teams/XXX/picks')).status).toBe(404);

    const teams = (await get<TeamSummaryDto[]>('/api/teams')).body;
    const sheets = await Promise.all(teams.map(async (t) => (await get<TeamPicksDto>(`/api/teams/${t.id}/picks`)).body));
    const owned = sheets.flatMap((s) => s.owned);
    expect(owned).toHaveLength(420);
    expect(new Set(owned.map((p) => p.id)).size).toBe(420);
    for (const sheet of sheets) {
      expect(sheet.owned.every((p) => p.currentOwnerId === sheet.teamId)).toBe(true);
      expect(sheet.owedAway).toEqual(owned.filter((p) => p.originalOwnerId === sheet.teamId && p.currentOwnerId !== sheet.teamId)
        .sort((a, b) => a.draftYear - b.draftYear || a.round - b.round));
      expect(sheet.owned.filter((p) => p.originalOwnerId === sheet.teamId).length + sheet.owedAway.length).toBe(14);
    }
  });

  it('GET /api/players/:id', async () => {
    const id = league.players.find((p) => p.attributes && p.teamId)!.id;
    const { status, body } = await get<PlayerDto>(`/api/players/${id}`);
    expect(status).toBe(200);
    expect(body.attributes.length).toBeGreaterThan(30);
    expect(body.contract?.years.length).toBeGreaterThan(0);
    expect((await get('/api/players/nobody01')).status).toBe(404);
  });
});
