import { createHash } from 'node:crypto';
import { addDays, deriveSeed } from '@nba/core';
import { openSaveDb, saveMeta, type SaveHandle } from '@nba/schema';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { importTrustedExtensionEvidence } from '../contracts/extensionEvidence.js';
import { cleanup, tempPath, track } from '../draft/testFixture.js';
import { advance } from '../season/loop.js';
import { addLogs, addOtherGame, awardRows, awardSave, BASE, counts, END, FULL, full, gameDate, S, type Line } from './awardTestFixture.js';
import { awardModelContext, awardModelRows, scoreAwardModel } from './awardModel.js';
import {
  finalizeSeasonAwardsInTransaction, gameCompletionInstant, GAME_SEASON_AWARD_VOTING_V2, runSeasonAwardsDayBoundaryInTransaction,
  SEASON_AWARD_VOTING_LABEL, seasonAwardInstant, seasonAwardRunId, modeledBallotScore, SEASON_AWARD_MODEL_COEFFICIENTS,
} from './seasonAwards.js';

afterEach(cleanup);
const INSTANT = `${addDays(END, 1)}T16:01:00.000Z`;
const finalize = (s: SaveHandle, date = END) => s.sqlite.transaction(() => finalizeSeasonAwardsInTransaction(s, S, { processedDate: date })).immediate();
const boundary = (s: SaveHandle, date = END) => s.sqlite.transaction(() => runSeasonAwardsDayBoundaryInTransaction(s, { season: S, date })).immediate();
const run = (s: SaveHandle) => s.sqlite.prepare('SELECT * FROM season_award_run').get() as Record<string, any> | undefined;
const parsedRun = (s: SaveHandle): Record<string, any> & {pool:any[];results:any;coverage:string[]} => { const r = run(s)!; return { ...r, pool: JSON.parse(r.pool) as any[], results: JSON.parse(r.results), coverage: JSON.parse(r.coverage_evidence_ids) as string[] }; };
const pool = (s: SaveHandle, id: string) => parsedRun(s).pool.find(p => p.playerId === id);
const accolades = (s: SaveHandle) => s.sqlite.prepare('SELECT id,player_id,type,recognition,awarded_at,eligibility,evidence_id FROM player_accolade ORDER BY type,player_id').all() as Record<string, any>[];
const winners = (s: SaveHandle, type: string) => accolades(s).filter(a => a.type === type).map(a => a.player_id);
const snapshot = (s: SaveHandle) => {
  const tables = s.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  return JSON.stringify(tables.map(t => [t.name, s.sqlite.prepare(`SELECT * FROM "${t.name}" ORDER BY rowid`).all()]));
};
const strong: Line = { ...BASE, pts: 30, fgm: 11, fga: 20, ftm: 6, fta: 7, ast: 6, drb: 6 };

describe('season award participation from recorded per-game logs', () => {
  it('counts exact deciseconds, near-miss caps and boundaries, DNP rows, traded players, and excludes non-regular-season games', () => {
    const s = awardSave();
    addLogs(s, 'p64n2', 'T00', [...full(64), 9000, 11990]);
    addLogs(s, 'p63n3', 'T00', [...full(63), 9000, 9500, 11990]);
    addLogs(s, 'edge65', 'T01', [...full(63), 8990, 11990, 12000]);
    addLogs(s, 'edge64', 'T01', [...full(63), 8990, 8990, 11990]);
    addLogs(s, 'dnp', 'T02', [...full(65), ...Array(10).fill(0)]);
    addLogs(s, 'traded', 'T02', full(40), BASE, 1);
    addLogs(s, 'traded', 'T00', full(26), BASE, 41);
    addLogs(s, 'other', 'T03', full(63));
    for (const [i, type] of (['PLAYOFFS', 'PLAY_IN', 'CUP_FINAL', 'PRESEASON'] as const).entries()) {
      addOtherGame(s, `x${i}`, type, addDays(END, i + 2));
      addLogs(s, 'other', 'T03', [FULL_X], BASE, 1, () => `x${i}`);
    }
    expect(finalize(s)).toMatchObject({ outcome: 'RECOGNIZED', runId: seasonAwardRunId(S) });
    expect(pool(s, 'p64n2')).toMatchObject({ fullGames: 64, nearMissGames: 2, nearMissUsed: 2, status: 'ELIGIBLE', route: 'STANDARD_65' });
    expect(pool(s, 'p63n3')).toMatchObject({ fullGames: 63, nearMissGames: 3, nearMissUsed: 2, status: 'ELIGIBLE' });
    expect(pool(s, 'edge65')).toMatchObject({ fullGames: 64, nearMissGames: 1, nearMissUsed: 1, status: 'ELIGIBLE' });
    // R2 (PROVISIONAL): exception evidence stays UNKNOWN, so a below-65 player is undetermined, never voted.
    expect(pool(s, 'edge64')).toMatchObject({ fullGames: 63, nearMissGames: 1, status: 'INSUFFICIENT_EVIDENCE', route: null, tieKeys: null });
    expect(pool(s, 'dnp')).toMatchObject({ loggedGames: 75, fullGames: 65, status: 'ELIGIBLE' });
    expect(pool(s, 'traded')).toMatchObject({ loggedGames: 66, fullGames: 66, status: 'ELIGIBLE', primaryTeamId: 'T02' });
    expect(pool(s, 'other')).toMatchObject({ loggedGames: 63, fullGames: 63, status: 'INSUFFICIENT_EVIDENCE' });
    // R6: participation evidence for every player with at least 62 counted games, from the exact log rows.
    const evidence = s.sqlite.prepare("SELECT subject_id,season,payload,source_kind,effective_at,recorded_at FROM cba_evidence WHERE kind='AWARD_PARTICIPATION' ORDER BY subject_id").all() as Record<string, any>[];
    expect(evidence.map(e => e.subject_id)).toEqual(['dnp', 'edge64', 'edge65', 'other', 'p63n3', 'p64n2', 'traded']);
    for (const e of evidence) expect(e).toMatchObject({ season: S, source_kind: 'SIMULATION', effective_at: INSTANT, recorded_at: INSTANT });
    const traded = JSON.parse(evidence.find(e => e.subject_id === 'traded')!.payload);
    expect(traded).toMatchObject({ playerId: 'traded', season: S, completeThrough: INSTANT, regularSeasonComplete: true });
    expect(traded.games).toHaveLength(66);
    expect(traded.games.filter((g: any) => g.gameId.startsWith('b'))).toHaveLength(40);
    expect(traded.games[0]).toEqual({ gameId: 'b1', season: S, completedAt: gameCompletionInstant(gameDate(1)), seasonType: 'REGULAR_SEASON', playerMinutesDs: FULL });
    const dnp = JSON.parse(evidence.find(e => e.subject_id === 'dnp')!.payload);
    expect(dnp.games.filter((g: any) => g.playerMinutesDs === 0)).toHaveLength(10);
    expect(JSON.parse(evidence.find(e => e.subject_id === 'other')!.payload).games.every((g: any) => g.gameId.startsWith('b'))).toBe(true);
  });

  it('uses the labelled 23:59:59 ET completion instant and the next-noon award instant', () => {
    expect(gameCompletionInstant('2026-12-01')).toBe('2026-12-02T04:59:59.000Z');
    expect(gameCompletionInstant('2027-04-01')).toBe('2027-04-02T03:59:59.000Z');
    expect(seasonAwardInstant(END)).toBe(INSTANT);
  });

  it.each(['SCHEDULED', 'POSTPONED', 'IN_PROGRESS_LIVE'])('a %s regular-season game prevents the run and writes nothing', status => {
    const s = awardSave();
    addLogs(s, 'p', 'T00', full(70));
    s.sqlite.prepare('UPDATE game SET status=?, home_score=NULL, away_score=NULL WHERE id=?').run(status, 'a70');
    const before = snapshot(s);
    expect(finalize(s)).toMatchObject({ outcome: 'NOT_READY' });
    expect(boundary(s)).toMatchObject({ outcome: 'NOT_READY' });
    expect(snapshot(s)).toBe(before);
  });

  it('refuses to run outside a write transaction', () => {
    const s = awardSave();
    expect(() => finalizeSeasonAwardsInTransaction(s, S, { processedDate: END })).toThrow(/transaction/);
    expect(() => runSeasonAwardsDayBoundaryInTransaction(s, { season: S, date: END })).toThrow(/transaction/);
  });
});

describe('GAME_SEASON_AWARD_VOTING_V2 (AWARD_MODEL_V2)', () => {
  it('scores ballots from AWARD_MODEL_V2 in integer milli-points and records the V2 model', () => {
    expect(SEASON_AWARD_MODEL_COEFFICIENTS).toMatchObject({voterCount:100,noiseSd:0.035,twoWinFatigue:0.03,threeWinFatigue:0.06});
    expect(Object.isFrozen(SEASON_AWARD_MODEL_COEFFICIENTS)).toBe(true);
    const s = awardSave();
    addLogs(s, 'base65', 'T00', full(65));
    addLogs(s, 'stopper', 'T01', full(65), { ...BASE, stl: 2, blk: 2, drb: 8, ptsAgainst: 40 });
    finalize(s);
    const r = parsedRun(s);
    expect(r).toMatchObject({ model_version: GAME_SEASON_AWARD_VOTING_V2, label: SEASON_AWARD_VOTING_LABEL, status: 'RECOGNIZED', effective_at: INSTANT });
    expect(SEASON_AWARD_VOTING_LABEL).toMatch(/AWARD_MODEL_V2/);
    // Ballot inputs are the shared model's scores in integer milli-points (z-scored pool: they sum to ~0).
    const { logs, games } = awardModelRows(s, S, '9999-12-31');
    const model = scoreAwardModel(logs, games, '9999-12-31', awardModelContext(s, S, new Map()));
    for (const id of ['base65', 'stopper']) {
      expect(pool(s, id).mvpScore).toBe(Math.round(model.MVP.find(x => x.playerId === id)!.score * 1000));
      expect(pool(s, id).dpoyScore).toBe(Math.round(model.DPOY.find(x => x.playerId === id)!.score * 1000));
    }
    expect(pool(s, 'stopper').dpoyScore).toBeGreaterThan(pool(s, 'base65').dpoyScore);
    // Two-player pool: the stopper's production edge (55%) outweighs base65's perfect record (30%) for MVP too.
    expect(winners(s, 'MVP')).toEqual(['stopper']);
    expect(winners(s, 'DPOY')).toEqual(['stopper']);
    expect(r.input_digest).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.parse(r.seed_key)).toEqual([41, 'season-award-vote-v1', S]);
  });

  it('eligibility alone never grants: a top-scoring undetermined player gets nothing and the next eligible player wins', () => {
    const s = awardSave();
    addLogs(s, 'monster', 'T00', full(64), { ...strong, pts: 45 });
    addLogs(s, 'solid', 'T00', full(66), strong);
    addLogs(s, 'role1', 'T02', full(70));
    addLogs(s, 'role2', 'T03', full(70));
    addLogs(s, 'cameo', 'T01', full(30), strong);
    finalize(s);
    const monster = pool(s, 'monster'), solid = pool(s, 'solid');
    expect(monster.status).toBe('INSUFFICIENT_EVIDENCE');
    expect(monster.mvpScore).toBeGreaterThan(solid.mvpScore);
    expect(winners(s, 'MVP')).toEqual(['solid']);
    expect(accolades(s).some(a => a.player_id === 'monster' || a.player_id === 'cameo')).toBe(false);
    // Fewer than 15 eligible players: fewer All-League rows, recorded explicitly.
    const results = parsedRun(s).results;
    expect(results.ALL_NBA_1.playerIds).toHaveLength(3);
    expect(results.ALL_NBA_1.playerIds[0]).toBe('solid');
    expect(results.ALL_NBA_2.playerIds).toEqual([]);
    expect(results.ALL_NBA_3.playerIds).toEqual([]);
    expect(results.MVP.accoladeIds).toEqual([`award:v1:${S}:MVP:solid`]);
    expect(accolades(s)).toHaveLength(5); // MVP + DPOY + 3 All-League first team
    const mvp = accolades(s).find(a => a.type === 'MVP')!;
    expect(mvp).toMatchObject({ recognition: 'SIMULATED_FINAL', awarded_at: INSTANT, evidence_id: `award-coverage:v1:${S}:solid` });
    expect(JSON.parse(mvp.eligibility)).toMatchObject({ kind: 'EVALUATED', result: { eligible: true, status: 'ELIGIBLE', route: 'STANDARD_65', qualifyingGames: 66 } });
  });

  it('uses U8 seeded voter noise for equal performance, stable across insertion order, replay and reopen; another seed may flip it', () => {
    const tieKey = (seed: number, id: string) => createHash('sha256').update(`${deriveSeed(seed, 'season-award-vote-v1', S, 'MVP')}${id}`).digest('hex');
    const probe = awardSave(); for (const id of ['tieA', 'tieB']) addLogs(probe, id, 'T00', full(70), strong); addLogs(probe, 'filler', 'T02', full(70)); finalize(probe);
    const tieScore = pool(probe, 'tieA').mvpScore; probe.close();
    const expected = (seed: number) => (modeledBallotScore(seed,S,'MVP','tieA',tieScore,0) > modeledBallotScore(seed,S,'MVP','tieB',tieScore,0) ? 'tieA' : 'tieB');
    const seeds = Array.from({ length: 64 }, (_, i) => i + 1);
    const flipSeed = seeds.find(seed => expected(seed) === 'tieB')!, plainSeed = seeds.find(seed => expected(seed) === 'tieA')!;
    expect(flipSeed && plainSeed).toBeTruthy();
    const build = (seed: number, reverse: boolean, path?: string) => {
      const s = awardSave({ saveSeed: seed, ...(path ? { path } : {}) });
      const ids = reverse ? ['tieB', 'tieA'] : ['tieA', 'tieB'];
      for (const id of ids) addLogs(s, id, 'T00', full(70), strong);
      addLogs(s, 'filler', 'T02', full(70));
      return s;
    };
    for (const seed of [flipSeed, plainSeed]) {
      const a = build(seed, false), b = build(seed, true);
      finalize(a); finalize(b);
      expect(pool(a, 'tieA').mvpScore).toBe(pool(a, 'tieB').mvpScore);
      expect(winners(a, 'MVP')).toEqual([expected(seed)]);
      expect(winners(b, 'MVP')).toEqual([expected(seed)]);
      expect(pool(a, 'tieA').tieKeys.MVP).toBe(tieKey(seed, 'tieA'));
      const strip = (r: Record<string, any>) => ({ ...r, pool: [...r.pool].sort((x: any, y: any) => x.playerId.localeCompare(y.playerId)) });
      expect(strip(parsedRun(b))).toEqual(strip(parsedRun(a)));
    }
    const path = tempPath();
    let s = build(flipSeed, false, path);
    finalize(s);
    const saved = snapshot(s);
    s.close(); s = track(openSaveDb(path));
    expect(finalize(s)).toMatchObject({ outcome: 'REPLAYED' });
    expect(snapshot(s)).toBe(saved);
    expect(winners(s, 'MVP')).toEqual(['tieB']);
  });
});

describe('season award recognition is atomic and idempotent', () => {
  it('rerunning the finalizer or the boundary creates no duplicates and changes nothing', () => {
    const s = awardSave();
    addLogs(s, 'solid', 'T00', full(66), strong);
    addLogs(s, 'bench', 'T01', full(20));
    expect(finalize(s)).toMatchObject({ outcome: 'RECOGNIZED' });
    const before = snapshot(s), changes = counts(s, 'SELECT total_changes() n');
    expect(finalize(s)).toMatchObject({ outcome: 'REPLAYED' });
    expect(boundary(s, addDays(END, 3))).toMatchObject({ outcome: 'REPLAYED' });
    expect(snapshot(s)).toBe(before);
    expect(counts(s, 'SELECT total_changes() n')).toBe(changes);
    expect(awardRows(s)).toEqual({ runs: 1, accolades: 3, coverage: 2, participation: 1 });
  });

  it.each([
    ['accolade', "CREATE TRIGGER inject BEFORE INSERT ON player_accolade BEGIN SELECT RAISE(ABORT,'inject accolade'); END"],
    ['coverage', "CREATE TRIGGER inject BEFORE INSERT ON cba_evidence WHEN NEW.kind='AWARD_HISTORY_COVERAGE' AND NEW.subject_id='bench' BEGIN SELECT RAISE(ABORT,'inject coverage'); END"],
    ['participation', "CREATE TRIGGER inject BEFORE INSERT ON cba_evidence WHEN NEW.kind='AWARD_PARTICIPATION' BEGIN SELECT RAISE(ABORT,'inject participation'); END"],
    ['run', "CREATE TRIGGER inject BEFORE INSERT ON season_award_run BEGIN SELECT RAISE(ABORT,'inject run'); END"],
  ])('an injected %s failure rolls back every award write; the day still advances; a later boundary retries; reopen repeats nothing', (_, trigger) => {
    const path = tempPath();
    let s = awardSave({ path });
    addLogs(s, 'solid', 'T00', full(66), strong);
    addLogs(s, 'bench', 'T01', full(20));
    s.sqlite.exec(trigger);
    const result = advance(s, 'day');
    expect(result.to).toBe(addDays(END, 1));
    expect(awardRows(s)).toEqual({ runs: 0, accolades: 0, coverage: 0, participation: 0 });
    s.sqlite.exec('DROP TRIGGER inject');
    // Next processed date retries (the loop calls the same boundary); the award instant follows that date.
    expect(boundary(s, addDays(END, 1))).toMatchObject({ outcome: 'RECOGNIZED' });
    expect(parsedRun(s).effective_at).toBe(`${addDays(END, 2)}T16:01:00.000Z`);
    const saved = snapshot(s);
    s.close(); s = track(openSaveDb(path));
    expect(boundary(s, addDays(END, 2))).toMatchObject({ outcome: 'REPLAYED' });
    expect(snapshot(s)).toBe(saved);
    expect(awardRows(s)).toEqual({ runs: 1, accolades: 3, coverage: 2, participation: 1 });
  });

  it('a transaction-level rollback is rethrown so the whole day rolls back', () => {
    const s = awardSave();
    addLogs(s, 'solid', 'T00', full(66), strong);
    s.sqlite.exec("CREATE TRIGGER inject BEFORE INSERT ON season_award_run BEGIN SELECT RAISE(ROLLBACK,'inject rollback'); END");
    const before = snapshot(s);
    expect(() => advance(s, 'day')).toThrow(/inject rollback/);
    expect(snapshot(s)).toBe(before);
    expect(s.db.select().from(saveMeta).get()!.currentDate).toBe(END);
  });
});

describe('season loop hook', () => {
  it('advancing through the regular-season end persists run, accolades and coverage at the next-noon instant; stopping before writes nothing', () => {
    const s = awardSave({ currentDate: addDays(END, -1) });
    addLogs(s, 'solid', 'T00', full(66), strong);
    addLogs(s, 'role', 'T02', full(70));
    advance(s, 'day');
    expect(s.db.select().from(saveMeta).get()!.currentDate).toBe(END);
    expect(awardRows(s)).toEqual({ runs: 0, accolades: 0, coverage: 0, participation: 0 });
    advance(s, 'day');
    expect(awardRows(s)).toEqual({ runs: 1, accolades: 4, coverage: 2, participation: 2 });
    expect(parsedRun(s)).toMatchObject({ id: seasonAwardRunId(S), effective_at: INSTANT, status: 'RECOGNIZED' });
    expect(winners(s, 'MVP')).toEqual(['solid']);
    const coverage = s.sqlite.prepare("SELECT payload,effective_at,recorded_at,source_ref FROM cba_evidence WHERE kind='AWARD_HISTORY_COVERAGE' AND subject_id='role'").get() as Record<string, string>;
    expect(coverage).toMatchObject({ effective_at: INSTANT, recorded_at: INSTANT, source_ref: seasonAwardRunId(S) });
    expect(JSON.parse(coverage.payload!)).toEqual({ playerId: 'role', completeSeasons: [S] });
  });

  it('U11: a save created after the opener votes the partial season from in-save games, labelled GAME partial', () => {
    const s = awardSave({ createdAt: '2026-12-01' });
    addLogs(s, 'solid', 'T00', full(66), strong);
    advance(s, 'day');
    expect(awardRows(s)).toMatchObject({ runs: 1, participation: 1 });
    expect(parsedRun(s)).toMatchObject({ status: 'RECOGNIZED', label: expect.stringContaining('PARTIAL_FIRST_SEASON_AWARDS_V1') });
    expect(winners(s, 'MVP')).toEqual(['solid']);
  });
});

describe('provenance boundary', () => {
  const digest = (content: string) => createHash('sha256').update(content, 'utf8').digest('hex');
  const batch = (accolade: Record<string, unknown>) => ({
    version: 1, source: { ref: 'fixture:official', digest: digest('official'), content: 'official' }, recordedAt: '2026-08-01T00:00:00.000Z',
    evidence: [{ id: 'cov', kind: 'AWARD_HISTORY_COVERAGE', subjectId: 'solid', contractId: null, season: null, effectiveAt: '2026-08-01T00:00:00.000Z', supersedesId: null, status: 'KNOWN', payload: { playerId: 'solid', completeSeasons: [2022, 2025] }, reason: null }],
    accolades: [{ id: 'acc', playerId: 'solid', season: 2025, type: 'DPOY', awardedAt: '2026-05-01T00:00:00.000Z', recognition: 'OFFICIAL_FINAL', evidenceId: 'cov', eligibility: { kind: 'OFFICIAL_FINAL_AWARD' }, supersedesId: null, ...accolade }],
  });
  it('the trusted importer still rejects SIMULATED_FINAL and post-2022 LEGACY, and does not re-gate an OFFICIAL_FINAL award', () => {
    const s = awardSave();
    addLogs(s, 'solid', 'T00', full(5));
    expect(() => importTrustedExtensionEvidence(s, batch({ recognition: 'SIMULATED_FINAL', eligibility: { kind: 'EVALUATED', result: { eligible: true, status: 'ELIGIBLE', route: 'STANDARD_65', qualifyingGames: 70, fullMinutesGames: 70, nearMissGamesUsed: 0, violations: [] } } }))).toThrow();
    expect(() => importTrustedExtensionEvidence(s, batch({ season: 2025, eligibility: { kind: 'LEGACY_PRE_2023' } }))).toThrow(/Legacy/);
    expect(counts(s, 'SELECT COUNT(*) n FROM player_accolade')).toBe(0);
    expect(importTrustedExtensionEvidence(s, batch({}))).toEqual({ insertedEvidence: 1, insertedAccolades: 1 });
    finalize(s);
    // Only 5 games this season, yet the imported official award stays effective and coverage keeps prior seasons.
    expect(accolades(s).map(a => [a.id, a.recognition])).toEqual([['acc', 'OFFICIAL_FINAL']]);
    const head = s.sqlite.prepare(`SELECT payload,supersedes_id FROM cba_evidence WHERE id=?`).get(`award-coverage:v1:${S}:solid`) as Record<string, string>;
    expect(head.supersedes_id).toBe('cov');
    expect(JSON.parse(head.payload!).completeSeasons).toEqual([2022, 2025, S]);
  });

  it('no public route can create, modify or read-write accolades or award runs', async () => {
    const s = awardSave();
    addLogs(s, 'solid', 'T00', full(66), strong);
    const app = buildApp(s);
    try {
      await app.ready();
      const routes = app.printRoutes({ commonPrefix: false });
      expect(routes).not.toMatch(/award|accolade/i);
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const)
        for (const url of ['/api/awards', `/api/league/awards/${S}`, '/api/accolades', '/api/players/solid/accolades'])
          expect((await app.inject({ method, url, payload: { type: 'MVP', playerId: 'solid' } })).statusCode).toBe(404);
      expect(counts(s, 'SELECT COUNT(*) n FROM player_accolade')).toBe(0);
    } finally { await app.close(); }
  });
});
const FULL_X = 12000;

it('isolates All-League from MVP tie keys when all score ballots are exactly zero',()=>{
  const s=awardSave();
  const zero={pts:0,fgm:0,fga:0,ftm:0,fta:0,orb:0,drb:0,ast:0,stl:0,blk:0,tov:0,pf:0,ptsAgainst:0,oppPoss:50};
  for(const id of ['zA','zB','zC']) addLogs(s,id,'T01',full(70),zero);
  finalize(s);
  const expected=['zA','zB','zC'].sort((a,b)=>createHash('sha256').update(`${deriveSeed(41,'season-award-vote-v1',S,'ALL_NBA')}${a}`).digest('hex').localeCompare(createHash('sha256').update(`${deriveSeed(41,'season-award-vote-v1',S,'ALL_NBA')}${b}`).digest('hex')));
  expect(parsedRun(s).results.ALL_NBA_1.playerIds).toEqual(expected);
  for(const p of parsedRun(s).pool) expect(p.ballots.ALL_NBA.scoreMicroPointSum).toBe(0);
});
