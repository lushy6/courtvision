import { createHash } from 'node:crypto';
import { updateSettingsNamespace } from '../save/settingsMemo.js';
import Fastify from 'fastify';
import { registerTradeRoutes } from './routes.js';
import { captureOfferDelivery, setOfferDelivery, isMutedOffer } from '../trades/offerDelivery.js';
import { setMarketTag, tradeMarketView } from '../trades/market.js';
import { readFileSync, writeFileSync } from 'node:fs';
import type { Trade } from '@nba/cba';
import { buildLeagueCalendar, projectStepien, stepienInventory } from '@nba/cba';
import { addDays } from '@nba/core';
import {
  draftPick, game, inboxMessage, openSaveDb, pickProtection, playerSeasonAdvanced, saveMeta, season, swapRight, trade, tradeAsset, tradeOffer, transactionLedger, type SaveHandle,
} from '@nba/schema';
import { savedPickSource } from '../save/pickSource.js';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, tempPath, track } from '../draft/testFixture.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { advance, ensureSchedule } from '../season/loop.js';
import { pickInput, valuePickAsset } from './acceptance.js';
import { acceptanceFixture } from './acceptanceFixture.js';
import {
  CPU_OFFER_CODE, CPU_TRADE_RULES, cpuPickInventory, cpuTradeLog, cpuTradeWindow, expireCpuOffers, listCpuOffers, respondToCpuOffer, runCpuTradeDay, type CpuTradeDayResult,
} from './cpuTrades.js';
import { pickToRows } from '../save/picks.js';
import { executeTrade, inspect, pickTradeBlockers, unresolvedFirstRoundPicks } from './tradeService.js';

afterEach(cleanup);

const SEASON = 2026;
const cal = buildLeagueCalendar(SEASON).keyDates;
const USER = 'BOS';
const clock = (date: string) => ({ dayIndex: 100, phase: 'REGULAR_SEASON_PRE_DEADLINE' as const });
const rushDays = Array.from({ length: CPU_TRADE_RULES.inSeason.rushDays }, (_, i) => addDays(cal.tradeDeadline, -i)).reverse();

/** Approved private dataset (missing provisioning fails, never skips), parked on a deadline-rush day. */
function realSave(date = rushDays[0]!): SaveHandle {
  const s = track(createSaveFromLeague(':memory:', JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')), { name: 'CPU trades', saveSeed: 41, userTeamId: USER }));
  s.db.update(saveMeta).set({ currentDate: date, dayIndex: 100 }).run();
  s.db.update(season).set({ phase: 'REGULAR_SEASON_PRE_DEADLINE' }).run();
  return s;
}
/** An independent copy of a save's exact bytes. */
function clone(s: SaveHandle): SaveHandle {
  const path = tempPath();
  writeFileSync(path, s.sqlite.serialize());
  return track(openSaveDb(path));
}
const runDay = (s: SaveHandle, date: string) => s.sqlite.transaction(() => runCpuTradeDay(s, date, clock(date))).immediate();
it('zero CPU trade activity stops generation without changing existing trade records', () => {
  const s = track(acceptanceFixture());
  updateSettingsNamespace(s, 'game', () => ({ cpuTradeFrequency: 0 }));
  const before = JSON.stringify(s.db.select().from(trade).all());
  const result = runDay(s, rushDays[0]!);
  expect(result.proposers).toEqual([]);
  expect(result.committed).toEqual([]);
  expect(result.offers).toEqual([]);
  expect(JSON.stringify(s.db.select().from(trade).all())).toBe(before);
});
const tradeTables = (s: SaveHandle) => JSON.stringify([
  s.db.select().from(trade).all().map(t => ({ ...t, matchingPlan: { ...t.matchingPlan } })),
  s.db.select().from(tradeAsset).all(), s.db.select().from(transactionLedger).all(), s.db.select().from(tradeOffer).all(),
  s.sqlite.prepare('select id, team_id from contract order by id').all(), s.sqlite.prepare('select id, current_owner_id from draft_pick order by id').all(),
]);
const strip = (r: CpuTradeDayResult) => ({ ...r, ms: 0 });
/** Every row of every table (logical state; page bytes may differ after a rollback). */
function snapshot(s: SaveHandle) {
  const tables = s.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  return JSON.stringify(tables.map(t => [t.name, s.sqlite.prepare(`SELECT * FROM "${t.name}" ORDER BY rowid`).all()]));
}
/** The executed proposal, rebuilt from its asset rows in commit order. */
function storedProposal(s: SaveHandle, tradeId: string): Trade {
  const t = s.db.select().from(trade).where(eq(trade.id, tradeId)).get()!;
  const assets = s.db.select().from(tradeAsset).where(eq(tradeAsset.tradeId, tradeId)).all()
    .sort((a, b) => Number(a.id.split('-asset-')[1]) - Number(b.id.split('-asset-')[1]));
  return { teams: t.teamIds, assets: assets.map(a => a.assetType === 'PLAYER' ? { kind: 'PLAYER' as const, playerId: a.refId!, from: a.fromTeamId, to: a.toTeamId }
    : { kind: 'PICK' as const, pickId: a.refId!, from: a.fromTeamId, to: a.toTeamId }), consents: [] };
}

describe('CPU trade windows (GAME convention)', () => {
  it('checks fortnightly after six quiet weeks, weekly in the final month and daily in the deadline rush', () => {
    const days = Array.from({ length: 200 }, (_, i) => addDays(cal.regularSeasonStart, i));
    const windows = days.map(d => [d, cpuTradeWindow(SEASON, d, 41)] as const).filter(([, w]) => w);
    expect(windows.every(([d]) => d >= addDays(cal.regularSeasonStart, CPU_TRADE_RULES.inSeason.quietDays) && d <= cal.tradeDeadline)).toBe(true);
    expect(windows.filter(([, w]) => w === 'DEADLINE').map(([d]) => d)).toEqual(rushDays);
    const weekly = windows.filter(([, w]) => w === 'WEEKLY').map(([d]) => d);
    const early = weekly.filter(d => d < addDays(cal.tradeDeadline, -30));
    const late = weekly.filter(d => d >= addDays(cal.tradeDeadline, -30));
    expect(early.length).toBeGreaterThan(1);
    expect(early.length).toBeLessThanOrEqual(4);
    expect(late.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < early.length; i++) expect(Date.parse(early[i]!) - Date.parse(early[i - 1]!)).toBe(14 * 86_400_000);
    for (let i = 1; i < late.length; i++) expect(Date.parse(late[i]!) - Date.parse(late[i - 1]!)).toBe(7 * 86_400_000);
    for (const seed of [1, 41, 902]) for (let i = 0; i < 42; i++) expect(cpuTradeWindow(SEASON, addDays(cal.regularSeasonStart, i), seed)).toBeNull();
    // The weekday is seeded per save and season, and stable.
    expect(cpuTradeWindow(SEASON, weekly[0]!, 41)).toBe('WEEKLY');
  });
  it('opens after the draft and once free agency starts', () => {
    const next = buildLeagueCalendar(SEASON + 1).keyDates;
    expect(cpuTradeWindow(SEASON, addDays(cal.draftNight2, 1), 41)).toBe('POST_DRAFT');
    expect(cpuTradeWindow(SEASON, cal.draftNight2, 41)).toBeNull();
    expect(cpuTradeWindow(SEASON, next.moratoriumEnd, 41)).toBe('FREE_AGENCY');
    expect(cpuTradeWindow(SEASON, addDays(next.moratoriumEnd, 7), 41)).toBe('FREE_AGENCY');
    expect(cpuTradeWindow(SEASON, addDays(next.moratoriumEnd, 1), 41)).toBeNull();
    expect(cpuTradeWindow(SEASON, next.capYearStart, 41)).toBeNull();
  });
});

describe('frozen picks are never valued or offered (B8)', () => {
  it('pickInput and the adapter refuse frozen picks', () => {
    const s = realSave();
    const row = s.db.select().from(draftPick).all().find(p => p.round === 2 && p.draftYear === 2028)!;
    s.db.update(draftPick).set({ frozenTriggerSeason: 2026 }).where(eq(draftPick.id, row.id)).run();
    const frozen = s.db.select().from(draftPick).where(eq(draftPick.id, row.id)).get()!;
    expect(pickInput(frozen, [], [], 2027, () => new Map())).toEqual({ reason: 'FROZEN_PICK' });
    expect(valuePickAsset(s, row.id, 2027, 154e6, () => new Map())).toEqual({ reason: 'FROZEN_PICK' });
    expect(pickInput({ ...frozen, frozenTriggerSeason: null }, [], [], 2027, () => new Map())).toMatchObject({ round: 2, yearsOut: 1 });
  });
  it('the generator moves no frozen pick even when every pick in the league is frozen', () => {
    const s = realSave();
    s.sqlite.prepare('UPDATE draft_pick SET frozen_trigger_season = 2026').run();
    for (const d of rushDays.slice(0, 5)) runDay(s, d);
    expect(s.db.select().from(tradeAsset).all().filter(a => a.assetType === 'PICK')).toEqual([]);
  });
});

describe('first-round picks under ruling P4 on the approved real league (PROVISIONAL, needs user review)', () => {
  const pickState = (s: SaveHandle) => ({ nextDraftYear: 2027, protections: s.db.select().from(pickProtection).all(),
    swaps: s.db.select().from(swapRight).all().filter(r => r.exercised === null), source: savedPickSource(s) });
  const firsts = (s: SaveHandle) => s.db.select().from(draftPick).all().filter(p => p.round === 1 && p.draftYear >= 2027 && !p.extinguished && !p.resolvedPlayerId);
  /** Teams whose worst-case (P4) inventory already passes Stepien before any trade. */
  function cleanTeams(s: SaveHandle) {
    const ctx = inspect(s, { teams: ['ATL', 'BOS'], assets: [] }, { cpuProposerTeamId: 'ATL', version: false }).ctx;
    const inventory = stepienInventory(Object.values(ctx.picks), ctx.stepienUnowned);
    return [...new Set(firsts(s).map(p => p.originalOwnerId))].sort().filter(t => t !== USER && projectStepien(inventory, 2027, [t]).violations.length === 0);
  }

  it.skip('no longer blocks every first: unresolved conditions elsewhere stop at the picks they touch', () => {
    const s = realSave();
    const state = pickState(s);
    const unowned = unresolvedFirstRoundPicks(firsts(s), state);
    expect(state.source!.conditions.filter(n => n.round === 1 && n.draftYear >= 2027).length).toBeGreaterThan(0);
    expect(unowned.size).toBeGreaterThan(0);
    const blockers = firsts(s).map(p => [p.id, pickTradeBlockers(p, state)] as const);
    expect(blockers.flatMap(([, b]) => b)).not.toContain('STEPIEN_EVIDENCE_UNAVAILABLE');
    // Every pick P4 counts as owned by nobody is also refused outright; most firsts are not.
    for (const [id, b] of blockers) if (unowned.has(id)) expect(b).toContain('CONDITIONAL_PICK_UNSUPPORTED');
    expect(blockers.filter(([, b]) => b.length === 0).length).toBeGreaterThan(100);
    // Without source evidence nothing can be ruled out: firsts stay refused.
    expect(pickTradeBlockers(firsts(s)[0]!, { ...state, source: null })).toEqual(expect.arrayContaining(['PICK_SOURCE_REQUIRED', 'STEPIEN_EVIDENCE_UNAVAILABLE']));
  });

  it('a legal first-round trade passes the authoritative Stepien check; a team with a P4 gap cannot send one', () => {
    const s = realSave();
    const clean = cleanTeams(s);
    expect(clean.length).toBeGreaterThanOrEqual(2);
    const state = pickState(s);
    const [from, to] = [clean[0]!, clean[1]!];
    const first = firsts(s).find(p => p.currentOwnerId === from && p.draftYear === 2033 && pickTradeBlockers(p, state).length === 0)!;
    const second = s.db.select().from(draftPick).all().find(p => p.round === 2 && p.currentOwnerId === to && pickTradeBlockers(p, state).length === 0)!;
    const proposal: Trade = { teams: [from, to], assets: [{ kind: 'PICK', pickId: first.id, from, to }, { kind: 'PICK', pickId: second.id, from: to, to: from }] };
    const { preview } = inspect(s, proposal, { cpuProposerTeamId: from, version: false });
    expect(preview.validation.violations).toEqual([]);
    expect(preview.blockers.map(b => b.code)).not.toContain('STEPIEN_EVIDENCE_UNAVAILABLE');

    const gap = [...new Set(firsts(s).map(p => p.originalOwnerId))].find(t => t !== USER && !clean.includes(t))!;
    const theirs = firsts(s).find(p => p.currentOwnerId === gap && pickTradeBlockers(p, state).length === 0);
    if (theirs) {
      const r = inspect(s, { teams: [gap, to], assets: [{ kind: 'PICK', pickId: theirs.id, from: gap, to }, { kind: 'PICK', pickId: second.id, from: to, to: gap }] },
        { cpuProposerTeamId: gap, version: false });
      expect(r.preview.validation.violations.map(v => v.code)).toContain('STEPIEN_VIOLATION');
    }
  });

  it('the generator now moves firsts, deterministically, and never a frozen one', () => {
    const s = realSave();
    const replay = clone(s);
    const days = rushDays.slice(0, 8);
    const results = days.map(d => runDay(s, d));
    expect(days.map(d => strip(runDay(replay, d)))).toEqual(results.map(strip));
    expect(tradeTables(replay)).toEqual(tradeTables(s));
    const moved = s.db.select().from(tradeAsset).all().filter(a => a.assetType === 'PICK').map(a => s.db.select().from(draftPick).where(eq(draftPick.id, a.refId!)).get()!);
    expect(moved.some(p => p.round === 1)).toBe(true);
    // Freeze every first: none moves.
    const frozen = realSave();
    frozen.sqlite.prepare('UPDATE draft_pick SET frozen_trigger_season = 2026 WHERE round = 1').run();
    for (const d of days) runDay(frozen, d);
    const frozenMoved = frozen.db.select().from(tradeAsset).all().filter(a => a.assetType === 'PICK').map(a => frozen.db.select().from(draftPick).where(eq(draftPick.id, a.refId!)).get()!);
    expect(frozenMoved.filter(p => p.round === 1)).toEqual([]);
  }, 60_000); // real-league 8-day generator + replay clone: ~14 s alone, exceeds the 15 s default under suite load
});

describe('conditional first-round claims in the CPU generator (Task 2E-E2)', () => {
  const SYNTHETIC = 'Synthetic test evidence (arranged fixture on the real league, not a real League obligation)';
  /**
   * Arranged claims: six CPU teams' own, unrecorded, outright-tradable 2031 firsts become top-25 protected / EXTINGUISH
   * claims held by the next CPU team, with matching labelled source records. Deterministic choice by id.
   * Keep below the exhaustive Stepien solver's 12-protection budget: a larger fixture refuses every first.
   */
  function withClaims(s: SaveHandle): string[] {
    const state = { nextDraftYear: 2027, protections: s.db.select().from(pickProtection).all(), swaps: s.db.select().from(swapRight).all().filter(r => r.exercised === null), source: savedPickSource(s) };
    const recorded = new Set(state.source!.records.map(r => r.id));
    const debtors = s.db.select().from(draftPick).all()
      .filter(p => p.draftYear === 2031 && p.round === 1 && p.originalOwnerId !== USER && p.currentOwnerId === p.originalOwnerId && !recorded.has(p.id) && pickTradeBlockers(p, state).length === 0)
      .sort((a, b) => a.id.localeCompare(b.id)).slice(0, 6);
    const cpu = [...new Set(s.db.select().from(draftPick).all().map(p => p.originalOwnerId))].filter(t => t !== USER).sort();
    const records = debtors.map(p => {
      const creditor = cpu[(cpu.indexOf(p.originalOwnerId) + 1) % cpu.length]!;
      const rec = { id: p.id, draftYear: 2031, round: 1 as const, originalOwnerId: p.originalOwnerId, currentOwnerId: creditor,
        protection: { kind: 'TOP_N' as const, n: 25 }, ifProtected: { kind: 'EXTINGUISH' as const },
        conditionText: `${p.originalOwnerId} 2031 first owed to ${creditor}, top-25 protected; extinguished if protected.`, source: SYNTHETIC };
      s.db.update(draftPick).set({ currentOwnerId: creditor }).where(eq(draftPick.id, p.id)).run();
      for (const row of pickToRows(rec).protections) s.db.insert(pickProtection).values(row).run();
      return rec;
    });
    const meta = s.db.select().from(saveMeta).get()!;
    const source = structuredClone(state.source!);
    source.records.push(...records);
    s.db.update(saveMeta).set({ settings: { ...meta.settings, pickSource: source } }).run();
    expect(savedPickSource(s)).not.toBeNull();
    return records.map(r => r.id);
  }

  it('selects classifier-approved claims through the real generator and replays their transfers identically', () => {
    const s = realSave();
    const ids = withClaims(s);
    expect(ids).toHaveLength(6);
    // Freeze every second (B8: frozen picks are never offered), so the cheapest sweeteners are the arranged claims.
    s.sqlite.prepare(`UPDATE draft_pick SET frozen_trigger_season = 2026 WHERE round = 2`).run();
    const listed = [...cpuPickInventory(s, rushDays[0]!, 'REGULAR_SEASON_PRE_DEADLINE').values()].flat().filter(k => k.assignment);
    expect(listed.map(k => k.id).sort()).toEqual([...ids].sort());
    expect(listed.some(k => k.sendable)).toBe(true);
    const replay = clone(s);
    // Seed 41 first transfers an arranged claim on rush day nine (two committed trades per deadline day).
    // Replay that complete reproducer.
    const days = rushDays.slice(0, 9);
    const results = days.map(d => runDay(s, d));
    expect(days.map(d => strip(runDay(replay, d)))).toEqual(results.map(strip));
    expect(tradeTables(replay)).toEqual(tradeTables(s));
    // Every executed move of an arranged claim carries a server receipt; terms and debtor never change.
    const moves = s.db.select().from(tradeAsset).all().filter(a => a.assetType === 'PICK' && ids.includes(a.refId!));
    expect(moves.length).toBeGreaterThan(0);
    for (const m of moves) {
      const executed = s.db.select().from(trade).where(eq(trade.id, m.tradeId!)).get()!;
      const receipts = (executed.matchingPlan._pickAssignments ?? []) as { pickId: string; previousCreditorId: string; newCreditorId: string; stateVersion: string }[];
      const debtor = listed.find(k => k.id === m.refId)!.debtorTeamId;
      expect(executed.matchingPlan._commit).toMatchObject({ kind: 'CPU_GENERATED' });
      expect(receipts.find(r => r.pickId === m.refId)).toMatchObject({ mode: 'CONDITIONAL_CLAIM', debtorTeamId: debtor,
        previousCreditorId: m.fromTeamId, newCreditorId: m.toTeamId, stateVersion: expect.stringMatching(/^[a-f0-9]{64}$/) });
      expect(s.db.select().from(draftPick).where(eq(draftPick.id, m.refId!)).get()!.originalOwnerId).toBe(debtor);
      expect(s.db.select().from(pickProtection).where(eq(pickProtection.pickId, m.refId!)).all()).toEqual([expect.objectContaining({ kind: 'TOP_N', rangeMax: 25, fallback: 'EXTINGUISH' })]);
    }
    console.info(`[2E-E2] arranged claims moved by the CPU generator in ${days.length} days: ${moves.length}`);
  }, 60_000); // real-league 9-day generator + replay clone exceeds the default budget under suite load
});

describe('CPU trade generator on the approved real league', () => {
  it('is deterministic for a seed and date, CBA-valid, bounded per day, and never trades for the user', () => {
    const s = realSave();
    const before = clone(s);
    const results: CpuTradeDayResult[] = [];
    for (const d of rushDays.slice(0, 6)) results.push(runDay(s, d));
    const committed = results.flatMap(r => r.committed);
    expect(committed.length).toBeGreaterThan(0);
    // Per-day cost bound.
    for (const r of results) {
      expect(r.prescreened).toBeLessThanOrEqual(CPU_TRADE_RULES.maxPrescreenPerDay);
      expect(r.validated).toBeLessThanOrEqual(CPU_TRADE_RULES.maxFullValidationsPerDay);
      expect(r.committed.length).toBeLessThanOrEqual(r.window === 'DEADLINE' ? CPU_TRADE_RULES.maxTradesPerDeadlineDay : CPU_TRADE_RULES.maxTradesPerDay);
    }
    // The user's team is never part of a committed CPU trade (offers are pending rows only).
    expect(s.db.select().from(trade).all().every(t => !t.teamIds.includes(USER))).toBe(true);
    expect(s.db.select().from(tradeOffer).all().every(o => o.status === 'PROPOSED' || o.status === 'EXPIRED')).toBe(true);

    // Same seed and dates from the same bytes: identical results and identical persisted rows.
    const replay = clone(before);
    const again = rushDays.slice(0, 6).map(d => runDay(replay, d));
    expect(again.map(strip)).toEqual(results.map(strip));
    expect(tradeTables(replay)).toEqual(tradeTables(s));

    // Every committed trade re-validates, in order, through the authoritative path as CBA-legal and accepted.
    for (const c of committed) {
      const t = s.db.select().from(trade).where(eq(trade.id, c.tradeId)).get()!;
      const proposal = storedProposal(s, c.tradeId);
      const proposer = (t.matchingPlan._generator as { proposer: string }).proposer;
      const insp = inspect(before, proposal, { cpuProposerTeamId: proposer, clock: { date: t.date, ...clock(t.date) }, version: false });
      expect(insp.preview.validation.violations).toEqual([]);
      expect(insp.preview.committable).toBe(true);
      expect(insp.preview.acceptance?.accepted).toBe(true);
      before.sqlite.transaction(() => executeTrade(before, proposal, insp, { tradeId: c.tradeId, receipt: { replay: true }, timestamp: `${t.date}T12:00:00.000Z` }))();
    }
    // The B10 calibration log carries the seed, motive and both utility breakdowns.
    const logged = cpuTradeLog(s);
    expect(logged).toHaveLength(committed.length);
    for (const l of logged) {
      expect(l.generator).toMatchObject({ version: CPU_TRADE_RULES.version, seed: expect.any(Number), motive: expect.any(String) });
      expect(l.counterparty!.utility).toBeGreaterThanOrEqual(l.counterparty!.minimumEdge);
      expect(l.proposer).toMatchObject({ utility: expect.any(Number), components: expect.any(Array) });
    }
    // League news in the inbox, one per trade, and one ledger row per team.
    expect(s.db.select().from(inboxMessage).all().filter(m => m.id.startsWith('news-cpu-'))).toHaveLength(committed.length);
    expect(s.db.select().from(transactionLedger).all()).toHaveLength(2 * committed.length);
    // This case simulates six days twice, then revalidates/replays every committed trade. Its bounded
    // per-day work assertions above remain the performance contract; allow the complete replay on Windows.
  }, 60_000);

  it('rolls back with the day: a failed day leaves every table unchanged', () => {
    const s = realSave();
    const bytes = snapshot(s);
    let committed = 0;
    expect(() => s.sqlite.transaction(() => {
      for (const d of rushDays.slice(0, 3)) committed += runCpuTradeDay(s, d, clock(d)).committed.length;
      throw new Error('day failed after trades');
    }).immediate()).toThrow('day failed after trades');
    expect(committed).toBeGreaterThan(0);
    expect(snapshot(s)).toEqual(bytes);
  });

  it('runs inside advance with the in-loop date and phase: no trade after the deadline', () => {
    const from = addDays(cal.tradeDeadline, -2);
    const s = realSave(from);
    ensureSchedule(s);
    s.sqlite.prepare('UPDATE game SET status = \'FINAL\', home_score = 101, away_score = 99 WHERE date < ?').run(from);
    advance(s, 'week');
    const trades = s.db.select().from(trade).all();
    expect(trades.length).toBeGreaterThan(0);
    // Trades carry the day they happened on, never the advance's start date or a post-deadline date.
    expect(trades.every(t => t.date >= from && t.date <= cal.tradeDeadline)).toBe(true);
    expect(new Set(trades.map(t => t.date)).size).toBeGreaterThan(1);
    // Ledger phase is the trade day's phase, not the advance's starting phase.
    // Post-deadline CPU buyouts/two-way conversions (cpuRoster) also write ledger rows by design; only trade rows are scoped here.
    expect(s.db.select().from(transactionLedger).all().filter(l => l.type === 'TRADE').every(l => l.phase === 'REGULAR_SEASON_PRE_DEADLINE')).toBe(true);
    expect(s.db.select().from(saveMeta).get()!.currentDate).toBe(addDays(cal.tradeDeadline, 5));
    expect(s.db.select().from(game).all().length).toBeGreaterThan(0);
  });

  it('refuses CPU authority for any proposal that includes the user team', () => {
    const s = realSave();
    const mine = s.sqlite.prepare("select player_id as p from roster_slot where team_id = ? and slot_type = 'STANDARD' limit 1").get(USER) as { p: string };
    const theirs = s.sqlite.prepare("select player_id as p from roster_slot where team_id = 'NYK' and slot_type = 'STANDARD' limit 1").get() as { p: string };
    const proposal: Trade = { teams: ['NYK', USER], assets: [{ kind: 'PLAYER', playerId: theirs.p, from: 'NYK', to: USER }, { kind: 'PLAYER', playerId: mine.p, from: USER, to: 'NYK' }] };
    const insp = inspect(s, proposal, { cpuProposerTeamId: 'NYK', version: false });
    expect(insp.preview.committable).toBe(false);
    expect(insp.preview.blockers.map(b => b.code)).toContain('TRADE_AUTHORITY_REQUIRED');
  });
});

describe('CPU offers to the user: pending until accepted, declined or expired', () => {
  /** acceptanceFixture: A is the user; B's player b (BPM 0) for A's player c (BPM 6) is good for B. */
  function offerFixture() {
    const s = track(acceptanceFixture());
    s.sqlite.exec("UPDATE contract SET team_id='A' WHERE player_id='c'; UPDATE contract_year SET team_id='A' WHERE contract_id='c-c'; UPDATE roster_slot SET team_id='A' WHERE player_id='c'");
    for (const [id, owner, bpm] of [['b', 'B', 0], ['c', 'A', 6]] as const) {
      s.db.insert(playerSeasonAdvanced).values({ playerId: id, teamId: owner, season: 2026, seasonType: 'REGULAR_SEASON', dirty: false, computedAt: '2026-12-20', bpm }).run();
      s.sqlite.prepare(`INSERT INTO player_season_stats (player_id, team_id, season, season_type, gp, gs, seconds_ds, pts, fgm, fga, fg3m, fg3a, ftm, fta, orb, drb, ast, stl, blk, tov, pf, plus_minus)
        VALUES (?, ?, 2026, 'REGULAR_SEASON', 20, 20, 360000, 100, 40, 80, 10, 30, 10, 12, 5, 20, 30, 5, 2, 10, 20, 0)`).run(id, owner);
    }
    const proposal: Trade = { teams: ['B', 'A'], assets: [{ kind: 'PLAYER', playerId: 'b', from: 'B', to: 'A' }, { kind: 'PLAYER', playerId: 'c', from: 'A', to: 'B' }] };
    const id = 'cpuoffer-2026-12-20-B';
    s.db.insert(tradeOffer).values({ id, createdDate: '2026-12-20', proposerTeamId: 'B', teamIds: ['A', 'B'], isUserInvolved: true, status: 'PROPOSED', roundNumber: 1,
      parentOfferId: null, legalityResult: { legal: true, violations: [], warnings: [{ code: CPU_OFFER_CODE, detail: JSON.stringify({ proposal, expires: '2026-12-23',
        window: 'WEEKLY', motive: 'BUY', proposer: 'B', proposerUtility: 1, userUtility: null }) }] } }).run();
    s.db.insert(inboxMessage).values({ id: `offer-${id}`, date: '2026-12-20', category: 'TRADE', from: 'B front office', subject: 'Trade offer', body: '', actions: [], read: false, resolved: false }).run();
    return { s, id };
  }

  it('permanently hides offers muted at creation and refuses their accept route', async () => {
    const { s, id } = offerFixture();
    setOfferDelivery(s, { enabled: false });
    expect(captureOfferDelivery(s, id)).toBe(false);
    // Fixture originally delivered it; a real muted creation never writes this inbox row.
    s.db.delete(inboxMessage).where(eq(inboxMessage.id, `offer-${id}`)).run();
    setOfferDelivery(s, { enabled: true });
    expect(isMutedOffer(s, id)).toBe(true);
    expect(listCpuOffers(s)).toEqual([]);
    const app = Fastify(); registerTradeRoutes(app, s);
    const before = s.sqlite.serialize();
    try {
      const response = await app.inject({ method: 'POST', url: `/api/trades/offers/${id}/accept` });
      expect(response.statusCode).toBe(409); expect(response.json().code).toBe('OFFER_MUTED');
      expect(s.sqlite.serialize()).toEqual(before);
      const reopened = clone(s); expect(listCpuOffers(reopened)).toEqual([]);
      expect(isMutedOffer(reopened, id)).toBe(true);
      expect(captureOfferDelivery(s, 'future-offer')).toBe(true);
      expect(expireCpuOffers(s, '2026-12-24')).toBe(1);
      expect(s.db.select().from(tradeOffer).where(eq(tradeOffer.id, id)).get()?.status).toBe('EXPIRED');
      expect((s.db.select().from(saveMeta).get()!.settings.cpuOfferDelivery as { mutedOfferIds: string[] }).mutedOfferIds).not.toContain(id);
      expect(listCpuOffers(s)).toEqual([]);
      expect((await app.inject({ method: 'POST', url: `/api/trades/offers/${id}/accept` })).statusCode).toBe(409);
    } finally { await app.close(); }
  });

  it('lists the offer; accepting commits through the user-trade path once, and a replay writes nothing', () => {
    const { s, id } = offerFixture();
    expect(listCpuOffers(s)).toMatchObject([{ id, status: 'PROPOSED', proposerTeamId: 'B', expires: '2026-12-23' }]);
    expect(s.db.select().from(trade).all()).toEqual([]);
    const r = respondToCpuOffer(s, id, 'ACCEPT');
    expect(r).toEqual({ offerId: id, status: 'ACCEPTED', tradeId: `trade-${id}` });
    const t = s.db.select().from(trade).where(eq(trade.id, `trade-${id}`)).get()!;
    expect(t.offerId).toBe(id);
    expect((t.matchingPlan._acceptance as { teamId: string; accepted: boolean })).toMatchObject({ teamId: 'B', accepted: true });
    expect(s.sqlite.prepare("select team_id as t from roster_slot where player_id = 'c'").get()).toEqual({ t: 'B' });
    expect(s.db.select().from(inboxMessage).where(eq(inboxMessage.id, `offer-${id}`)).get()!.resolved).toBe(true);
    const bytes = s.sqlite.serialize();
    expect(respondToCpuOffer(s, id, 'ACCEPT')).toEqual(r);
    expect(s.sqlite.serialize()).toEqual(bytes);
    expect(() => respondToCpuOffer(s, id, 'DECLINE')).toThrow(expect.objectContaining({ code: 'OFFER_CLOSED' }));
  });

  it('declining writes no trade; an expired or no-longer-acceptable offer never executes', () => {
    const declined = offerFixture();
    expect(respondToCpuOffer(declined.s, declined.id, 'DECLINE')).toEqual({ offerId: declined.id, status: 'REJECTED' });
    expect(declined.s.db.select().from(trade).all()).toEqual([]);

    const expired = offerFixture();
    expect(expireCpuOffers(expired.s, '2026-12-23')).toBe(0);
    expect(expireCpuOffers(expired.s, '2026-12-24')).toBe(1);
    expect(expired.s.db.select().from(tradeOffer).get()!.status).toBe('EXPIRED');
    expect(() => respondToCpuOffer(expired.s, expired.id, 'ACCEPT')).toThrow(expect.objectContaining({ code: 'OFFER_CLOSED' }));

    // The CPU team re-evaluates on acceptance: if c is now worth little, it withdraws instead of executing.
    const stale = offerFixture();
    stale.s.db.update(playerSeasonAdvanced).set({ bpm: -3 }).where(eq(playerSeasonAdvanced.playerId, 'c')).run();
    // The stale offer fails with a readable reason, and writes no trade.
    expect(respondToCpuOffer(stale.s, stale.id, 'ACCEPT')).toEqual({ offerId: stale.id, status: 'EXPIRED',
      reason: expect.stringMatching(/^The trade is no longer valid \(COUNTERPARTY_REJECTED\): /) });
    expect(stale.s.db.select().from(trade).all()).toEqual([]);
    expect(stale.s.db.select().from(tradeOffer).get()!.status).toBe('EXPIRED');

    const late = offerFixture();
    late.s.db.update(saveMeta).set({ currentDate: '2026-12-24' }).run();
    expect(respondToCpuOffer(late.s, late.id, 'ACCEPT')).toEqual({ offerId: late.id, status: 'EXPIRED', reason: 'The offer expired after 2026-12-23.' });
    expect(late.s.db.select().from(trade).all()).toEqual([]);
  });

  it('a stale offer is withdrawn when the CPU player has moved since', () => {
    const { s, id } = offerFixture();
    // B's player b changes hands before the user answers: the stored proposal no longer matches the books.
    s.sqlite.exec("UPDATE contract SET team_id='A' WHERE player_id='b'; UPDATE contract_year SET team_id='A' WHERE contract_id IN (SELECT id FROM contract WHERE player_id='b'); UPDATE roster_slot SET team_id='A' WHERE player_id='b'");
    const r = respondToCpuOffer(s, id, 'ACCEPT');
    expect(r).toMatchObject({ offerId: id, status: 'EXPIRED', reason: expect.stringContaining('no longer valid') });
    expect(s.db.select().from(trade).all()).toEqual([]);
  });

  it('lists the offer with labelled assets and a short explanation for the inbox panel', () => {
    const { s, id } = offerFixture();
    const [o] = listCpuOffers(s);
    expect(o).toMatchObject({ id, status: 'PROPOSED', expires: '2026-12-23', motive: 'BUY' });
    expect(o!.assets.map(a => [a.kind, a.from, a.to])).toEqual([['PLAYER', 'B', 'A'], ['PLAYER', 'A', 'B']]);
    expect(o!.assets.every(a => a.label.length > 0)).toBe(true);
    expect(o!.explanation).toMatch(/are buying/);
    expect(o!.explanation).toMatch(/never executes on its own/);
  });
});


describe('P12 trading block generation', () => {
  it('keeps absent and empty settings identical and excludes untouchable assets from user offers', () => {
    const s = realSave(); const empty = clone(s);
    const meta = empty.db.select().from(saveMeta).get()!;
    empty.db.update(saveMeta).set({ settings: { ...meta.settings, tradeMarket: { version: 1, tags: [] } } }).run();
    const tagged = clone(s);
    const players = tagged.sqlite.prepare("SELECT player_id AS id FROM roster_slot WHERE team_id = ? ORDER BY player_id LIMIT 15").all(USER) as { id: string }[];
    const picks = tagged.db.select().from(draftPick).all().filter(p => p.currentOwnerId === USER && !p.extinguished).slice(0, 15);
    for (const p of players) setMarketTag(tagged, { kind: 'PLAYER', assetId: p.id, status: 'UNTOUCHABLE' });
    for (const p of picks) setMarketTag(tagged, { kind: 'PICK', assetId: p.id, status: 'UNTOUCHABLE' });
    expect(strip(runDay(s, rushDays[0]!))).toEqual(strip(runDay(empty, rushDays[0]!)));
    expect(tradeTables(s)).toEqual(tradeTables(empty));
    runDay(tagged, rushDays[0]!);
    const protectedIds = new Set([...players, ...picks].map(p => p.id));
    for (const offer of listCpuOffers(tagged)) for (const asset of offer.assets)
      if (asset.from === USER) expect(protectedIds.has(asset.id)).toBe(false);
    // A transferred pick's old owner's tag must not suppress the new owner's asset.
    const pick = picks.find(p => p.round === 2)!;
    tagged.db.update(draftPick).set({ currentOwnerId: 'LAL' }).where(eq(draftPick.id, pick.id)).run();
    expect(tradeMarketView(tagged).tags.some(t => t.assetId === pick.id)).toBe(false);
    const withStale = cpuPickInventory(tagged, rushDays[0]!, 'REGULAR_SEASON_PRE_DEADLINE');
    const liveMeta = tagged.db.select().from(saveMeta).get()!;
    tagged.db.update(saveMeta).set({ settings: { ...liveMeta.settings, tradeMarket: tradeMarketView(tagged) } }).run();
    expect(cpuPickInventory(tagged, rushDays[0]!, 'REGULAR_SEASON_PRE_DEADLINE')).toEqual(withStale);
    expect(listCpuOffers(tagged).flatMap(o => o.assets).some(a => a.from === USER && a.id === pick.id)).toBe(false);
  }, 60000);
});


describe('P12 offer delivery world isolation', () => {
  it('preserves CPU generation, transaction replay hashes and world ownership with delivery on or off', () => {
    const enabled = realSave(); const muted = clone(enabled);
    setOfferDelivery(muted, { enabled: false });
    for (const date of rushDays.slice(0, 3)) {
      expect(strip(runDay(enabled, date))).toEqual(strip(runDay(muted, date)));
      const hash = (s: SaveHandle) => createHash('sha256').update(tradeTables(s)).digest('hex');
      expect(hash(muted)).toBe(hash(enabled));
      expect(listCpuOffers(muted)).toEqual([]);
      expect(muted.db.select().from(inboxMessage).all().filter(m => m.id.startsWith('offer-'))).toEqual([]);
    }
    const offers = muted.db.select().from(tradeOffer).all().filter(o => o.isUserInvolved && o.id.startsWith('cpuoffer-'));
    setOfferDelivery(muted, { enabled: true });
    for (const o of offers) expect(isMutedOffer(muted, o.id)).toBe(true);
    expect(listCpuOffers(muted)).toEqual([]);
  }, 60000);
});
