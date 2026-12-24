import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { contract, game, gameRosterCommit, inboxMessage, playerGameLog, injury, moraleEventLog, moraleState, openSaveDb, player, rosterSlot, saveMeta, type SaveHandle } from '@nba/schema';
import { and, eq, gte, isNull, or, sql } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { advance, ensureSchedule } from '../season/loop.js';
import { capYearOf } from '../roster/waive.js';
import { contractPromises, evaluateContractPromises, parsePromiseTerms, promiseCredibility, promiseWindowStart, recordContractPromise, reputationOf } from './contractPromises.js';
import { APPEAL_SPAN, appealOf, offerScores, priorityWeights } from './playerPriorities.js';

const TEAM = 'BOS';
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const today = (s: SaveHandle) => s.db.select().from(saveMeta).get()!.currentDate;

describe('contract minutes promise terms', () => {
  it('accepts only the explicit rotation terms', () => {
    expect(parsePromiseTerms(undefined)).toBeNull();
    expect(parsePromiseTerms({ kind: 'ROTATION_MINUTES', minutes: 25 })).toEqual({ kind: 'ROTATION_MINUTES', minutes: 25 });
    for (const bad of [{ kind: 'ROTATION_MINUTES', minutes: 22 }, { kind: 'STARTING_SPOT', minutes: 20 }, { kind: 'ROTATION_MINUTES', minutes: 20, games: 5 }, 'x']) expect(() => parsePromiseTerms(bad)).toThrow();
    expect(promiseWindowStart('2026-07-08', 2026)).toBe(promiseWindowStart('2026-07-08', 2026)); // deterministic
  });
});

describe.skipIf(!existsSync(DEFAULT_LEAGUE))('contract minutes promise lifecycle on a disposable save', { timeout: 600_000 }, () => {
  it('keeps, breaks, and closes on injury, trade and release, exactly once, across retry, reopen and restore', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-promise-')); dirs.push(dir);
    const path = join(dir, 'p.sqlite');
    let s: SaveHandle = createSaveFromLeague(path, JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')), { name: 'P', saveSeed: 7, userTeamId: TEAM });
    ensureSchedule(s);
    const date = today(s), season = capYearOf(date);
    const live = s.db.select({ id: contract.id, playerId: contract.playerId, status: player.injuryStatus }).from(contract).innerJoin(player, eq(player.personId, contract.playerId))
      .innerJoin(rosterSlot, eq(rosterSlot.playerId, contract.playerId))
      .where(and(eq(contract.teamId, TEAM), sql`${contract.type} != 'TWO_WAY'`, isNull(contract.terminatedDate), eq(rosterSlot.slotType, 'STANDARD'))).all()
      .filter((k) => !/^out/i.test(k.status));
    // Roster order is the import's depth order: the first is a starter, the last a deep bench player.
    const [starter, other1, other2, other3] = live, bench = live.at(-1)!;
    const make = (k: (typeof live)[number], minutes: 15 | 20 | 25 | 30) =>
      s.sqlite.transaction(() => recordContractPromise(s, { terms: { kind: 'ROTATION_MINUTES', minutes }, playerId: k.playerId, teamId: TEAM, contractId: k.id, date, startSeason: season }, { games: 4, minEligible: 2 }))();
    const kept = make(starter!, 15), broken = make(bench, 30), hurt = make(other1!, 15), traded = make(other2!, 15), released = make(other3!, 15);
    expect(make(starter!, 15)).toEqual(kept); // retry: same contract, same record
    expect(() => recordContractPromise(s, { terms: { kind: 'ROTATION_MINUTES', minutes: 15 }, playerId: 'x', teamId: TEAM, contractId: 'y', date, startSeason: season })).toThrow(/inside the agreement transaction/);

    // Injury for the whole window: no eligible games. Trade and release before the window ends.
    s.db.insert(injury).values({ id: `inj-p-${other1!.playerId}`, playerId: other1!.playerId, class: 'MODERATE', bodyPart: 'Knee', gameId: null, dateOccurred: date, expectedReturn: '2099-01-01', actualReturn: null, permanentEffects: null, earlyReturnOverride: false }).run();
    s.db.update(player).set({ injuryStatus: 'Out (knee)' }).where(eq(player.personId, other1!.playerId)).run();
    s.db.update(contract).set({ teamId: 'UTA' }).where(eq(contract.id, other2!.id)).run();
    s.db.update(rosterSlot).set({ teamId: 'UTA' }).where(eq(rosterSlot.playerId, other2!.playerId)).run();
    s.db.update(contract).set({ terminatedDate: date }).where(eq(contract.id, other3!.id)).run();
    s.db.delete(rosterSlot).where(eq(rosterSlot.playerId, other3!.playerId)).run();

    const windowFinal = () => s.db.select().from(game).where(and(eq(game.status, 'FINAL'), eq(game.seasonType, 'REGULAR_SEASON'), gte(game.date, kept.windowStart), or(eq(game.homeTeamId, TEAM), eq(game.awayTeamId, TEAM)))).all().length;
    for (let g = 0; windowFinal() < 4 && g < 20; g++) advance(s, 'day');
    advance(s, 'day');
    const p = contractPromises(s);
    expect(p[traded.id]).toMatchObject({ status: 'INTERRUPTED', evaluation: { reason: expect.stringMatching(/traded/) } });
    expect(p[released.id]).toMatchObject({ status: 'INTERRUPTED', evaluation: { reason: expect.stringMatching(/released/) } });
    expect(p[hurt.id]).toMatchObject({ status: 'INTERRUPTED', evaluation: { eligibleGames: 0, reason: expect.stringMatching(/too few/) } });
    expect(p[kept.id]!.evaluation!.windowGames).toBe(4);
    expect(p[kept.id]).toMatchObject({ status: 'KEPT' });
    expect(p[kept.id]!.evaluation!.average!).toBeGreaterThanOrEqual(15);
    expect(p[broken.id]).toMatchObject({ status: 'BROKEN' });
    // Step 3: kept raises trust, broken lowers it; interruptions leave morale alone; one event per promise.
    const trust = (pid: string) => s.db.select().from(moraleState).where(eq(moraleState.playerId, pid)).get()?.components.MANAGEMENT_TRUST;
    expect(trust(starter!.playerId)!).toBeGreaterThan(0);
    expect(trust(bench.playerId)!).toBeLessThan(0);
    const events = () => s.db.select().from(moraleEventLog).where(eq(moraleEventLog.eventKind, 'CONTRACT_PROMISE_RESOLVED')).all();
    expect(events().map((e) => e.playerId).sort()).toEqual([starter!.playerId, bench.playerId].sort());
    for (const k of [other1!, other2!, other3!]) expect(trust(k.playerId) ?? 0).toBe(0);
    expect(reputationOf(s, TEAM)).toMatchObject({ kept: 1, broken: 1 });
    const results = () => s.db.select().from(inboxMessage).all().filter((m) => m.id.startsWith('promise-result-')).length;
    expect(results()).toBe(5); // one result per promise made by the managed team
    // Duplicate finalization: re-running the evaluator or advancing again changes nothing.
    const snapshot = JSON.stringify(contractPromises(s));
    s.sqlite.transaction(() => evaluateContractPromises(s, today(s)))();
    advance(s, 'day');
    expect(JSON.stringify(contractPromises(s))).toBe(snapshot);
    expect(events()).toHaveLength(2);
    expect(reputationOf(s, TEAM)).toMatchObject({ kept: 1, broken: 1 });
    const inbox = results();

    // Reopen from disk and restore from a copy: identical records, no new results.
    s.close();
    s = openSaveDb(path);
    expect(JSON.stringify(contractPromises(s))).toBe(snapshot);
    s.close();
    const copy = join(dir, 'restore.sqlite');
    copyFileSync(path, copy);
    const r = openSaveDb(copy);
    expect(JSON.stringify(contractPromises(r))).toBe(snapshot);
    advance(r, 'day');
    expect(JSON.stringify(contractPromises(r))).toBe(snapshot);
    expect(r.db.select().from(inboxMessage).all().filter((m) => m.id.startsWith('promise-result-')).length).toBe(inbox);
    expect(r.db.select().from(moraleEventLog).where(eq(moraleEventLog.eventKind, 'CONTRACT_PROMISE_RESOLVED')).all()).toHaveLength(2);
    expect(reputationOf(r, TEAM)).toMatchObject({ kept: 1, broken: 1 });
    // The daily morale update rebuilds reasons; the promise reason survives it (both outcomes, after more days).
    const reasons = (pid: string) => r.db.select().from(moraleState).where(eq(moraleState.playerId, pid)).get()!.reasons ?? [];
    expect(reasons(bench.playerId).join(' ')).toMatch(/broken minutes promise|broke its minutes promise/);
    expect(reasons(starter!.playerId).join(' ')).toMatch(/kept a minutes promise|kept its minutes promise/);
    // Evidence rule: a logged DNP counts as zero; an able receipt without a reconciled log is unknown, never zero.
    const k4 = live[4]!;
    const late = r.sqlite.transaction(() => recordContractPromise(r, { terms: { kind: 'ROTATION_MINUTES', minutes: 15 }, playerId: k4.playerId, teamId: TEAM, contractId: k4.id, date, startSeason: season }, { games: 4, minEligible: 2 }))();
    const wins = r.db.select({ id: game.id }).from(game).where(and(eq(game.status, 'FINAL'), eq(game.seasonType, 'REGULAR_SEASON'), gte(game.date, late.windowStart), or(eq(game.homeTeamId, TEAM), eq(game.awayTeamId, TEAM)))).orderBy(game.date, game.id).all().slice(0, 4).map((g) => g.id);
    const able = r.db.select().from(gameRosterCommit).where(and(eq(gameRosterCommit.teamId, TEAM))).all().filter((c) => wins.includes(c.gameId) && c.designations.some((d) => d.playerId === k4.playerId && d.canPlay)).map((c) => c.gameId);
    expect(able.length).toBeGreaterThanOrEqual(2);
    r.db.delete(playerGameLog).where(and(eq(playerGameLog.playerId, k4.playerId), eq(playerGameLog.gameId, able[0]!))).run();
    r.db.update(playerGameLog).set({ secondsPlayedDs: 0, dnpReason: "Coach's decision" }).where(and(eq(playerGameLog.playerId, k4.playerId), eq(playerGameLog.gameId, able[1]!))).run();
    const [ev] = r.sqlite.transaction(() => evaluateContractPromises(r, today(r)))().filter((x) => x.id === late.id);
    expect(ev!.evaluation).toMatchObject({ unknownGames: 1, eligibleGames: able.length - 1 });
    r.close();
  });

  it('a promise raises the role he expects when comparing qualifying offers', () => {
    const w = priorityWeights({ age: 24, ovr: 72, mpg: 12, injuriesLastTwoSeasons: 0 });
    const bench = offerScores({ roleRank: 12, teamWinPct: 0.5, years: 2 });
    const promised = { ...bench, ROLE: 0.85 };
    expect(appealOf(w, promised).multiplier).toBeGreaterThan(appealOf(w, bench).multiplier);
  });

  it('a broken-promise record discounts later promises, bounded, and never outweighs clearly more money', () => {
    expect(promiseCredibility({ kept: 0, broken: 0, appliedIds: [] })).toBe(1);
    expect(promiseCredibility({ kept: 2, broken: 1, appliedIds: [] })).toBe(1);
    expect(promiseCredibility({ kept: 0, broken: 1, appliedIds: [] })).toBe(0.75);
    expect(promiseCredibility({ kept: 0, broken: 9, appliedIds: [] })).toBe(0.5);
    const w = priorityWeights({ age: 24, ovr: 72, mpg: 12, injuriesLastTwoSeasons: 0 });
    const base = offerScores({ roleRank: 12, teamWinPct: 0.5, years: 2 });
    const full = appealOf(w, { ...base, ROLE: 1 }).multiplier, doubted = appealOf(w, { ...base, ROLE: base.ROLE + (1 - base.ROLE) * 0.5 }).multiplier;
    expect(doubted).toBeLessThan(full);
    // Any comparison factor is bounded by ±APPEAL_SPAN/2, so an offer worth more than that ratio more always ranks first.
    const plain = appealOf(w, base).multiplier;
    expect(full / plain).toBeLessThan((1 + APPEAL_SPAN / 2) / (1 - APPEAL_SPAN / 2));
  });
});
