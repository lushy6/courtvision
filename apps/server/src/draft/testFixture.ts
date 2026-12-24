import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveLeagueFinancials } from '@nba/cba';
import {
  draftPick, leagueFinancials, lotteryResult, openSaveDb, playoffSeries, saveMeta, season, team, type SaveHandle,
} from '@nba/schema';
import { eq } from 'drizzle-orm';
import { expect } from 'vitest';
import { draftRoomView } from './room.js';
import { DraftActionError, selectProspect, simulateDraft } from './select.js';
import { ensureDraftClass } from './service.js';

/**
 * Shared draft test fixture (test-only; imported by the *.test.ts files of this folder).
 * 30 teams, a lottery result, a resolved first round (#3 conveyed to the user) and an 80-prospect class.
 */

export const USER = 'T05';
export const teamId = (i: number) => `T${String(i).padStart(2, '0')}`;

const saves: SaveHandle[] = [];
const dirs: string[] = [];
export function track(save: SaveHandle): SaveHandle { saves.push(save); return save; }
export function cleanup() {
  for (const save of saves.splice(0)) if (save.sqlite.open) save.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}
export function tempPath() {
  const dir = mkdtempSync(join(tmpdir(), 'nba-draft-sel-')); dirs.push(dir);
  return join(dir, 'save.sqlite');
}
export const lastTempDir = () => dirs.at(-1)!;

export interface FixtureOptions {
  path?: string;
  secondRound?: 'published' | 'unpublished';
  pending?: number[];
  open?: boolean;
  /** League financials for the 2027-28 contract season: none, a row without a scale, or a row with a test scale. */
  financials?: 'none' | 'no-scale' | 'scale';
}

/**
 * TEST-ONLY rookie scale (100% amounts): pick p year 1 = $10M − (p−1)·$250K, +5% of year 1 per year.
 * These are fixture numbers, not the CBA scale; the product reads the scale from league_financials only.
 */
export function testRookieScale(): number[][] {
  return Array.from({ length: 30 }, (_, i) => {
    const y1 = 10_000_000 - i * 250_000;
    return [0, 1, 2, 3].map((y) => Math.round(y1 * (1 + 0.05 * y)));
  });
}

/** A league_financials-shaped row (test cap $170M). */
export function financialsRowFor(seasonYear: number, scale: number[][]) {
  const lf = deriveLeagueFinancials(seasonYear, 170_000_000);
  return {
    season: lf.season, cap: lf.cap, floor: lf.floor, tax: lf.tax, apron1: lf.apron1, apron2: lf.apron2, ntMle: lf.ntMLE,
    tpMle: lf.tpMLE, roomMle: lf.roomMLE, bae: lf.bae, taxBracketSize: lf.taxBracketSize,
    taxRates: { standard: [...lf.taxRatesStandard], repeater: [...lf.taxRatesRepeater] },
    tradeBufferLow: lf.tradeBufferLow, tradeBreakHigh: lf.tradeBreakHigh, tradeCushion: lf.tradeCushion, roomCushion: lf.roomCushion,
    cashLimit: lf.cashLimit, stretchCapPct: 0.15, maxPct: { '25': 0.25, '30': 0.3, '35': 0.35 }, minSalaryByYos: [...lf.minSalaryByYOS],
    rookieScale: scale, twoWaySalary: lf.twoWaySalary, isProjection: true,
  };
}

/** Persisted league_financials row; it needs the season row to exist (FK), so before rollover only 2026 works. */
export function insertFinancialsRow(save: SaveHandle, seasonYear: number, scale: number[][]) {
  save.db.insert(leagueFinancials).values(financialsRowFor(seasonYear, scale)).run();
}

/**
 * Next-season financials before rollover: lane D's projection at settings.offseason.financials[season]
 * (the league_financials row for 2027 cannot exist until the 2027 season row does).
 */
export function insertFinancials(save: SaveHandle, seasonYear: number, scale: number[][]) {
  const settings = save.db.select().from(saveMeta).get()!.settings;
  const off = (settings.offseason ?? {}) as { financials?: Record<string, unknown> };
  save.db.update(saveMeta).set({ settings: { ...settings, offseason: { ...off, financials: { ...off.financials,
    [seasonYear]: financialsRowFor(seasonYear, scale) } } } }).run();
}

export function fixture(opts: FixtureOptions = {}) {
  const save = track(openSaveDb(opts.path ?? ':memory:'));
  for (let i = 0; i < 30; i++) save.db.insert(team).values({ id: teamId(i), abbrev: teamId(i), city: `City ${i}`, name: `Team ${i}`,
    conference: i < 15 ? 'EAST' : 'WEST', division: 'ATLANTIC', baeUsedSeasons: [], designatedPlayerSlotsUsed: 0 }).run();
  const entries = Array.from({ length: 30 }, (_, i) => {
    const pending = opts.pending?.includes(i + 1);
    return { pickId: `r1-${teamId(i)}`, ownerId: i === 2 ? USER : teamId(i), status: pending ? 'PENDING' : i === 2 ? 'CONVEYED' : 'OWNED',
      reason: pending ? `Swap with ${teamId(i + 1)} depends on an unmodelled condition.` : 'Resolved.' };
  });
  save.db.insert(saveMeta).values({ id: 'save', name: 'Draft selections', saveSeed: 41, engineVersion: 'test', schemaVersion: 1,
    currentDate: '2027-06-20', dayIndex: 0, userTeamId: USER, createdAt: '2026-10-01',
    settings: { unrelated: { keep: true }, pickRights: { 2026: { version: 1, season: 2026, date: '2027-05-12', entries } } } }).run();
  save.db.insert(season).values({ season: 2026, phase: 'TRAINING_CAMP_PRESEASON' }).run();
  ensureDraftClass(save, 2027);
  for (let i = 0; i < 30; i++) {
    save.db.insert(draftPick).values({ id: `r1-${teamId(i)}`, draftYear: 2027, round: 1, originalOwnerId: teamId(i),
      currentOwnerId: i === 2 ? USER : teamId(i), resolvedPickNumber: i + 1, conveyed: i === 2 ? true : null,
      frozenPermanent: false, penaltyMoveToEnd: false, extinguished: false }).run();
    save.db.insert(draftPick).values({ id: `r2-${teamId(i)}`, draftYear: 2027, round: 2, originalOwnerId: teamId(i), currentOwnerId: teamId(i),
      resolvedPickNumber: opts.secondRound === 'published' ? i + 1 : null, conveyed: opts.secondRound === 'published' ? false : null,
      frozenPermanent: false, penaltyMoveToEnd: false, extinguished: false }).run();
  }
  if (opts.financials === 'no-scale') insertFinancials(save, 2027, []);
  if (opts.financials === 'scale') insertFinancials(save, 2027, testRookieScale());
  if (opts.open ?? true) openDraft(save);
  return save;
}

/** A completed Finals is how this build records the champion (season.champion_team_id stays null). */
export function openDraft(save: SaveHandle) {
  save.db.insert(lotteryResult).values({ season: 2026, seeds: [], combos: [], draws: [], finalOrder: [], tieBreaks: [] }).run();
  save.db.insert(playoffSeries).values({ id: '2026-FINALS', season: 2026, round: 'FINALS', conference: null, highSeedTeamId: 'T29',
    lowSeedTeamId: 'T14', highSeed: 1, lowSeed: 1, bestOf: 7, format: '2-2-1-1-1', gameIds: [], highWins: 4, lowWins: 2, winnerTeamId: 'T29' }).run();
  save.db.update(season).set({ phase: 'POST_FINALS_PRE_DRAFT' }).where(eq(season.season, 2026)).run();
}

export const changes = (save: SaveHandle) => (save.sqlite.prepare('SELECT total_changes() AS n').get() as { n: number }).n;

export function expectAction(fn: () => unknown, statusCode: number, code: string) {
  try { fn(); } catch (error) {
    expect(error).toBeInstanceOf(DraftActionError);
    expect(error).toMatchObject({ statusCode, code });
    return;
  }
  throw new Error(`expected DraftActionError ${code}`);
}

/** Drive a whole draft: AI picks via simulation, user picks take the top available prospect. */
export function runDraft(save: SaveHandle) {
  for (let guard = 0; guard < 200; guard++) {
    const result = simulateDraft(save, 'round');
    if (result.stoppedReason === 'USER_ON_CLOCK') {
      const room = draftRoomView(save);
      selectProspect(save, { pickId: room.onClock!.pickId, prospectId: room.available[0]!.id });
      continue;
    }
    if (result.stoppedReason === 'ROUND_COMPLETE' || result.stoppedReason === 'LIMIT') continue;
    return result;
  }
  throw new Error('draft did not finish');
}
