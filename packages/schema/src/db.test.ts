import { mkdtempSync, rmSync } from 'node:fs';
import Database from 'better-sqlite3';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asc, eq } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SCHEMA_VERSION,
  allTables,
  contract,
  contractYear,
  createSchemaSql,
  draftPick,
  migrate,
  openSaveDb,
  person,
  pickProtection,
  player,
  saveMeta,
  team,
  type SaveHandle,
} from './index.js';

const teamRow = (id: string, abbrev: string, conference: 'EAST' | 'WEST', division: 'ATLANTIC' | 'PACIFIC') => ({
  id,
  abbrev,
  city: abbrev,
  name: `${abbrev} Team`,
  conference,
  division,
  baeUsedSeasons: [],
  designatedPlayerSlotsUsed: 0,
});

describe('save database', () => {
  let h: SaveHandle;
  beforeEach(() => {
    h = openSaveDb(':memory:');
  });
  afterEach(() => h.close());

  it('creates every table and stamps user_version', () => {
    expect(h.sqlite.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(h.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    const names = (
      h.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    ).map((r) => r.name);
    const expected = allTables.map((t) => getTableConfig(t).name);
    expect(new Set(expected).size).toBe(expected.length);
    expect(names.sort()).toEqual([...expected].sort());
    // migrate is idempotent
    expect(migrate(h.sqlite)).toBe(SCHEMA_VERSION);
  });

  it('migrates v1 saves with null League 2K overall provenance and offset columns', () => {
    const sqlite = new Database(':memory:');
    try {
      sqlite.exec('CREATE TABLE player (person_id TEXT PRIMARY KEY); PRAGMA user_version = 1;');
      expect(migrate(sqlite)).toBe(SCHEMA_VERSION);
      const columns = sqlite.pragma('table_info(player)') as { name: string }[];
      expect(columns.map((c) => c.name)).toContain('source_overall');
      expect(columns.map((c) => c.name)).toContain('overall_offset');
    } finally {
      sqlite.close();
    }
  });

  it('migrates v2 saves to v3: apron history is copied only from saved ASSESSED tax seasons, never guessed', () => {
    h.db.insert(team).values([teamRow('BOS', 'BOS', 'EAST', 'ATLANTIC'), teamRow('LAL', 'LAL', 'WEST', 'PACIFIC')]).run();
    const lf = { tax: 100, apron1: 110, apron2: 120 };
    const assessed = (season: number, teams: Record<string, { salary: number; taxBill: number }>) => ({ status: 'ASSESSED', season, date: `${season + 1}-04-12`, teams });
    h.db.insert(saveMeta).values({ id: 'save', name: 'v2', saveSeed: 1, engineVersion: 'test', schemaVersion: 2, currentDate: '2029-07-01', dayIndex: 0,
      userTeamId: 'BOS', createdAt: '2026-10-01', settings: { offseason: {
        seasonTaxAssessments: {
          2026: assessed(2026, { BOS: { salary: 100, taxBill: 0 }, LAL: { salary: 101, taxBill: 2 }, GONE: { salary: 500, taxBill: 9 } }),
          2027: assessed(2027, { BOS: { salary: 110, taxBill: 9 }, LAL: { salary: 121, taxBill: 99 } }),
          2028: { status: 'UNAVAILABLE', season: 2028, date: '2029-04-12', teams: {} },
          2029: assessed(2029, { BOS: { salary: 999, taxBill: 9 } }), // no closing-books lines saved: skipped
        },
        seasonCloseBooks: { 2026: { financials: { lf } }, 2027: { financials: { lf } }, 2028: { financials: { lf } } },
      } } }).run();
    h.sqlite.exec('DROP TABLE team_apron_history; PRAGMA user_version = 2;');
    expect(migrate(h.sqlite)).toBe(SCHEMA_VERSION);
    const rows = h.sqlite.prepare('SELECT team_id, season, status, team_salary FROM team_apron_history ORDER BY season, team_id').all();
    expect(rows).toEqual([
      { team_id: 'BOS', season: 2026, status: 'NONE', team_salary: 100 },
      { team_id: 'LAL', season: 2026, status: 'TAX', team_salary: 101 },
      { team_id: 'BOS', season: 2027, status: 'TAX', team_salary: 110 }, // exactly at the First Apron
      { team_id: 'LAL', season: 2027, status: 'SECOND_APRON', team_salary: 121 },
    ]);
  });

  it('migrates a v2 save without saved tax seasons to an empty apron history', () => {
    h.sqlite.exec('DROP TABLE team_apron_history; PRAGMA user_version = 2;');
    expect(migrate(h.sqlite)).toBe(SCHEMA_VERSION);
    expect(h.sqlite.prepare('SELECT COUNT(*) AS n FROM team_apron_history').get()).toEqual({ n: 0 });
  });

  it('migrates a v3 save to v4: adds morale reasons and morale_event_log while retaining existing data', () => {
    h.sqlite.exec('DROP TABLE IF EXISTS morale_event_log; PRAGMA user_version = 3;');
    expect(migrate(h.sqlite)).toBe(SCHEMA_VERSION);
    const eventLogInfo = h.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'morale_event_log'").get();
    expect(eventLogInfo).toBeTruthy();
    const moraleCols = (h.sqlite.pragma('table_info("morale_state")') as { name: string }[]).map((c) => c.name);
    expect(moraleCols).toContain('reasons');
    const trCols = (h.sqlite.pragma('table_info("trade_request")') as { name: string }[]).map((c) => c.name);
    expect(trCols).toContain('reasons');
  });

  it('migrates real v3 morale columns without changing apron history or saved commitments, then reopens idempotently', () => {
    h.db.insert(team).values(teamRow('BOS', 'BOS', 'EAST', 'ATLANTIC')).run();
    h.db.insert(person).values({ id: 'p1', firstName: 'Jay', lastName: 'Example', nationality: ['USA'], kind: 'PLAYER' }).run();
    h.db.insert(player).values({ personId: 'p1', positions: ['SF'], yos: 5, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
    const settings = { offseason: { offerSheetProposals: { preserved: { status: 'SIGNED', sheetId: 'binding' } },
      frozenPickAssessments: { 2026: { version: 1, season: 2026, frozenPicks: [], penaltyPicks: [], unfrozenPicks: [] } } }, unrelated: { keep: true } };
    h.db.insert(saveMeta).values({ id: 'save', name: 'v3', saveSeed: 41, engineVersion: 'test', schemaVersion: 3,
      currentDate: '2027-07-07', dayIndex: 0, userTeamId: 'BOS', createdAt: '2026-10-01', settings }).run();
    // Remove the v4-only shape: an already-current table would not exercise ALTER or deduplication.
    h.sqlite.exec(`DROP TABLE morale_event_log;
      DROP INDEX morale_state_player_id_idx;
      ALTER TABLE morale_state DROP COLUMN reasons;
      ALTER TABLE trade_request DROP COLUMN reasons;
      INSERT INTO morale_state (id, player_id, date, morale, band, components) VALUES
        ('prior', 'p1', '2027-07-05', 60, 'CONTENT', '{}'),
        ('current', 'p1', '2027-07-06', 70, 'HAPPY', '{"WINNING":70}');
      INSERT INTO trade_request (id, player_id, team_id, stage, stage_entered_date, preferred_destinations, resolved)
        VALUES ('request', 'p1', 'BOS', 'PRIVATE_REQUEST', '2027-07-06', '["BOS"]', 0);
      INSERT INTO team_apron_history (team_id, season, status, team_salary, tax_line, apron1, apron2, measured_date)
        VALUES ('BOS', 2026, 'SECOND_APRON', 240000000, 200000000, 220000000, 230000000, '2027-04-12');
      PRAGMA user_version = 3;`);
    const apron = h.sqlite.prepare('SELECT * FROM team_apron_history').all();
    const dir = mkdtempSync(join(tmpdir(), 'nba-v3-world-'));
    const path = join(dir, 'save.sqlite');
    h.sqlite.prepare('VACUUM INTO ?').run(path);
    let disk: SaveHandle | undefined;
    try {
      disk = openSaveDb(path);
      expect(disk.sqlite.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
      expect(disk.sqlite.prepare('SELECT * FROM team_apron_history').all()).toEqual(apron);
      expect(disk.db.select().from(saveMeta).get()?.settings).toEqual(settings);
      expect(disk.sqlite.prepare('SELECT id, morale, components, reasons FROM morale_state').all())
        .toEqual([{ id: 'current', morale: 70, components: '{"WINNING":70}', reasons: null }]);
      expect(disk.sqlite.prepare('SELECT id, stage, reasons FROM trade_request').all())
        .toEqual([{ id: 'request', stage: 'PRIVATE_REQUEST', reasons: null }]);
      expect(() => disk!.sqlite.prepare("INSERT INTO morale_state (id, player_id, date, morale, band, components) VALUES ('duplicate', 'p1', '2027-07-07', 70, 'HAPPY', '{}')").run())
        .toThrow(/UNIQUE constraint failed/);
      expect(disk.sqlite.pragma('foreign_key_check')).toEqual([]);
      const after = disk.sqlite.serialize();
      disk.close(); disk = openSaveDb(path);
      expect(disk.sqlite.serialize()).toEqual(after);
    } finally { disk?.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('declares the §6.3 hot-path indexes', () => {
    const sql = createSchemaSql();
    expect(sql).toContain('ON "player_game_log" ("player_id", "season")');
    expect(sql).toContain('ON "shot_event" ("game_id")');
    expect(sql).toContain('ON "contract_year" ("season", "team_id")');
    expect(sql).toContain('ON "draft_pick" ("current_owner_id", "draft_year")');
    expect(sql).toContain('ON "transaction_ledger" ("season", "team_id")');
    expect(sql).toContain('ON "scouting_report" ("team_id", "subject_id")');
  });

  it('round-trips a team, player, contract with years, and a protected pick', () => {
    const { db } = h;
    db.insert(team)
      .values([teamRow('BOS', 'BOS', 'EAST', 'ATLANTIC'), teamRow('LAL', 'LAL', 'WEST', 'PACIFIC')])
      .run();
    db.insert(person)
      .values({
        id: 'p1',
        firstName: 'Jay',
        lastName: 'Example',
        birthDate: '1998-03-03',
        nationality: ['USA'],
        kind: 'PLAYER',
        dataQuality: { birthDate: 'REAL', birthplace: 'GENERATED' },
      })
      .run();
    db.insert(player)
      .values({
        personId: 'p1',
        positions: ['SF', 'PF'],
        archetypePrimary: 'THREE_AND_D_WING',
        yos: 8,
        draftYear: 2017,
        draftRound: 1,
        draftPick: 3,
        draftTeamId: 'BOS',
        birdClock: { teamId: 'BOS', seasons: 8, level: 'FULL_BIRD' },
        noTradeClause: false,
        injuryStatus: 'HEALTHY',
      })
      .run();
    db.insert(contract)
      .values({
        id: 'c1',
        playerId: 'p1',
        teamId: 'BOS',
        type: 'VETERAN_EXTENSION',
        mechanism: 'FULL_BIRD',
        signedDate: '2025-07-06',
        startSeason: 2026,
        tradeKickerPct: 0.15,
        tradeKickerWaived: false,
        isDesignated: true,
        conditionalMaxClause: false,
        poisonPillActive: false,
        over38Adjust: false,
        signedViaSignAndTrade: false,
        offerSheetArenasAveraging: false,
      })
      .run();
    const year = (season: number, salary: number, optionType: 'NONE' | 'PLAYER') => ({
      id: `c1-${season}`,
      contractId: 'c1',
      teamId: 'BOS',
      season,
      baseSalary: salary,
      capHit: salary,
      taxHit: salary,
      guaranteeType: 'FULL' as const,
      guaranteeAmount: salary,
      optionType,
      likelyBonus: 0,
      unlikelyBonus: 0,
      isReimbursedMin: false,
    });
    db.insert(contractYear)
      .values([year(2026, 54_126_450, 'NONE'), year(2027, 58_456_566, 'PLAYER')])
      .run();
    db.insert(draftPick)
      .values({
        id: 'pk-2028-1-LAL',
        draftYear: 2028,
        round: 1,
        originalOwnerId: 'LAL',
        currentOwnerId: 'BOS',
        frozenPermanent: false,
        penaltyMoveToEnd: false,
        extinguished: false,
      })
      .run();
    db.insert(pickProtection)
      .values({
        id: 'pp1',
        pickId: 'pk-2028-1-LAL',
        seq: 0,
        kind: 'TOP_N',
        rangeMin: 1,
        rangeMax: 4,
        year: 2028,
        fallback: 'ROLLOVER',
      })
      .run();

    const p = db.select().from(player).where(eq(player.personId, 'p1')).get();
    expect(p?.positions).toEqual(['SF', 'PF']);
    expect(p?.birdClock).toEqual({ teamId: 'BOS', seasons: 8, level: 'FULL_BIRD' });
    expect(p?.noTradeClause).toBe(false);
    const per = db.select().from(person).where(eq(person.id, 'p1')).get();
    expect(per?.dataQuality).toEqual({ birthDate: 'REAL', birthplace: 'GENERATED' });

    const c = db.select().from(contract).where(eq(contract.id, 'c1')).get();
    expect(c?.isDesignated).toBe(true);
    expect(c?.tradeKickerPct).toBeCloseTo(0.15);
    const years = db
      .select()
      .from(contractYear)
      .where(eq(contractYear.contractId, 'c1'))
      .orderBy(asc(contractYear.season))
      .all();
    expect(years.map((y) => [y.season, y.baseSalary, y.optionType])).toEqual([
      [2026, 54_126_450, 'NONE'],
      [2027, 58_456_566, 'PLAYER'],
    ]);
    expect(years[1]?.optionExercised).toBeNull();

    const pick = db.select().from(draftPick).where(eq(draftPick.currentOwnerId, 'BOS')).get();
    expect(pick?.originalOwnerId).toBe('LAL');
    const prot = db.select().from(pickProtection).where(eq(pickProtection.pickId, 'pk-2028-1-LAL')).all();
    expect(prot).toHaveLength(1);
    expect(prot[0]).toMatchObject({ kind: 'TOP_N', rangeMin: 1, rangeMax: 4, fallback: 'ROLLOVER' });

    // Cascade: deleting the pick removes its protections.
    db.delete(draftPick).where(eq(draftPick.id, 'pk-2028-1-LAL')).run();
    expect(db.select().from(pickProtection).all()).toHaveLength(0);
  });

  it('rejects orphan rows (PRAGMA foreign_keys=ON)', () => {
    expect(() =>
      h.db
        .insert(contractYear)
        .values({
          id: 'orphan',
          contractId: 'does-not-exist',
          teamId: 'NOPE',
          season: 2026,
          baseSalary: 1,
          capHit: 1,
          taxHit: 1,
          guaranteeType: 'FULL',
          guaranteeAmount: 1,
          optionType: 'NONE',
          likelyBonus: 0,
          unlikelyBonus: 0,
          isReimbursedMin: false,
        })
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/);
    expect(() =>
      h.db
        .insert(draftPick)
        .values({
          id: 'x',
          draftYear: 2030,
          round: 2,
          originalOwnerId: 'GHOST',
          currentOwnerId: 'GHOST',
          frozenPermanent: false,
          penaltyMoveToEnd: false,
          extinguished: false,
        })
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/);
  });

  it('rejects out-of-enum values via generated CHECK constraints', () => {
    expect(() =>
      h.sqlite
        .prepare(
          `INSERT INTO team (id, abbrev, city, name, conference, division, bae_used_seasons, designated_player_slots_used)
           VALUES ('X', 'X', 'X', 'X', 'NORTH', 'PACIFIC', '[]', 0)`,
        )
        .run(),
    ).toThrow(/CHECK constraint failed/);
  });
});

describe('file-backed save', () => {
  it('persists across reopen with WAL enabled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-save-'));
    const file = join(dir, 'test.nbasave');
    try {
      const a = openSaveDb(file);
      expect(a.sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
      a.db.insert(team).values(teamRow('NYK', 'NYK', 'EAST', 'ATLANTIC')).run();
      a.close();

      const b = openSaveDb(file);
      expect(b.db.select().from(team).all().map((t) => t.abbrev)).toEqual(['NYK']);
      b.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
