import { readNamespace } from './namespaceStore.js';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LeagueFile } from '@nba/league-import';
import { contract, contractYear, deadMoney, leagueCalendar, person, player, playerAttributes, rosterSlot, saveMeta, season, staff, team } from '@nba/schema';
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';
import { overallRating, type Attributes } from '@nba/engine';
import { and, eq, ne, sql } from 'drizzle-orm';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { afterAll, describe, expect, it } from 'vitest';
import { createSaveFromLeague } from './newSave.js';
import { buildTeamSnapshot } from './exhibition.js';
import { SaveReader } from './readModel.js';
import { capturePublicStats, type PublicStatsSource } from './publicStats.js';
import { commitTrade, validateTradeProposal } from '../transactions/tradeService.js';
import type { Trade } from '@nba/cba';

// The league file is generated (gitignored) by `npm run import -w @nba/league-import`.
const LEAGUE_PATH = join(import.meta.dirname, '../../../../data/league-2026-27.json');
const hasLeague = existsSync(LEAGUE_PATH);

describe.skipIf(!hasLeague)('createSaveFromLeague (real 2026-27 league file)', () => {
  const league = hasLeague ? (JSON.parse(readFileSync(LEAGUE_PATH, 'utf8')) as LeagueFile) : (undefined as never);
  const h = hasLeague ? createSaveFromLeague(':memory:', league, { name: 'test', saveSeed: 42, userTeamId: 'BOS' }) : (undefined as never);
  afterAll(() => h?.close());
  const count = (t: SQLiteTable) => h.db.select({ n: sql<number>`count(*)` }).from(t).get()!.n;

  it('inserts every team, player, contract and dead-money row', () => {
    expect(count(team)).toBe(30);
    expect(count(player)).toBeGreaterThanOrEqual(league.players.length);
    const playerPeople = h.db.select({ n: sql<number>`count(*)` }).from(person).where(eq(person.kind, 'PLAYER')).get()!.n;
    const staffPeople = h.db.select({ n: sql<number>`count(*)` }).from(person).where(eq(person.kind, 'STAFF')).get()!.n;
    expect(playerPeople).toBe(count(player));
    expect(staffPeople).toBe(count(staff));
    expect(staffPeople).toBe(30 * 6 + 16 + 6); // 4 former heads, 12 generated candidates, 6 sourced assistants.
    expect(count(person)).toBe(playerPeople + staffPeople);
    expect(count(deadMoney)).toBe(league.deadMoney.length);
    expect(count(rosterSlot)).toBe(league.players.filter((p) => p.teamId).length);
  });

  it('records save meta, the current phase and the calendar', () => {
    const meta = h.db.select().from(saveMeta).get()!;
    expect(meta.currentDate).toBe(league.meta.asOf);
    expect(meta.userTeamId).toBe('BOS');
    expect(h.db.select().from(season).get()!.phase).toBe('REGULAR_SEASON_PRE_DEADLINE');
    expect(h.db.select().from(leagueCalendar).get()!.phaseRanges.length).toBeGreaterThan(8);
  });

  it('per-team cap hits reproduce the import payroll check', () => {
    const s = league.meta.season;
    for (const v of league.validation) {
      const salary = h.db
        .select({ n: sql<number>`coalesce(sum(${contractYear.capHit}), 0)` })
        .from(contractYear)
        .innerJoin(contract, eq(contract.id, contractYear.contractId))
        // Two-way salaries don't count toward team salary (CBA Art. II §2(a)(1)).
        .where(and(eq(contractYear.teamId, v.teamId), eq(contractYear.season, s), ne(contract.type, 'TWO_WAY')))
        .get()!.n;
      const dead = h.db
        .select({ n: sql<number>`coalesce(sum(${deadMoney.amount}), 0)` })
        .from(deadMoney)
        .where(and(eq(deadMoney.teamId, v.teamId), eq(deadMoney.season, s)))
        .get()!.n;
      expect(salary + dead, v.teamId).toBe(v.computed + v.derivedSalary);
    }
  });

  it('assigns archetypes to rated players', () => {
    const rated = h.db.select({ n: sql<number>`count(*)` }).from(player).where(sql`${player.archetypePrimary} is not null`).get()!.n;
    expect(rated).toBeGreaterThan(300);
  });

  it('persists the League 2K source overall and uses an offset that remains live as attributes change', () => {
    const sourcePlayer = league.players.find((p) => h.db.select({ teamId: rosterSlot.teamId }).from(rosterSlot).where(eq(rosterSlot.playerId, p.id)).get())!;
    const seededLeague: LeagueFile = {
      ...league,
      meta: {
        ...league.meta,
        nba2k27: {
          provider: 'NBA_2K27', adapterVersion: 'nba2k27-v1', gameProfileId: 'nba2k27-v1', sourceSha256: 'a'.repeat(64),
          sourceRetrievedAt: '2026-11-06T00:00:00.000Z', sourceReportedTotal: 656,
          sourceRostered: 522, matched: 518, exact: 513, reviewedAlias: 5,
          unmatchedSource: 4, ambiguousSource: 0, unmatchedLeaguePlayerIds: [],
          teamMismatchCount: 0, unknownSourceTeamCount: 0, sourceOverallMissing: 0,
          mappedAttributes: ATTRIBUTE_KEYS.slice(0, 30), fallbackAttributes: [],
        },
      },
      players: league.players.map((p) => p.id === sourcePlayer.id ? { ...p, sourceOverall: 90, ratingsProvider: 'NBA_2K27' as const } : p),
    };
    const seeded = createSaveFromLeague(':memory:', seededLeague, { name: 'League 2K source OVR', saveSeed: 41, userTeamId: 'BOS' });
    try {
      const saved = seeded.db.select().from(player).where(eq(player.personId, sourcePlayer.id)).get()!;
      expect(saved.sourceOverall).toBe(90);
      expect(buildTeamSnapshot(seeded, 'BOS').gameProfileId).toBe('nba2k27-v1');
      const attrs = seeded.db.select().from(playerAttributes).where(eq(playerAttributes.playerId, sourcePlayer.id)).all();
      const current = Object.fromEntries(ATTRIBUTE_KEYS.map((key) => [key, attrs.find((a) => a.attrKey === key)?.current ?? 50])) as Attributes;
      expect(saved.overallOffset).toBe(90 - overallRating(current));
      expect(new SaveReader(seeded).ratings([sourcePlayer.id]).get(sourcePlayer.id)?.overall).toBe(90);
      const teamId = seeded.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, sourcePlayer.id)).get()!.teamId;
      const rosterPlayer = () => new SaveReader(seeded).roster(teamId)!.players.find((p) => p.id === sourcePlayer.id)!;
      expect(rosterPlayer()).toMatchObject({ overall: 90, overallChange: 0 });

      seeded.db.update(playerAttributes).set({ current: 1 }).where(eq(playerAttributes.playerId, sourcePlayer.id)).run();
      const developed = Object.fromEntries(ATTRIBUTE_KEYS.map((key) => [key, 1])) as Attributes;
      expect(new SaveReader(seeded).ratings([sourcePlayer.id]).get(sourcePlayer.id)?.overall)
        .toBe(Math.max(0, Math.min(99, overallRating(developed) + saved.overallOffset!)));
      expect(new SaveReader(seeded).ratings([sourcePlayer.id]).get(sourcePlayer.id)?.overall).not.toBe(90);
      const row = rosterPlayer();
      expect(row.overallChange).toBe(row.overall! - 90);
      seeded.sqlite.prepare("DELETE FROM save_namespace WHERE key = 'seasonOpeningRatings'").run();
      expect(rosterPlayer().overallChange).toBe(row.overallChange);
      expect((seeded.db.select().from(saveMeta).get()!.settings as { ratingsSource: { provider: string } }).ratingsSource.provider).toBe('NBA_2K27');
    } finally {
      seeded.close();
    }
  });

  it.skip('seeds real prior-season evidence and accepts a real-data exchange without debug writes', () => {
    const source = readNamespace(h, 'publicStatsSource') as PublicStatsSource;
    expect(source).toEqual(capturePublicStats(league));
    expect(Object.values(source.players).filter(p => typeof p.advanced?.bpm === 'number').length).toBe(443 + 49); // 49 sourced unsigned veterans carry their own 2025-26 stat lines
    const disposable = createSaveFromLeague(':memory:', league, { name: 'Real-data acceptance', saveSeed: 42, userTeamId: 'BOS' });
    try {
      const proposal: Trade = { teams: ['BOS', 'POR'], assets: [
        { kind: 'PLAYER', playerId: 'garzalu01', from: 'BOS', to: 'POR' },
        { kind: 'PLAYER', playerId: 'pottemi01', from: 'POR', to: 'BOS' },
      ] };
      const v = validateTradeProposal(disposable, proposal);
      expect(v.blockers).toEqual([]);
      expect(v.validation).toMatchObject({ legal: true });
      expect(v).toMatchObject({ committable: true, acceptance: { accepted: true } });
      expect(commitTrade(disposable, { proposal, expectedVersion: v.version, idempotencyKey: 'real-prior-stats' })).toMatchObject({ applied: true });
      expect(disposable.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, 'garzalu01')).get()!.teamId).toBe('POR');
    } finally { disposable.close(); }
  });
});
