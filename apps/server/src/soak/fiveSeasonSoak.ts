import { buildLeagueCalendar } from '@nba/cba';
import { openSaveDb, type SaveHandle } from '@nba/schema';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { buildHost } from '../host.js';
import { acknowledgeContractReminders } from './deadlinePolicy.js';
import { declineDraftOffers } from './draftOfferPolicy.js';
import { DEFAULT_LEAGUE, REPO_ROOT } from '../paths.js';
import { captureBaseline, checkInvariants, type Baseline, leagueSnapshot, outcomesHash, rosterCountsAt, saveClock, tableCount, tableRows, type Check } from './invariants.js';
import { reportingSnapshot, seasonReport, unsignedStarsSnapshot, wholeRunReport, type SeasonReport } from './reporting.js';

/**
 * Five-season soak (Lane E slice 3, Phase 5). Measurement only.
 *
 * A fresh opening-night save from the approved dataset is driven through complete seasons using
 * ONLY the host's public HTTP routes (`fastify.inject`, the same handlers the UI calls): /advance,
 * /offseason/*, /draft/*, /pick-rulings, /trades/*. There is no debug SQL, no direct table write,
 * no injected readiness and no test-only provider. Invariants and metrics are read through a
 * separate read-only connection between requests.
 *
 * AUTO-GM POLICY (deterministic; the only user-team decisions the soak makes):
 *  1. Season: advance by month. No live games, no game-plan changes.
 *  2. Trade probe, once in season (first stop on/after Dec 16, before the deadline) and once in the
 *     offseason (first day on/after Aug 1): for each CPU team in id order, offer the user's k-th most
 *     expensive standard player (k = (team index + season) mod n) for the CPU standard player whose cap
 *     hit is nearest within 80–125%. On each side the pool is the healthy players with yearsLeft = 1
 *     (what the provisional trade evaluator can value) when any exist, otherwise every standard player.
 *     Validate; commit only when the server says committable.
 *  3. Team options: exercise every pending user team option; if the server refuses, decline it.
 *  4. Qualifying offers: tender when the server states exact terms, otherwise decline.
 *  5. Incoming offer sheets: match when the server's preview says matching is legal, else decline.
 *  6. Draft: simulate to the user's pick; take the first available prospect in the media-board order.
 *     If the clock is blocked by source-ambiguous pick conditions, issue one explicit USER_RULING that
 *     retains every pending pick with its reported holder (the same ruling the host test documents).
 *  7. Draft rights: sign first-round rights at the default scale while the user has <15 standard
 *     contracts for next season; retain every other right.
 *  8. Free agency: while the user has <14 next-season standard contracts (counting pending offers),
 *     offer one-year MINIMUM deals to unsigned, unrestricted free agents in overall order, at most once
 *     per player per 7 days and three times per player per offseason. 8b: if a payroll line refused
 *     a minimum (ILLEGAL_OFFER) and the user is still short, renounce the largest unrenounced cap hold
 *     on one of its own unsigned free agents (one per day).
 *  9. Offseason calendar: advance one day at a time; at ROLLOVER_REQUIRED start the next season only
 *     if the real rollover readiness says it can. 9b: after the rollover (retirements run inside it and only CPU teams
 *     are refilled), while the user has <14 standard contracts, sign minimums from the public free-agent market.
 * 10. Explicitly dismiss active contract deadline reminders through the public inbox route; no contract
 *     decision/term is changed by acknowledgement. Other USER_DECISIONS_PENDING blockers remain authoritative.
 * 11. Draft-night CPU offers are explicitly declined through public trade-offer response routes; no real-time wait.
 * Anything else that stops the calendar, a non-2xx advance/rollover, a thrown error or a failed
 * invariant stops the soak and is recorded as the blocker.
 */

export const SOAK_POLICY_VERSION = 'AUTO_GM_V3';
const USER_TEAM = 'CHI';
const MAX_OFFSEASON_DAYS = 200;

export interface SoakOptions {
  seed: number;
  seasons: number;
  workDir: string;
  teamId?: string;
  trades?: boolean;
  log?: (line: string) => void;
}

export interface BoundaryRecord { label: string; season: number; date: string; hash: string; checks: Check[]; ms: number }
export interface TradeAttempt { season: number; window: 'IN_SEASON' | 'OFFSEASON'; date: string; partner: string; give: string; get: string;
  outcome: 'COMMITTED' | 'REJECTED' | 'ERROR' | 'NO_SALARY_MATCH'; codes: string[];
  acceptance?: { accepted: boolean; direction: string; utility: number; minimumEdge: number; incomingValue: number; outgoingValue: number; needDelta: number; failedChecks: string[] } }
export interface Blocker { season: number; date: string; phase: string; where: string; code: string; detail: string; request?: unknown; response?: unknown }
export interface SeasonMetrics {
  diagnostics?: SeasonReport;
  season: number; wallMs: number; dbBytes: number; champion: string | null;
  games: { regular: number; playIn: number; playoffs: number };
  wins: { min: number; max: number; mean: number; sd: number; byTeam: Record<string, number> };
  ratingSpread: { min: number; max: number; sd: number } | null;
  payroll: { min: number; median: number; max: number; overTax: number; overApron1: number; overApron2: number; underFloor: number; underCap: number } | null;
  trades: { attempted: number; committed: number; noMatch: number; rejectionCodes: Record<string, number> };
  ledger: Record<string, number>;
  faSignings: number; offerSheets: Record<string, number>; rookies: { drafted: number; rookieScaleSigned: number };
  retirements: number; injuries: number;
  autoGm: Record<string, number>;
  /**
   * Wall time of the season's own months (finals included) and of each offseason calendar phase
   * (Item 10 / offseason-perf): days and ms per phase, where a day's cost is the auto-GM's reads and
   * decisions, any trade probe, draft or rollover it triggers, and the advance itself; keyed by the
   * phase the day started in.
   */
  timing?: { seasonMs: number; offseasonMs: number; offseasonPhases: Record<string, { days: number; ms: number }> };
  /** True when the soak stopped inside this season: deltas cover only the part before the stop. */
  partial?: boolean;
}
export interface SoakResult {
  diagnostics?: ReturnType<typeof wholeRunReport>;
  diagnosticErrors?: string[];
  seed: number; policy: string; teamId: string; seasonsTarget: number; seasonsCompleted: number;
  blocker: Blocker | null; boundaries: BoundaryRecord[]; seasons: SeasonMetrics[]; trades: TradeAttempt[];
  wallMs: number; saveFile: string; datasetSha256: string; baseline?: Baseline;
  /** Largest process RSS sampled after each monthly advance and offseason day (Item 10 measurement). */
  peakRssBytes?: number;
}

const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
export const APPROVED_DATASET_SHA256 = /DATASET_SHA256 = '([a-f0-9]{64})'/.exec(readFileSync(join(REPO_ROOT, 'scripts/verify-dataset.mjs'), 'utf8'))![1]!;

class SoakStop extends Error { constructor(readonly blocker: Omit<Blocker, 'season' | 'date' | 'phase'>) { super(blocker.detail); } }

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * AUTO_GM_V1 trade-probe pairing (policy step 2), shared with the read-only `cli/tradeProbe.ts`.
 * `pool: 'EVALUABLE_V1'` keeps the soak's original preference for healthy one-year players (what the
 * pre-B9 evaluator could value); `'ALL'` uses every standard player, to measure valuation coverage.
 */
export function probePair(index: number, season: number, mineRows: Json[], theirRows: Json[], pool: 'EVALUABLE_V1' | 'ALL' = 'EVALUABLE_V1'): { give?: Json; get?: Json; code?: 'USER_HAS_NO_STANDARD_PLAYER' | 'NO_SALARY_MATCH' } {
  const standard = (rows: Json[]) => rows.filter(p => p.slotType !== 'TWO_WAY' && p.capHit > 0 && p.contractType !== 'TWO_WAY')
    .sort((a, b) => b.capHit - a.capHit || a.id.localeCompare(b.id));
  const valuable = (rows: Json[]) => { if (pool === 'ALL') return rows; const e = rows.filter(p => p.yearsLeft === 1 && p.injuryStatus === 'HEALTHY'); return e.length ? e : rows; };
  const mine = valuable(standard(mineRows)), theirs = valuable(standard(theirRows));
  if (!mine.length) return { code: 'USER_HAS_NO_STANDARD_PLAYER' as const };
  const give = mine[(index + season) % mine.length]!;
  const get = theirs.filter(p => p.capHit >= give.capHit * 0.8 && p.capHit <= give.capHit * 1.25)
    .sort((a, b) => Math.abs(a.capHit - give.capHit) - Math.abs(b.capHit - give.capHit) || a.id.localeCompare(b.id))[0];
  return get ? { give, get } : { give, code: 'NO_SALARY_MATCH' as const };
}

/** AUTO_GM_V1 step 8b: the user's largest unrenounced cap hold on an unsigned own free agent (ties by id). */
export function holdToRenounce(freeAgents: Json[], teamId: string): string | null {
  return freeAgents.filter(f => f.priorTeamId === teamId && !f.signedTeamId && f.capHold && !f.capHold.renounced)
    .sort((a, b) => b.capHold.amount - a.capHold.amount || a.playerId.localeCompare(b.playerId))[0]?.playerId ?? null;
}

/**
 * AUTO_GM_V1 step 9b: after the rollover the season-start roster must hold 14 standard contracts, but retirements
 * run inside the rollover and CPU-only minimum fills do not cover the user (ruling 2026-11-14 (c): a short user roster
 * is a warning, "sign free agents to reach 14"). Legal market candidates whose route is the minimum contract, best first.
 */
export function rolloverRefillCandidates(market: Json): Json[] {
  if (!market?.open || !market.team) return [];
  return (market.players as Json[]).filter(p => p.route === 'MINIMUM')
    .sort((a, b) => (b.ovr ?? -1) - (a.ovr ?? -1) || a.playerId.localeCompare(b.playerId));
}

export async function runSoak(opts: SoakOptions): Promise<SoakResult> {
  // Benchmark fixtures (measurement only): NBA_SOAK_SNAPSHOT_DIR copies the committed save at each season's first FA day,
  // first late-offseason day and right before its rollover (3 copies per season; late seasons feed year-N fixtures). Never changes outcomes.
  const snapDir = process.env.NBA_SOAK_SNAPSHOT_DIR, snapped = new Set<string>();
  const snapshot = async (kind: string | null, season: number) => {
    const key = `${kind}-${season}`;
    if (!snapDir || !kind || snapped.has(key) || !saveFile) return;
    snapped.add(key); mkdirSync(snapDir, { recursive: true });
    const src = new Database(saveFile, { readonly: true });
    try { await src.backup(join(snapDir, `seed${opts.seed}-${key}.sqlite`)); } finally { src.close(); }
  };
  const log = opts.log ?? (() => {});
  const teamId = opts.teamId ?? USER_TEAM;
  const t0 = Date.now();
  rmSync(opts.workDir, { recursive: true, force: true });
  const savesDir = join(opts.workDir, 'saves');
  mkdirSync(savesDir, { recursive: true });
  const host = await buildHost({ savesDir, leaguePath: DEFAULT_LEAGUE, autoload: null });
  const call = async (method: 'GET' | 'POST', url: string, payload?: object) => {
    const r = await host.inject({ method, url: `/api${url}`, ...(payload ? { payload } : {}) });
    let json: Json = null;
    try { json = r.json(); } catch { json = r.body; }
    return { status: r.statusCode, json };
  };
  const result: SoakResult = { seed: opts.seed, policy: SOAK_POLICY_VERSION, teamId, seasonsTarget: opts.seasons, seasonsCompleted: 0,
    blocker: null, boundaries: [], seasons: [], trades: [], wallMs: 0, saveFile: '', datasetSha256: APPROVED_DATASET_SHA256 };
  const history = new Map<number, { games: number; champion: string; series: number }>();
  let saveFile = '';
  let baseline: Baseline | undefined;
  let baselineSeason: number | undefined;
  const read = <T>(fn: (h: SaveHandle) => T): T => {
    const h = openSaveDb(saveFile, { migrate: false });
    try { return fn(h); } finally { h.close(); }
  };
  // Diagnostics must never become a progression blocker or a new pass/fail gate.
  const measure = <T>(label: string, fn: () => T): T | undefined => {
    try { return fn(); } catch (e) {
      const detail = `${label}: ${(e as Error).message}`;
      (result.diagnosticErrors ??= []).push(detail);
      log(`diagnostics unavailable: ${detail}`);
      return undefined;
    }
  };
  const must = async (method: 'GET' | 'POST', url: string, payload?: object) => {
    const r = await call(method, url, payload);
    if (r.status < 200 || r.status >= 300) throw new SoakStop({ where: `${method} /api${url}`, code: r.json?.code ?? `HTTP_${r.status}`, detail: r.json?.message ?? JSON.stringify(r.json).slice(0, 2000), request: payload ?? null, response: r.json });
    return r.json;
  };

  const boundary = (label: string, requireSeasonReady = false) => {
    const s0 = Date.now();
    const rec = read(h => {
      const clock = saveClock(h);
      if (!baseline) { baseline = captureBaseline(h); baselineSeason = clock.season; result.baseline = baseline; }
      const checks = checkInvariants(h, { datasetApproved: APPROVED_DATASET_SHA256, datasetNow: sha256(DEFAULT_LEAGUE), history, requireSeasonReady, baseline, baselineSeason });
      return { label, season: clock.season, date: clock.date, hash: outcomesHash(h), checks, ms: 0 };
    });
    rec.ms = Date.now() - s0;
    result.boundaries.push(rec);
    const failed = rec.checks.filter(c => !c.pass);
    log(`[seed ${opts.seed}] ${label} ${rec.date} ${failed.length ? `FAILED ${failed.map(f => f.name).join(',')}` : 'ok'} (${rec.ms} ms)`);
    if (failed.length) throw new SoakStop({ where: `invariants @ ${label}`, code: `INVARIANT_${failed[0]!.name.toUpperCase()}`, detail: failed.map(f => `${f.name}: ${f.detail}`).join(' | ') });
  };

  let metrics: SeasonMetrics | null = null;
  const bump = (k: string) => { if (metrics) metrics.autoGm[k] = (metrics.autoGm[k] ?? 0) + 1; };

  // ── auto-GM pieces ──────────────────────────────────────────────────────
  const tradeProbe = async (season: number, window: TradeAttempt['window']) => {
    if (opts.trades === false) return;
    const teams = ((await must('GET', '/teams')) as { id: string }[]).map(t => t.id).filter(id => id !== teamId).sort();
    for (const [i, partner] of teams.entries()) {
      const pick = probePair(i, season, (await must('GET', `/teams/${teamId}/roster`)).players, (await must('GET', `/teams/${partner}/roster`)).players);
      const date = read(h => saveClock(h).date);
      if (pick.code === 'USER_HAS_NO_STANDARD_PLAYER') { result.trades.push({ season, window, date, partner, give: '', get: '', outcome: 'NO_SALARY_MATCH', codes: [pick.code] }); continue; }
      const give = pick.give!, get = pick.get;
      if (!get) { result.trades.push({ season, window, date, partner, give: give.id, get: '', outcome: 'NO_SALARY_MATCH', codes: ['NO_SALARY_MATCH'] }); continue; }
      const proposal = { teams: [teamId, partner], assets: [
        { kind: 'PLAYER', playerId: give.id, from: teamId, to: partner }, { kind: 'PLAYER', playerId: get.id, from: partner, to: teamId }] };
      const v = await call('POST', '/trades/validate', proposal);
      const attempt: TradeAttempt = { season, window, date, partner, give: give.id, get: get.id, outcome: 'REJECTED', codes: [] };
      if (v.status !== 200) { attempt.outcome = 'ERROR'; attempt.codes = [v.json?.code ?? `HTTP_${v.status}`]; result.trades.push(attempt); continue; }
      const p = v.json;
      attempt.codes = [...new Set<string>([...(p.validation?.violations ?? []).map((x: Json) => `CBA:${x.code}`), ...(p.blockers ?? []).map((b: Json) => b.code)])].sort();
      if (p.acceptance) {
        const a = p.acceptance;
        attempt.acceptance = { accepted: a.accepted, direction: a.direction, utility: a.utility, minimumEdge: a.minimumEdge,
          incomingValue: a.incomingValue, outgoingValue: a.outgoingValue, needDelta: a.needDelta,
          failedChecks: Object.entries(a.checks ?? {}).filter(([, ok]) => ok === false).map(([k]) => k).sort() };
        for (const k of attempt.acceptance.failedChecks) attempt.codes.push(`AI:${k}`);
      }
      if (p.committable) {
        const c = await call('POST', '/trades/commit', { proposal, expectedVersion: p.version, idempotencyKey: `soak-${opts.seed}-${season}-${window}-${partner}` });
        attempt.outcome = c.status === 200 ? 'COMMITTED' : 'ERROR';
        if (c.status !== 200) attempt.codes.push(`COMMIT:${c.json?.code ?? c.status}`);
      }
      result.trades.push(attempt);
    }
  };

  const offseasonDecisions = async (observeDate?: (date: string) => void) => {
    const view = await must('GET', '/offseason');
    observeDate?.(view.date);
    for (const o of view.userOptions as Json[]) {
      if (o.decider !== 'USER' || o.status !== 'PENDING' || !o.actionable) continue;
      const r = await call('POST', `/offseason/options/${o.contractYearId}`, { exercise: true });
      if (r.status === 200) { bump('teamOptionExercised'); continue; }
      const d = await call('POST', `/offseason/options/${o.contractYearId}`, { exercise: false });
      bump(d.status === 200 ? 'teamOptionDeclined' : 'teamOptionDecisionFailed');
    }
    for (const q of view.qualifyingOffers as Json[]) {
      if (q.status !== 'PENDING' || !q.actionable) continue;
      const body = q.offer ? { tender: true, expectedOffer: q.offer } : { tender: false };
      const r = await call('POST', `/offseason/qualifying-offers/${q.playerId}`, body);
      if (r.status !== 200 && q.offer) { const d = await call('POST', `/offseason/qualifying-offers/${q.playerId}`, { tender: false }); bump(d.status === 200 ? 'qoDeclinedAfterRefusal' : 'qoDecisionFailed'); }
      else bump(r.status === 200 ? (q.offer ? 'qoTendered' : 'qoDeclined') : 'qoDecisionFailed');
    }
    for (const s of view.freeAgency?.incomingOfferSheets ?? [] as Json[]) {
      const match = !!s.match?.legal;
      const r = await call('POST', `/offseason/offer-sheets/${s.sheetId}/match`, { match, expectedSalaries: s.salaries });
      bump(r.status === 200 ? (match ? 'offerSheetMatched' : 'offerSheetDeclined') : 'offerSheetDecisionFailed');
    }
    return view;
  };

  const refusalsLogged = new Set<string>();
  const freeAgency = async (view: Json) => {
    const fa = view.freeAgency;
    if (!fa?.open || !fa.team || !fa.financials) return;
    const date: string = view.date;
    const offers = (fa.offers as Json[]);
    const pendingStd = offers.filter(o => o.status === 'PENDING' && o.mechanism !== 'TWO_WAY_SLOT').length;
    let need = 14 - fa.team.standardContracts - pendingStd;
    if (need <= 0) return;
    const held = new Set((fa.held as Json[]).map(h => h.playerId));
    const daysBetween = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / 86_400_000;
    const candidates = (fa.freeAgents as Json[]).filter(f => !f.signedTeamId && !held.has(f.playerId))
      .filter(f => { const mine = offers.filter(o => o.playerId === f.playerId); return mine.length < 3 && !mine.some(o => o.status === 'PENDING' || daysBetween(o.createdDate, date) < 7); })
      .sort((a, b) => (b.ovr ?? -1) - (a.ovr ?? -1) || a.playerId.localeCompare(b.playerId));
    const mins: number[] = fa.financials.minSalaryByYos;
    let illegal = false;
    for (const f of candidates) {
      if (need <= 0) break;
      const p = await call('GET', `/players/${f.playerId}`);
      const yos = p.status === 200 ? Number(p.json.yos ?? 0) : 0;
      let placed = false;
      let code = '';
      for (const y of [...new Set([Math.min(yos + 1, mins.length - 1), Math.min(yos, mins.length - 1)])]) {
        const r = await call('POST', '/offseason/offers', { playerId: f.playerId, mechanism: 'MINIMUM', years: 1, firstYearSalary: mins[y], raisePct: 0 });
        if (r.status === 200) { placed = true; break; }
        code = r.json?.code ?? `HTTP_${r.status}`;
        const key = `${date.slice(0, 4)}|${code}`;
        if (!refusalsLogged.has(key)) { refusalsLogged.add(key); log(`FA minimum offer refused ${date} ${f.playerId}: ${code}: ${String(r.json?.message ?? '').slice(0, 300)}`); }
      }
      bump(placed ? 'faMinimumOffers' : 'faOfferRefused');
      if (placed) need--;
      else if (code === 'ILLEGAL_OFFER') illegal = true;
    }
    // Step 8b: a payroll line (owner policy or hard cap) refused minimums while still short. Unrenounced
    // holds for the user's own free agents count in that payroll, so give up the largest one and retry.
    const hold = need > 0 && illegal ? holdToRenounce(fa.freeAgents as Json[], teamId) : null;
    if (hold) {
      const r = await call('POST', `/offseason/holds/${hold}/renounce`, {});
      bump(r.status === 200 ? 'holdRenounced' : 'holdRenounceFailed');
      log(`FA minimum fill: renounced cap hold ${hold} on ${date} (HTTP ${r.status})`);
    }
  };

  // Step 9b: public free-agent market minimum signings, exactly as the rollover warning tells a user to do.
  const refillAfterRollover = async () => {
    // Same count as the season-start invariant (the market view's own standard-contract tally includes stale rows).
    let need = 14 - read(h => rosterCountsAt(h, saveClock(h).capSeason).get(teamId)?.standard ?? 14);
    if (need <= 0) return;
    const market = await call('GET', '/free-agent-market');
    if (market.status !== 200) return;
    log(`rollover left the user team ${need} standard contract(s) short (retirements); signing minimums from the free-agent market`);
    for (const p of rolloverRefillCandidates(market.json)) {
      if (need <= 0) break;
      const r = await call('POST', `/free-agent-market/${p.playerId}/sign`, { mechanism: 'MINIMUM', years: 1, firstYearSalary: p.minimumSalary, raisePct: 0 });
      bump(r.status === 200 ? 'rolloverRefillSigned' : 'rolloverRefillRefused');
      if (r.status === 200) need--;
    }
  };

  const draft = async (season: number) => {
    for (let guard = 0; guard < 10; guard++) {
      const room = await must('GET', '/draft/room');
      if (room.status === 'COMPLETE') break;
      const sim = await call('POST', '/draft/simulate', { mode: 'to-user' });
      if (sim.status === 409 && sim.json?.code === 'DRAFT_COMPLETE') break;
      if (sim.status !== 200) throw new SoakStop({ where: 'POST /api/draft/simulate', code: sim.json?.code ?? `HTTP_${sim.status}`, detail: sim.json?.message ?? '', response: sim.json });
      const s = sim.json;
      if (s.stoppedReason === 'COMPLETE') break;
      if (s.stoppedReason === 'USER_ON_CLOCK') {
        const clock = s.room.onClock;
        const pick = s.room.available[0];
        let selected = await call('POST', '/draft/select', { pickId: clock.pickId, prospectId: pick.id });
        if(selected.status===409 && selected.json?.code==='DRAFT_OFFER_PENDING'){
          const declined=await declineDraftOffers(call);
          // Expiry can remove an offer between the failed selection and the read; retry selection
          // through its full guard either way. Every other failure is still a stopping blocker.
          for(let i=0;i<declined;i++) bump('draftOffersDeclined');
          selected=await call('POST','/draft/select',{pickId:clock.pickId,prospectId:pick.id});
        }
        if(selected.status!==200) throw new SoakStop({where:'POST /api/draft/select',code:selected.json?.code??`HTTP_${selected.status}`,detail:selected.json?.message??'',request:{pickId:clock.pickId,prospectId:pick.id},response:selected.json});
        bump('draftSelections');
        continue;
      }
      if (s.stoppedReason === 'BLOCKED') {
        const view = await must('GET', '/pick-rulings');
        if (!view.canRule) throw new SoakStop({ where: 'draft clock', code: 'DRAFT_BLOCKED_NO_RULING', detail: `${s.reason} | ruling unavailable: ${view.reason}`, response: { sim: s, rulings: view } });
        await must('POST', '/pick-rulings', { id: `soak-${opts.seed}-${season}`, kind: 'USER_RULING', season: view.season, actorTeamId: teamId,
          expectedState: view.expectedState, rationale: `${SOAK_POLICY_VERSION}: retain every pending pick with its reported holder.`, remainingObligations: 'NONE',
          awards: view.pending.map((p: Json) => ({ pickId: p.pickId, expectedOwnerId: p.ownerId, toTeamId: p.ownerId })), futureTransfers: [] });
        bump('pickRulings');
        continue;
      }
    }
    const rights = await must('GET', '/draft/rights');
    const next = season + 1;
    for (const r of (rights.rights as Json[]).filter(r => r.isUser && r.status === 'UNSIGNED')) {
      const standard = read(h => tableRows(h, `select count(*) as n from contract_year y join contract c on c.id = y.contract_id
        where y.season = ? and c.team_id = ? and c.type <> 'TWO_WAY' and c.terminated_date is null and (y.option_exercised is null or y.option_exercised = 1)`, next, teamId))[0]!.n as number;
      if (r.round === 1 && r.terms && !r.signBlockedReason && standard < 15) {
        const s = await call('POST', '/draft/rights/sign', { playerId: r.playerId });
        if (s.status === 200) { bump('rookieSigned'); continue; }
        bump('rookieSignRefused');
      }
      const k = await call('POST', '/draft/rights/retain', { playerId: r.playerId });
      bump(k.status === 200 ? 'rightsRetained' : 'rightsRetainFailed');
    }
  };

  // ── run ────────────────────────────────────────────────────────────────
  let season = 0;
  let finalize: (() => void) | null = null;
  try {
    const created = await must('POST', '/saves', { displayName: `Soak ${opts.seed}`, teamId, startOption: 'opening-night', seed: opts.seed });
    saveFile = join(savesDir, `${created.name}.sqlite`);
    result.saveFile = saveFile;
    for (let n = 0; n < opts.seasons; n++) {
      const sStart = Date.now();
      season = read(h => saveClock(h).season);
      const before = read(h => ({ ledger: Object.fromEntries(tableRows(h, 'select type, count(*) as n from transaction_ledger group by type').map(r => [r.type, r.n])) as Record<string, number>,
        sheets: Object.fromEntries(tableRows(h, 'select status, count(*) as n from offer_sheet group by status').map(r => [r.status, r.n])) as Record<string, number>,
        injuries: tableCount(h, 'select count(*) from injury') }));
      metrics = { season, wallMs: 0, dbBytes: 0, champion: null, games: { regular: 0, playIn: 0, playoffs: 0 }, wins: { min: 0, max: 0, mean: 0, sd: 0, byTeam: {} },
        ratingSpread: null, payroll: null, trades: { attempted: 0, committed: 0, noMatch: 0, rejectionCodes: {} }, ledger: {}, faSignings: 0, offerSheets: {},
        rookies: { drafted: 0, rookieScaleSigned: 0 }, retirements: 0, injuries: 0, autoGm: {},
        timing: { seasonMs: 0, offseasonMs: 0, offseasonPhases: {} } };
      const timing = metrics.timing!;
      result.seasons.push(metrics);
      const beforeReport = measure(`S${season} start`, () => read(reportingSnapshot));
      let endReport: ReturnType<typeof reportingSnapshot> | undefined;
      let unsignedStarsAfterFaDay7: SeasonReport['unsignedStarsAfterFaDay7'] | undefined;
      const observeFaDay7 = (date: string) => {
        if (unsignedStarsAfterFaDay7 === undefined && date >= `${season + 1}-07-07`) {
          unsignedStarsAfterFaDay7 = measure(`S${season} FA day 7`, () => read(unsignedStarsSnapshot)) ?? null;
        }
      };
      const closingMetrics = metrics;
      const closeSeason = seasonCloser({ read, metrics, season, trades: result.trades, start: sStart, saveFile, before });
      finalize = () => {
        closeSeason();
        measure(`S${season} report`, () => {
          const after = read(reportingSnapshot);
          const previous = result.seasons.at(-2);
          if (beforeReport) closingMetrics.diagnostics = seasonReport(beforeReport, endReport ?? after, after, closingMetrics,
            previous && !previous.partial ? previous.wins.byTeam : null, teamId, 8, previous?.diagnostics?.rebuildTeamsAtEnd ?? null,
            unsignedStarsAfterFaDay7);
        });
      };
      boundary(`S${season} season start`, n > 0);
      const snap = read(h => leagueSnapshot(h));
      const sd = (xs: number[]) => { const m = xs.reduce((a, b) => a + b, 0) / xs.length; return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length); };
      const top8 = snap.ratings.map(r => r.top8);
      metrics.ratingSpread = { min: Math.min(...top8), max: Math.max(...top8), sd: sd(top8) };
      if (snap.payroll && snap.lines) {
        const pay = snap.payroll.map(p => p.salary).sort((a, b) => a - b);
        const l = snap.lines;
        metrics.payroll = { min: pay[0]!, median: pay[Math.floor(pay.length / 2)]!, max: pay.at(-1)!, overTax: pay.filter(x => x > l.tax).length,
          overApron1: pay.filter(x => x > l.apron1).length, overApron2: pay.filter(x => x > l.apron2).length, underFloor: pay.filter(x => x < l.floor).length, underCap: pay.filter(x => x < l.cap).length };
      }
      // Regular season and postseason.
      const deadline = buildLeagueCalendar(season).keyDates.tradeDeadline;
      let probed = false;
      for (let guard = 0; guard < 40; guard++) {
        // OWN-4 tipoff gate: the auto-GM accepts the owner's STANDARD preseason mandate (same as a user clicking accept), then advances.
        const first = await call('POST', '/advance', { mode: 'month' });
        if (first.status === 409 && first.json?.code === 'OWNER_COMMITMENT_REQUIRED') {
          const office = await must('GET', '/owner-office');
          await must('POST', '/owner-office/commit', { choice: 'STANDARD', stateVersion: office.stateVersion, requestId: `soak-mandate-${season}` });
        } else if (first.status < 200 || first.status >= 300) throw new SoakStop({ where: 'POST /api/advance', code: first.json?.code ?? `HTTP_${first.status}`, detail: first.json?.message ?? JSON.stringify(first.json).slice(0, 2000), request: { mode: 'month' }, response: first.json });
        const a = first.status === 409 ? await must('POST', '/advance', { mode: 'month' }) : first.json;
        result.peakRssBytes = Math.max(result.peakRssBytes ?? 0, process.memoryUsage().rss);
        const date = a.to as string;
        if (a.stoppedReason === 'USER_DECISIONS_PENDING') {
          const acknowledged = await acknowledgeContractReminders(call);
          if (!acknowledged) throw new SoakStop({where:'POST /api/advance',code:'USER_DECISIONS_PENDING',detail:'No supported contract reminder to acknowledge.',response:a});
          opts.log?.(`S${season} ${date}: explicitly acknowledged ${acknowledged} contract reminder(s) through public inbox routes.`);
          boundary(`S${season} acknowledged contract reminders ${date}`);
          continue;
        }
        if (!probed && date >= `${season}-12-16` && date <= deadline && a.stoppedReason === 'COMPLETED') { probed = true; await tradeProbe(season, 'IN_SEASON'); boundary(`S${season} after in-season trade probe`); }
        if (a.stoppedReason === 'REGULAR_SEASON_END') boundary(`S${season} regular season end`);
        if (a.stoppedReason === 'SEASON_COMPLETE') break;
        if (guard === 39) throw new SoakStop({ where: 'POST /api/advance', code: 'SEASON_DID_NOT_COMPLETE', detail: 'No champion after 40 monthly advances.' });
      }
      const champ = read(h => ({ champion: tableRows(h, 'select winner_team_id as w from playoff_series where id = ?', `${season}-FINALS`)[0]?.w as string,
        games: tableCount(h, `select count(*) from game where season = ? and status = 'FINAL'`, season), series: tableCount(h, 'select count(*) from playoff_series where season = ?', season),
        byType: Object.fromEntries(tableRows(h, `select season_type as t, count(*) as n from game where season = ? and status = 'FINAL' group by season_type`, season).map(r => [r.t, r.n])) as Record<string, number>,
        wins: tableRows(h, `select team_id as t, w from team_season_stats where season = ? and season_type = 'REGULAR_SEASON' order by team_id`, season) }));
      history.set(season, { games: champ.games, champion: champ.champion, series: champ.series });
      metrics.champion = champ.champion;
      metrics.games = { regular: champ.byType.REGULAR_SEASON ?? 0, playIn: champ.byType.PLAY_IN ?? 0, playoffs: champ.byType.PLAYOFFS ?? 0 };
      const w = champ.wins.map(r => r.w as number);
      metrics.wins = { min: Math.min(...w), max: Math.max(...w), mean: w.reduce((a, b) => a + b, 0) / w.length, sd: sd(w), byTeam: Object.fromEntries(champ.wins.map(r => [r.t, r.w])) };
      boundary(`S${season} finals complete`);
      timing.seasonMs = Date.now() - sStart;

      // Offseason calendar.
      let drafted = false;
      let offProbed = false;
      let faOpenChecked = false;
      const offStart = Date.now();
      let dayStart = 0;
      let dayPhase = '';
      const closeDay = () => {
        if (!dayPhase) return;
        result.peakRssBytes = Math.max(result.peakRssBytes ?? 0, process.memoryUsage().rss);
        const p = timing.offseasonPhases[dayPhase] ??= { days: 0, ms: 0 };
        p.days++; p.ms += Date.now() - dayStart;
        timing.offseasonMs = Date.now() - offStart;
        dayPhase = '';
      };
      for (let day = 0; ; day++) {
        closeDay();
        if (day > MAX_OFFSEASON_DAYS) throw new SoakStop({ where: 'offseason calendar', code: 'OFFSEASON_DID_NOT_FINISH', detail: `${MAX_OFFSEASON_DAYS} days without rollover.` });
        dayStart = Date.now();
        const view = await offseasonDecisions(observeFaDay7);
        dayPhase = String(view.phase ?? 'UNKNOWN');
        await freeAgency(view);
        if (!offProbed && view.date >= `${season + 1}-08-01`) { offProbed = true; await tradeProbe(season, 'OFFSEASON'); boundary(`S${season} after offseason trade probe`); }
        await snapshot(view.date >= `${season + 1}-08-01` ? 'OFFSEASON_LATE' : view.date >= `${season + 1}-07-01` ? 'FA' : null, season);
        const adv = await call('POST', '/offseason/advance', { mode: 'day' });
        if (adv.status !== 200) throw new SoakStop({ where: 'POST /api/offseason/advance', code: adv.json?.code ?? `HTTP_${adv.status}`, detail: adv.json?.message ?? JSON.stringify(adv.json).slice(0, 2000), request: { mode: 'day' }, response: adv.json });
        const r = adv.json.result;
        observeFaDay7(r.to);
        if (r.stoppedReason === 'COMPLETED') {
          if (!faOpenChecked && r.to >= `${season + 1}-07-01`) { faOpenChecked = true; boundary(`S${season} free agency open (Jul 1)`); }
          continue;
        }
        if (r.stoppedReason === 'DRAFT_PENDING') {
          if (drafted) throw new SoakStop({ where: 'offseason calendar', code: 'DRAFT_PENDING_AFTER_AUTO_GM', detail: r.stopDetail, response: { readiness: adv.json.offseason?.readiness } });
          drafted = true;
          await draft(season);
          boundary(`S${season} draft complete`);
          continue;
        }
        if (r.stoppedReason === 'USER_DECISIONS_PENDING') {
          const acknowledged = await acknowledgeContractReminders(call);
          if (acknowledged) { opts.log?.(`S${season} ${r.to}: explicitly acknowledged ${acknowledged} contract reminder(s) through public inbox routes.`); continue; }
          const again = await offseasonDecisions();
          if (!again.calendar?.canAdvance && (again.freeAgency?.incomingOfferSheets ?? []).some((s: Json) => s.dueToday)) {
            throw new SoakStop({ where: 'offseason calendar', code: 'USER_DECISIONS_PENDING', detail: r.stopDetail, response: { calendar: again.calendar } });
          }
          continue;
        }
        if (r.stoppedReason === 'ROLLOVER_REQUIRED') {
          const ready = await must('GET', '/offseason/rollover');
          boundary(`S${season} pre-rollover`);
          endReport = measure(`S${season} end`, () => read(reportingSnapshot));
          if (!ready.canStartNextSeason) {
            const codes = [...new Set((ready.blockers as Json[]).map(b => b.code))].join(',');
            throw new SoakStop({ where: 'GET /api/offseason/rollover', code: `ROLLOVER_BLOCKED:${codes}`, detail: (ready.blockers as Json[]).map(b => `${b.code}${b.entityId ? `[${b.entityId}]` : ''}: ${b.detail}`).join(' | '), response: ready });
          }
          await snapshot('ROLLOVER', season);
          await must('POST', '/offseason/rollover', { season });
          await refillAfterRollover();
          closeDay();
          break;
        }
        throw new SoakStop({ where: 'POST /api/offseason/advance', code: `UNEXPECTED_STOP_${r.stoppedReason}`, detail: r.stopDetail ?? '' });
      }
      finalize();
      finalize = null;
      result.seasonsCompleted++;
      log(`[seed ${opts.seed}] season ${season} complete: champion ${metrics.champion}, ${(metrics.wallMs / 1000).toFixed(0)} s, ${(metrics.dbBytes / 1e6).toFixed(1)} MB`);
      log(`[seed ${opts.seed}] season ${season} timing: season ${(timing.seasonMs / 1000).toFixed(0)} s, offseason ${(timing.offseasonMs / 1000).toFixed(0)} s (${Object.entries(timing.offseasonPhases)
        .map(([p, v]) => `${p} ${v.days}d ${(v.ms / 1000).toFixed(0)} s`).join(', ')}); rss ${(process.memoryUsage().rss / 1e6).toFixed(0)} MB`);
    }
    if (result.seasonsCompleted === opts.seasons) boundary(`S${season + 1} season start (final)`, true);
  } catch (error) {
    const clock = saveFile && existsSync(saveFile) ? read(h => saveClock(h)) : { season, date: '', phase: '' };
    const b = error instanceof SoakStop ? error.blocker
      : { where: 'harness', code: (error as { code?: string }).code ?? (error as Error).name ?? 'ERROR', detail: `${(error as Error).message}\n${((error as Error).stack ?? '').split('\n').slice(1, 8).join('\n')}` };
    result.blocker = { season: clock.season, date: clock.date, phase: clock.phase, ...b };
    log(`[seed ${opts.seed}] BLOCKED ${result.blocker.code} at ${result.blocker.date}: ${result.blocker.detail.slice(0, 400)}`);
    // The blocked season keeps its metrics up to the stop, marked partial.
    const close = finalize as (() => void) | null;
    if (close && metrics) { try { metrics.partial = true; close(); } catch (e) { log(`metrics after block failed: ${(e as Error).message}`); } }
  } finally {
    await host.close();
  }
  result.wallMs = Date.now() - t0;
  const diagnostics = measure('whole-run report', () => wholeRunReport(result.seasons));
  if (diagnostics) result.diagnostics = diagnostics;
  return result;
}

function seasonCloser(o: { read: <T>(fn: (h: SaveHandle) => T) => T; metrics: SeasonMetrics; season: number; trades: TradeAttempt[]; start: number; saveFile: string;
  before: { ledger: Record<string, number>; sheets: Record<string, number>; injuries: number } }) {
  const { read, metrics, season, before, saveFile } = o;
  return () => {
      // Season metrics (cumulative-table deltas over this season's year).
      read(h => {
        const ledger = Object.fromEntries(tableRows(h, 'select type, count(*) as n from transaction_ledger group by type').map(r => [r.type, r.n])) as Record<string, number>;
        const sheets = Object.fromEntries(tableRows(h, 'select status, count(*) as n from offer_sheet group by status').map(r => [r.status, r.n])) as Record<string, number>;
        metrics!.ledger = Object.fromEntries(Object.entries(ledger).map(([k, v]) => [k, v - (before.ledger[k] ?? 0)]).filter(([, v]) => v !== 0));
        metrics!.faSignings = metrics!.ledger.SIGN ?? 0;
        metrics!.offerSheets = Object.fromEntries(Object.entries(sheets).map(([k, v]) => [k, v - (before.sheets[k] ?? 0)]).filter(([, v]) => v !== 0));
        metrics!.rookies = { drafted: tableCount(h, 'select count(*) from draft_pick where draft_year = ? and resolved_player_id is not null', season + 1),
          rookieScaleSigned: tableCount(h, `select count(*) from contract where type = 'ROOKIE_SCALE' and start_season = ?`, season + 1) };
        metrics!.retirements = tableCount(h, 'select count(*) from player where retired_season = ?', season);
        metrics!.injuries = tableCount(h, 'select count(*) from injury') - before.injuries;
      });
      const mine = o.trades.filter(t => t.season === season);
      metrics.trades = { attempted: mine.filter(t => t.outcome !== 'NO_SALARY_MATCH').length, committed: mine.filter(t => t.outcome === 'COMMITTED').length,
        noMatch: mine.filter(t => t.outcome === 'NO_SALARY_MATCH').length, rejectionCodes: {} };
      for (const t of mine.filter(t => t.outcome === 'REJECTED' || t.outcome === 'ERROR')) for (const c of t.codes) metrics.trades.rejectionCodes[c] = (metrics.trades.rejectionCodes[c] ?? 0) + 1;
      metrics.wallMs = Date.now() - o.start;
      metrics.dbBytes = statSync(saveFile).size + (existsSync(`${saveFile}-wal`) ? statSync(`${saveFile}-wal`).size : 0);
  };
}

/** Determinism: every boundary label the two runs share must carry the same outcomes hash. */
export function compareRuns(a: SoakResult, b: SoakResult) {
  const other = new Map(b.boundaries.map(x => [x.label, x.hash]));
  const shared = a.boundaries.filter(x => other.has(x.label));
  const mismatched = shared.filter(x => other.get(x.label) !== x.hash);
  return { compared: shared.length, matched: shared.length - mismatched.length, firstMismatch: mismatched[0]?.label ?? null,
    sameBlocker: (a.blocker?.code ?? null) === (b.blocker?.code ?? null) || a.seasonsCompleted >= b.seasonsTarget };
}
