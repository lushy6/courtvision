import { buildLeagueCalendar } from '@nba/cba';
import { contract, game, gameRosterCommit, inboxMessage, moraleEventLog, moraleState, playerGameLog, rosterSlot, type SaveHandle } from '@nba/schema';
import { and, asc, eq, gte, inArray, or } from 'drizzle-orm';
import { personNames } from '../roster/hardshipAlerts.js';
import { savedMetaColumns, savedSettings, updateSettingsNamespace } from '../save/settingsMemo.js';

/**
 * Plan 2 step 2: one optional rotation/minutes promise per agreement (CourtVision convention, not a CBA term).
 * Terms are explicit: he averages at least `minutes` per eligible game over the team's first `windowGames`
 * regular-season games of the contract's first season on or after the window start. A game is eligible only when the saved roster receipt
 * lists him as able to play and his game log settles the game (minutes, or a recorded DNP that counts as zero);
 * injured, unavailable and unreconciled games are excluded. Fewer than `minEligible`
 * eligible games closes the promise INTERRUPTED (no verdict). A trade or release before the window completes
 * also closes it INTERRUPTED with the reason. Each promise is written atomically with its contract and resolved
 * exactly once; evaluation reads only saved receipts and game logs, so reload, restore and replay agree.
 */
export const PROMISE_NAMESPACE = 'contractPromises';
export const PROMISE_MINUTES = [15, 20, 25, 30] as const;
export const PROMISE_WINDOW_GAMES = 20;
export const PROMISE_MIN_ELIGIBLE = 10;

export interface PromiseTerms { kind: 'ROTATION_MINUTES'; minutes: (typeof PROMISE_MINUTES)[number] }
export type PromiseStatus = 'ACTIVE' | 'KEPT' | 'BROKEN' | 'INTERRUPTED';
export interface ContractPromise extends PromiseTerms {
  id: string; playerId: string; teamId: string; contractId: string; madeDate: string; season: number; windowStart: string;
  windowGames: number; minEligible: number; status: PromiseStatus; resolvedDate: string | null;
  evaluation: { windowGames: number; eligibleGames: number; unknownGames: number; minutes: number; average: number | null; reason: string } | null;
}
type Namespace = { promises?: Record<string, ContractPromise>; pendingExtension?: Record<string, PromiseTerms>; reputation?: Record<string, Reputation> };
/** Per-save only: how often this team kept or broke minutes promises (interruptions never count). */
export interface Reputation { kept: number; broken: number; appliedIds: string[] }

/** Bounded consequences (step 3). Trust moves the saved MANAGEMENT_TRUST morale component; morale moves once. */
export const PROMISE_CONSEQUENCES = { KEPT: { trust: 0.35, morale: 4 }, BROKEN: { trust: -0.5, morale: -8 } } as const;
export const reputationOf = (save: SaveHandle, teamId: string): Reputation =>
  ((savedSettings(save)[PROMISE_NAMESPACE] as Namespace | undefined)?.reputation?.[teamId]) ?? { kept: 0, broken: 0, appliedIds: [] };
/** How much a new promise from this team is believed: a record of broken promises discounts it, never below half. */
/**
 * F2: the managed GM's reputation as a bounded tiebreaker among competing free-agent offers. Each net kept promise is
 * worth 0.5% of offer value, capped at +/-2%, so it decides only near-ties and never overturns a clearly better offer.
 */
export const REPUTATION_TIEBREAK_CAP = 0.02;
export const reputationTiebreak = (r: Reputation) => 1 + Math.max(-REPUTATION_TIEBREAK_CAP, Math.min(REPUTATION_TIEBREAK_CAP, (r.kept - r.broken) * 0.005));
export const promiseCredibility = (r: Reputation) => r.broken > r.kept ? Math.max(0.5, 1 - 0.25 * (r.broken - r.kept)) : 1;
const bandOf = (m: number) => m >= 85 ? 'ECSTATIC' as const : m >= 70 ? 'HAPPY' as const : m >= 55 ? 'CONTENT' as const : m >= 40 ? 'UNSETTLED' as const : m >= 25 ? 'UNHAPPY' as const : 'FURIOUS' as const;
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** Applies a KEPT/BROKEN outcome once (stable id per promise). INTERRUPTED changes nothing. */
function applyConsequences(save: SaveHandle, p: ContractPromise, date: string) {
  if (p.status !== 'KEPT' && p.status !== 'BROKEN') return;
  const eventId = `contract-promise:${p.id}`;
  if (save.db.select({ id: moraleEventLog.id }).from(moraleEventLog).where(eq(moraleEventLog.eventId, eventId)).get()) return;
  const c = PROMISE_CONSEQUENCES[p.status];
  const old = save.db.select().from(moraleState).where(eq(moraleState.playerId, p.playerId)).get();
  const before = old?.morale ?? 60, morale = Math.round(clamp(before + c.morale, 0, 100));
  const trust = clamp((old?.components.MANAGEMENT_TRUST ?? 0) + c.trust, -1, 1);
  const reason = p.status === 'KEPT' ? 'The front office kept its minutes promise.' : 'The front office broke its minutes promise.';
  const values = { date: old && old.date > date ? old.date : date, morale, band: bandOf(morale), components: { ...(old?.components ?? {}), MANAGEMENT_TRUST: trust }, reasons: [...(old?.reasons ?? []).filter((r) => !/minutes promise/.test(r)), reason] };
  if (old) save.db.update(moraleState).set(values).where(eq(moraleState.id, old.id)).run();
  else save.db.insert(moraleState).values({ id: `promise-morale:${p.playerId}`, playerId: p.playerId, ...values }).run();
  save.db.insert(moraleEventLog).values({ id: eventId, eventId, eventKind: 'CONTRACT_PROMISE_RESOLVED', date, playerId: p.playerId, teamId: p.teamId,
    payload: { promiseId: p.id, status: p.status, moraleBefore: before, moraleAfter: morale, trustAfter: trust, method: 'CONTRACT_PROMISE_CONSEQUENCES_V1' }, consumedAt: `${date}T00:00:00.000Z` }).run();
  updateSettingsNamespace(save, PROMISE_NAMESPACE, (v) => {
    const cur = (v ?? {}) as Namespace, r = cur.reputation?.[p.teamId] ?? { kept: 0, broken: 0, appliedIds: [] };
    if (r.appliedIds.includes(p.id)) return cur;
    const next = { kept: r.kept + (p.status === 'KEPT' ? 1 : 0), broken: r.broken + (p.status === 'BROKEN' ? 1 : 0), appliedIds: [...r.appliedIds, p.id] };
    return { ...cur, reputation: { ...(cur.reputation ?? {}), [p.teamId]: next } };
  });
}

export function contractPromises(save: SaveHandle): Record<string, ContractPromise> {
  return ((savedSettings(save)[PROMISE_NAMESPACE] as Namespace | undefined)?.promises) ?? {};
}
const put = (save: SaveHandle, p: ContractPromise) =>
  updateSettingsNamespace(save, PROMISE_NAMESPACE, (v) => { const cur = (v ?? {}) as Namespace; return { ...cur, promises: { ...(cur.promises ?? {}), [p.id]: p } }; });

/** Extension offers: the promise terms travel with the pending offer (same transaction as the offer row). */
export function recordPendingExtensionPromise(save: SaveHandle, offerId: string, terms: PromiseTerms) {
  if (!save.sqlite.inTransaction) throw new Error('A pending extension promise is written only with its offer');
  updateSettingsNamespace(save, PROMISE_NAMESPACE, (v) => { const cur = (v ?? {}) as Namespace; return { ...cur, pendingExtension: { ...(cur.pendingExtension ?? {}), [offerId]: terms } }; });
}
export const pendingExtensionPromise = (save: SaveHandle, offerId: string): PromiseTerms | null =>
  ((savedSettings(save)[PROMISE_NAMESPACE] as Namespace | undefined)?.pendingExtension?.[offerId]) ?? null;

/** Validates optional promise terms from a request body; undefined/null means no promise. */
export function parsePromiseTerms(raw: unknown): PromiseTerms | null {
  if (raw === undefined || raw === null) return null;
  const o = raw as Partial<PromiseTerms>;
  if (typeof o !== 'object' || Array.isArray(o) || o.kind !== 'ROTATION_MINUTES' || !PROMISE_MINUTES.includes(o.minutes as never) || Object.keys(o).some((k) => k !== 'kind' && k !== 'minutes')) {
    throw new Error(`promise must be { kind: 'ROTATION_MINUTES', minutes: ${PROMISE_MINUTES.join(' | ')} }.`);
  }
  return { kind: 'ROTATION_MINUTES', minutes: o.minutes! };
}

/** The role score a promise guarantees when he weighs the offer (more promised minutes, a firmer role). */
export const promisedRoleScore = (t: PromiseTerms | null | undefined) => !t ? null : t.minutes >= 30 ? 1 : t.minutes >= 25 ? 0.85 : t.minutes >= 20 ? 0.7 : 0.55;

/** The window opens at the later of the day after signing and the first regular-season day of the contract's first season. */
export function promiseWindowStart(signedDate: string, startSeason: number): string {
  const next = new Date(`${signedDate}T00:00:00Z`); next.setUTCDate(next.getUTCDate() + 1);
  const day = next.toISOString().slice(0, 10), rs = buildLeagueCalendar(startSeason).keyDates.regularSeasonStart;
  return day > rs ? day : rs;
}

/** Write inside the agreement's transaction (same commit as the contract). Idempotent per contract. */
export function recordContractPromise(save: SaveHandle, input: { terms: PromiseTerms; playerId: string; teamId: string; contractId: string; date: string; startSeason: number },
  window: { games?: number; minEligible?: number } = {}): ContractPromise {
  if (!save.sqlite.inTransaction) throw new Error('A contract promise is written only inside the agreement transaction');
  const id = `promise-${input.contractId}`;
  const prior = contractPromises(save)[id];
  if (prior) return prior;
  const p: ContractPromise = { id, ...input.terms, playerId: input.playerId, teamId: input.teamId, contractId: input.contractId, madeDate: input.date, season: input.startSeason,
    windowStart: promiseWindowStart(input.date, input.startSeason), windowGames: window.games ?? PROMISE_WINDOW_GAMES, minEligible: window.minEligible ?? PROMISE_MIN_ELIGIBLE,
    status: 'ACTIVE', resolvedDate: null, evaluation: null };
  put(save, p);
  return p;
}

/** Window progress from saved receipts and logs only (shared by the evaluator and the player card). */
export function promiseProgress(save: SaveHandle, p: ContractPromise) {
    const games = save.db.select({ id: game.id, date: game.date, status: game.status }).from(game)
      .where(and(eq(game.season, p.season), eq(game.seasonType, 'REGULAR_SEASON'), gte(game.date, p.windowStart), or(eq(game.homeTeamId, p.teamId), eq(game.awayTeamId, p.teamId))))
      .orderBy(asc(game.date), asc(game.id)).all().slice(0, p.windowGames);
    const final = games.filter((g) => g.status === 'FINAL');
    const t = (() => {
      const ids = final.map((g) => g.id);
      const receipts = ids.length ? save.db.select({ gameId: gameRosterCommit.gameId, d: gameRosterCommit.designations }).from(gameRosterCommit)
        .where(and(inArray(gameRosterCommit.gameId, ids), eq(gameRosterCommit.teamId, p.teamId))).all() : [];
      const able = new Set(receipts.filter((r) => (r.d as { playerId: string; canPlay: boolean }[]).some((x) => x.playerId === p.playerId && x.canPlay)).map((r) => r.gameId));
      // A game counts only when the record settles it: a log with minutes, or a logged DNP (zero). An able receipt
      // without a reconciled log is unknown evidence and is left out, never counted as zero.
      const logs = able.size ? save.db.select({ gameId: playerGameLog.gameId, s: playerGameLog.secondsPlayedDs, dnp: playerGameLog.dnpReason }).from(playerGameLog)
        .where(and(eq(playerGameLog.playerId, p.playerId), inArray(playerGameLog.gameId, [...able]))).all().filter((l) => l.s > 0 || l.dnp !== null) : [];
      const eligible = logs.length;
      const minutes = logs.reduce((a, l) => a + l.s, 0) / 600;
      return { windowGames: final.length, eligibleGames: eligible, unknownGames: able.size - eligible, minutes: Math.round(minutes * 10) / 10, average: eligible ? Math.round((minutes / eligible) * 10) / 10 : null };
    })();
    return { games, final, ...t };
}

/** Daily: resolve each ACTIVE promise at most once. Call inside the day's transaction. */
export function evaluateContractPromises(save: SaveHandle, date: string): ContractPromise[] {
  const active = Object.values(contractPromises(save)).filter((p) => p.status === 'ACTIVE').sort((a, b) => a.id.localeCompare(b.id));
  const out: ContractPromise[] = [];
  for (const p of active) {
    const pr = promiseProgress(save, p), games = pr.games, final = pr.final;
    const k = save.db.select({ teamId: contract.teamId, end: contract.terminatedDate }).from(contract).where(eq(contract.id, p.contractId)).get();
    const slot = save.db.select({ teamId: rosterSlot.teamId }).from(rosterSlot).where(eq(rosterSlot.playerId, p.playerId)).get();
    // The window is the first `windowGames` games of that season from the start (fewer if the season ends first);
    // the whole season schedule exists once generated, so it is complete when every window game is final.
    const complete = games.length > 0 && final.length === games.length;
    let status: PromiseStatus | null = null, reason = '';
    const t = { windowGames: pr.windowGames, eligibleGames: pr.eligibleGames, unknownGames: pr.unknownGames, minutes: pr.minutes, average: pr.average };
    if (!k || k.end || !slot || slot.teamId !== p.teamId) {
      status = 'INTERRUPTED';
      reason = !slot ? 'He was released before the window ended; the promise cannot be evaluated.' : slot.teamId !== p.teamId ? 'He was traded before the window ended; the promise cannot be evaluated.' : 'His contract ended before the window ended; the promise cannot be evaluated.';
    } else if (complete) {
      if (t.eligibleGames < p.minEligible) { status = 'INTERRUPTED'; reason = `Only ${t.eligibleGames} of ${t.windowGames} window games were eligible (minimum ${p.minEligible}); injuries or unavailability left too few to judge${t.unknownGames ? ` (${t.unknownGames} without a reconciled game record)` : ''}.`; }
      else if (t.average! >= p.minutes) { status = 'KEPT'; reason = `Kept: ${t.average} minutes per eligible game over ${t.eligibleGames} games (promised ${p.minutes}).`; }
      else { status = 'BROKEN'; reason = `Broken: ${t.average} minutes per eligible game over ${t.eligibleGames} games (promised ${p.minutes}).`; }
    }
    if (!status) continue;
    const done: ContractPromise = { ...p, status, resolvedDate: date, evaluation: { ...t, reason } };
    put(save, done);
    applyConsequences(save, done, date);
    out.push(done);
    if (p.teamId === savedMetaColumns(save).userTeamId) {
      const name = personNames(save, [p.playerId]).get(p.playerId) ?? p.playerId;
      save.db.insert(inboxMessage).values({ id: `promise-result-${p.id}`, date, category: 'AGENT', from: `${name}'s agent`, fromPersonId: null,
        subject: `${name}: minutes promise ${status === 'KEPT' ? 'kept' : status === 'BROKEN' ? 'broken' : 'closed without a verdict'}`, body: reason, actions: [], read: false, resolved: false })
        .onConflictDoNothing().run();
    }
  }
  return out;
}

/** What the user is shown before offering: terms, window, counting rules and how it can end (no figures beyond the terms). */
export function promiseDisclosure(t: PromiseTerms, signedDate: string, startSeason: number) {
  const windowStart = promiseWindowStart(signedDate, startSeason);
  return {
    windowStart, windowGames: PROMISE_WINDOW_GAMES, minEligible: PROMISE_MIN_ELIGIBLE,
    summary: `At least ${t.minutes} minutes per game he is available for, over your first ${PROMISE_WINDOW_GAMES} regular-season games from ${windowStart} (if signed today).`,
    rules: [
      'Games he is injured or unavailable for do not count. A game he is available for but does not play counts as zero minutes.',
      `At least ${PROMISE_MIN_ELIGIBLE} counted games are needed for a verdict; otherwise the promise closes without one.`,
      'A trade or release before the window ends closes the promise without a verdict.',
      'Kept or broken promises affect his morale and your reputation with players in this save.',
    ],
  };
}

/** Player card: every minutes promise made to this player, with live progress while active. */
export function playerPromiseView(save: SaveHandle, playerId: string) {
  return Object.values(contractPromises(save)).filter((p) => p.playerId === playerId).sort((a, b) => b.madeDate.localeCompare(a.madeDate) || a.id.localeCompare(b.id)).map((p) => {
    const pr = p.status === 'ACTIVE' ? promiseProgress(save, p) : null;
    return { id: p.id, teamId: p.teamId, minutes: p.minutes, madeDate: p.madeDate, windowStart: p.windowStart, windowGames: p.windowGames, minEligible: p.minEligible,
      status: p.status, resolvedDate: p.resolvedDate,
      progress: pr ? { gamesPlayed: pr.windowGames, countedGames: pr.eligibleGames, unknownGames: pr.unknownGames, average: pr.average } : null,
      result: p.evaluation?.reason ?? null };
  });
}
