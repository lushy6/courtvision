import { createHash } from 'node:crypto';
import { deriveSeed, Rng } from '@nba/core';
import { extensionDecision, type ExtensionSnapshot, type SaveHandle } from '@nba/schema';
import { buildMarketModel, marketSalary, playerProfiles, type MarketModel } from '../offseason/market.js';
import { seasonFinancials } from '../save/financials.js';
import { extensionClock } from './extensionClock.js';
import { ExtensionContinuityError, verifiedExtensionCheckpointAt, type ExtensionContinuityClock } from './extensionContinuity.js';
import { ExtensionOfferError, submitExtensionOfferInTransaction } from './extensionOfferService.js';
import { ExtensionReadError, gatherExtensionInputs, inspectVeteranExtensionAt, type ExtensionBlocker, type ExtensionInspectionTerms } from './extensionReadService.js';
import { readNamespace, writeNamespace } from '../save/namespaceStore.js';

/**
 * GAME_CPU_VETERAN_EXTENSION_GENERATION_V1 (PROVISIONAL, needs user review).
 *
 * GAME front-office behaviour, NOT a CBA rule. Parent-adopted provisional conventions (Ruling J policy),
 * isolated here so a later tuning changes this named model/version instead of fabricating eligibility:
 *  - Cadence: two evaluation windows per year, February 1-28 and August 1-28. Every league team (stable sorted
 *    id ordinal) owns one assigned day per window, day = 1 + ordinal % 28, at most two teams/day; ordinals
 *    beyond 56 are reported as overflow, never processed unboundedly. The managed team is excluded from action
 *    without shifting any other team's day.
 *  - Candidates: at most two ordinary STANDARD, own standard-slot, no-option contracts per team per window whose
 *    raw saved term ends this or next cap year (a cheap filter only; it never establishes legal history).
 *    Identities are frozen before attempts; repeats never reselect or fill vacated slots.
 *  - Price: public market estimate (offseason/market.ts, the existing FA pricing HINT) x one generation-only
 *    factor uniform in [0.95, 1.05], rounded to $1,000, capped to floor(exact 140% ceiling). No private
 *    willingness, no FA asking demand, no threshold search, no re-pricing after a response.
 *  - Term: two new flat fully guaranteed years; one year only when the pure validator rejects two solely for
 *    term length. No options, bonuses, raises, awards, percentages or designated qualification.
 *  - Receipts: a created offer IS the positive receipt (deterministic idempotency key); every other evaluated
 *    candidate gets one extension_decision NO_OFFER row under THIS model (never the response willingness epoch).
 *  - Timing: generation runs at the START of the actual simulated date (after the previous boundary's responses,
 *    before that date's games/world/trades). The response is the existing next-noon service.
 *  - Missing original history/service/cited minimum stays UNAVAILABLE (explicit NO_OFFER), never guessed.
 */
export const CPU_EXTENSION_GENERATION_MODEL = 'GAME_CPU_VETERAN_EXTENSION_GENERATION_V1';
export const CPU_EXTENSION_GENERATION_LABEL = 'GAME_CPU_VETERAN_EXTENSION_GENERATION_V1 (PROVISIONAL, needs user review)';
export const CPU_EXTENSION_POLICY = Object.freeze({
  windowMonths: Object.freeze(['02', '08']), lastSlotDay: 28, maxTeamsPerDay: 2, candidatesPerTeam: 2,
  offerFactor: Object.freeze({ min: 0.95, max: 1.05 }), roundTo: 1000, termYears: Object.freeze([2, 1]),
  seedNamespace: 'cpu-veteran-extension-generation', keyPrefix: 'cpu-ext-v1',
});
const P = CPU_EXTENSION_POLICY, MODEL = CPU_EXTENSION_GENERATION_MODEL;
const SETTINGS_KEY = 'cpuExtensionGenerationV1' as const;
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const envelope = (value: unknown): ExtensionSnapshot => ({ version: 1, data: JSON.parse(JSON.stringify(value)) });
const bounded = (s: string) => s.slice(0, 512);

export interface CpuExtensionSchedule { scheduled: boolean; windowId: string | null; teams: string[]; overflow: string[] }
const isWindowDate = (date: string) => /^\d{4}-\d{2}-\d{2}$/.test(date) && P.windowMonths.includes(date.slice(5, 7)) && Number(date.slice(8, 10)) >= 1 && Number(date.slice(8, 10)) <= P.lastSlotDay;
/** Pure fast-path guard for the day loops: a window date inside the supported extension clock range.
 * Every other date returns before building a clock or touching the database. */
export const isCpuExtensionGenerationDate = (date: string) => isWindowDate(date) && date >= '2023-07-01' && date <= '9998-12-31';
/** Pure: which CPU teams act on this date. Ordinals come from ALL team ids, so managed exclusion never shifts. */
export function cpuExtensionSchedule(teamIds: readonly string[], date: string, managedTeamId: string | null): CpuExtensionSchedule {
  if (!isWindowDate(date)) return { scheduled: false, windowId: null, teams: [], overflow: [] };
  const sorted = [...new Set(teamIds)].sort(), capacity = P.lastSlotDay * P.maxTeamsPerDay, day = Number(date.slice(8, 10));
  const assigned = sorted.filter((_, i) => i < capacity && i % P.lastSlotDay === day - 1);
  return { scheduled: true, windowId: date.slice(0, 7), teams: assigned.filter(t => t !== managedTeamId), overflow: sorted.slice(capacity) };
}

export interface CpuExtensionCandidate { playerId: string; contractId: string }
/** Cheap identity filter (indexed SQL only; no ratings scan, no evidence gather). Stable playerId/contractId order. */
export function selectCpuExtensionCandidates(save: SaveHandle, teamId: string, clock: ExtensionContinuityClock): CpuExtensionCandidate[] {
  const cs = clock.signingCapYear;
  return (save.sqlite.prepare(`SELECT c.player_id playerId, c.id contractId FROM contract c
    JOIN roster_slot r ON r.player_id=c.player_id AND r.team_id=c.team_id AND r.slot_type='STANDARD'
    JOIN player p ON p.person_id=c.player_id AND p.retired_season IS NULL
    WHERE c.team_id=? AND c.type='STANDARD' AND c.terminated_date IS NULL AND c.is_designated=0 AND c.conditional_max_clause=0
      AND c.over38_adjust=0 AND c.offer_sheet_arenas_averaging=0
      AND (SELECT max(y.season) FROM contract_year y WHERE y.contract_id=c.id) BETWEEN ? AND ?
      AND NOT EXISTS (SELECT 1 FROM contract_year o WHERE o.contract_id=c.id AND o.option_type!='NONE')
    ORDER BY c.player_id, c.id LIMIT ?`).all(teamId, cs, cs + 1, P.candidatesPerTeam) as CpuExtensionCandidate[]);
}

export interface CpuExtensionCandidateResult {
  teamId: string; playerId: string; contractId: string; outcome: 'OFFERED' | 'NO_OFFER';
  reasons: string[]; offerId: string | null; decisionId: string | null; replayed: boolean;
}
export interface CpuExtensionGenerationResult extends CpuExtensionSchedule { date: string; candidates: CpuExtensionCandidateResult[]; marketModelBuilds: number }
export interface CpuExtensionGenerationInput {
  /** The actual simulated date's clock (never the lagging saveMeta date of a multi-day advance). */
  clock: ExtensionContinuityClock;
  dayIndex?: number;
  /** false on a date with no supported next-noon response (last offseason day before rollover). */
  allowOffers?: boolean;
}
interface SummaryEntry extends CpuExtensionCandidate { outcome?: 'OFFERED' | 'NO_OFFER'; offerId?: string | null; decisionId?: string | null; reason?: string; seedKey?: string; market?: number; factor?: number; target?: number; salary?: number; years?: number }
interface Summary { version: 1; model: string; label: string; date: string; windowId: string; dayIndex: number | null; overflow: string[]; teams: Record<string, { candidates: SummaryEntry[] }> }

export const cpuExtensionIdempotencyKey = (date: string, windowId: string, teamId: string, contractId: string) => `${P.keyPrefix}:${date}:${sha([MODEL, windowId, teamId, contractId]).slice(0, 24)}`;
export const cpuExtensionNoOfferId = (playerId: string, contractId: string, date: string) => `cpuextgen:${playerId}:${contractId}:${date}:${MODEL}`;
const receiptId = (date: string, teamId: string, c: CpuExtensionCandidate) => `cpugen-v1:${sha([MODEL, date, teamId, c.playerId, c.contractId]).slice(0, 32)}`;

/** Expected unavailable/illegal candidate: thrown inside the candidate savepoint so every write rolls back. */
class NoOffer extends Error {
  constructor(readonly reasons: string[], readonly inputs: Record<string, unknown> = {}, readonly draw: Record<string, unknown> | null = null) { super(reasons.join('; ')); }
}
const BOOK_CODES = new Set(['EXTENSION_OWNER_POLICY', 'EXTENSION_HARD_CAP', 'EXTENSION_BOOK_AUTHORITY_REQUIRED', 'EXTENSION_EXISTING_COMMITMENT']);
function classify(blockers: readonly Pick<ExtensionBlocker, 'code' | 'detail'>[]): string[] {
  const books = blockers.filter(b => BOOK_CODES.has(b.code) || b.code.startsWith('EXTENSION_COMMITMENT')), other = blockers.filter(b => !books.includes(b));
  return [...(books.length ? ['CPU_EXTENSION_BOOKS_BLOCKED'] : []), ...(other.length || !blockers.length ? ['CPU_EXTENSION_NOT_LEGAL'] : []), ...blockers.slice(0, 8).map(b => bounded(`${b.code}: ${b.detail}`))];
}

function readSummary(save: SaveHandle): Summary | null {
  const s = readNamespace(save, SETTINGS_KEY) as Summary | undefined;
  return s && s.version === 1 && s.model === MODEL && s.teams && typeof s.teams === 'object' ? s : null;
}
function writeSummary(save: SaveHandle, s: Summary) {
  // Targeted merge: never rewrite extension continuity or any other settings from a stale parsed snapshot.
  writeNamespace(save, SETTINGS_KEY, s);
}
/** Durable receipts are authoritative when the bounded settings summary is missing. */
function reconstruct(save: SaveHandle, teamId: string, date: string): CpuExtensionCandidate[] {
  const prefix = `${P.keyPrefix}:${date}:`;
  const rows = [
    ...save.sqlite.prepare('SELECT player_id playerId, contract_id contractId FROM extension_decision WHERE model_version=? AND decision_date=? AND team_id=?').all(MODEL, date, teamId),
    ...save.sqlite.prepare('SELECT player_id playerId, contract_id contractId FROM extension_offer WHERE team_id=? AND substr(idempotency_key,1,?)=?').all(teamId, prefix.length, prefix),
  ] as CpuExtensionCandidate[];
  return [...new Map(rows.map(r => [`${r.playerId}\u0000${r.contractId}`, r])).values()].sort((a, b) => a.playerId.localeCompare(b.playerId) || a.contractId.localeCompare(b.contractId)).slice(0, P.candidatesPerTeam);
}
function replay(save: SaveHandle, teamId: string, c: CpuExtensionCandidate, date: string, windowId: string): CpuExtensionCandidateResult | null {
  const offer = save.sqlite.prepare('SELECT id FROM extension_offer WHERE team_id=? AND idempotency_key=?').get(teamId, cpuExtensionIdempotencyKey(date, windowId, teamId, c.contractId)) as { id: string } | undefined;
  if (offer) return { teamId, ...c, outcome: 'OFFERED', reasons: ['CPU_EXTENSION_OFFERED'], offerId: offer.id, decisionId: null, replayed: true };
  const id = cpuExtensionNoOfferId(c.playerId, c.contractId, date);
  const row = save.sqlite.prepare('SELECT id, response_reasons FROM extension_decision WHERE id=? AND model_version=?').get(id, MODEL) as { id: string; response_reasons: string } | undefined;
  return row ? { teamId, ...c, outcome: 'NO_OFFER', reasons: JSON.parse(row.response_reasons), offerId: null, decisionId: row.id, replayed: true } : null;
}

/**
 * One bounded generation pass for the actual simulated date. Must run inside the simulation write transaction.
 * Unscheduled dates return before any database read. Expected unavailable candidates become NO_OFFER after their
 * savepoint rolls back; unexpected programming/persistence faults propagate (the whole day rolls back).
 */
export function runCpuExtensionGenerationInTransaction(save: SaveHandle, input: CpuExtensionGenerationInput): CpuExtensionGenerationResult {
  const clock = input?.clock, date = clock?.executedOnET;
  const none = (s: CpuExtensionSchedule): CpuExtensionGenerationResult => ({ ...s, date, candidates: [], marketModelBuilds: 0 });
  if (typeof date !== 'string' || !isWindowDate(date) || input.allowOffers === false) return none({ scheduled: false, windowId: null, teams: [], overflow: [] });
  if (!save.sqlite.inTransaction) throw new Error('CPU extension generation must run inside the simulation write transaction');
  if (JSON.stringify(clock) !== JSON.stringify(extensionClock(date))) throw new Error('Explicit canonical extension clock required');
  // Alias-qualified: a bare current_date is SQLite's wall-clock CURRENT_DATE keyword, never the saved date.
  const m = save.sqlite.prepare("SELECT m.user_team_id, m.save_seed, m.current_date FROM save_meta m WHERE m.id='save'").get() as { user_team_id: string | null; save_seed: number; current_date: string } | undefined;
  if (!m || !Number.isSafeInteger(m.save_seed)) throw new Error('CPU extension generation requires the saved seed');
  const schedule = cpuExtensionSchedule((save.sqlite.prepare('SELECT id FROM team ORDER BY id').all() as { id: string }[]).map(r => r.id), date, m.user_team_id);
  if (!schedule.teams.length) return none(schedule);
  const windowId = schedule.windowId!, capYear = clock.signingCapYear;

  // Freeze identities before any attempt: same-day summary, else durable receipts, else fresh cheap selection.
  const prior = readSummary(save), sameDay = prior?.date === date ? prior : null;
  const summary: Summary = { version: 1, model: MODEL, label: CPU_EXTENSION_GENERATION_LABEL, date, windowId, dayIndex: Number.isSafeInteger(input.dayIndex) ? input.dayIndex! : sameDay?.dayIndex ?? null, overflow: schedule.overflow, teams: {} };
  for (const teamId of schedule.teams) {
    const frozen = sameDay?.teams[teamId]?.candidates;
    const ids = Array.isArray(frozen) ? frozen.filter(e => typeof e?.playerId === 'string' && typeof e?.contractId === 'string') : null;
    const durable = ids ? null : reconstruct(save, teamId, date);
    const chosen = ids ?? (durable!.length ? durable! : selectCpuExtensionCandidates(save, teamId, clock));
    summary.teams[teamId] = { candidates: chosen.slice(0, P.candidatesPerTeam).map(e => ({ playerId: e.playerId, contractId: e.contractId })) };
  }
  if (sameDay) mergeOutcomes(summary, sameDay);
  else writeSummary(save, summary); // freeze before attempts (rolls back with the outer day)

  let builds = 0, market: { fin: Extract<ReturnType<typeof seasonFinancials>, { ok: true }>; model: MarketModel } | null | undefined;
  const marketContext = () => {
    if (market !== undefined) return market;
    const fin = seasonFinancials(save, capYear);
    if (!fin.ok) return (market = null);
    builds++;
    return (market = { fin, model: buildMarketModel(save, capYear) });
  };
  const results: CpuExtensionCandidateResult[] = [];
  for (const teamId of schedule.teams) {
    const actor = { teamId, clock };
    for (const entry of summary.teams[teamId]!.candidates) {
      const c = { playerId: entry.playerId, contractId: entry.contractId };
      const done = replay(save, teamId, c, date, windowId);
      if (done) { results.push(done); Object.assign(entry, { outcome: done.outcome, offerId: done.offerId, decisionId: done.decisionId, reason: done.reasons[0] }); continue; }
      const seedParts = [P.seedNamespace, MODEL, capYear, windowId, teamId, c.playerId, c.contractId] as const;
      const seedKey = JSON.stringify([m.save_seed, ...seedParts]);
      let offered: { offerId: string; market: number; factor: number; target: number; salary: number; years: number } | null = null, no: NoOffer | null = null;
      try {
        offered = save.sqlite.transaction(() => evaluate(save, { actor, c, m, date, windowId, capYear, seedParts, marketContext }))();
      } catch (error) {
        // A transaction-level rollback (RAISE(ROLLBACK), disk full, I/O) ended the outer write transaction:
        // never continue the day in autocommit.
        if (!save.sqlite.inTransaction) throw error;
        no = expected(error);
        if (!no) throw error;
      }
      if (offered) {
        results.push({ teamId, ...c, outcome: 'OFFERED', reasons: ['CPU_EXTENSION_OFFERED'], offerId: offered.offerId, decisionId: null, replayed: false });
        Object.assign(entry, { outcome: 'OFFERED', offerId: offered.offerId, decisionId: null, reason: 'CPU_EXTENSION_OFFERED', seedKey, market: offered.market, factor: offered.factor, target: offered.target, salary: offered.salary, years: offered.years });
        continue;
      }
      const inputs = { phase: 'CPU_GENERATION', model: CPU_EXTENSION_GENERATION_LABEL, date, windowId, signingCapYear: capYear, teamId, playerId: c.playerId, contractId: c.contractId, ...no!.inputs, reasons: no!.reasons };
      const draw = no!.draw ?? { phase: 'CPU_GENERATION', sampled: false };
      const id = cpuExtensionNoOfferId(c.playerId, c.contractId, date);
      save.db.insert(extensionDecision).values({ id, playerId: c.playerId, teamId, contractId: c.contractId, decisionDate: date, modelVersion: MODEL, seedKey, inputHash: sha({ inputs, draw }),
        willingnessInputs: envelope(inputs), draw: envelope(draw), decision: 'NO_OFFER', offerId: null, responseReasons: no!.reasons }).run();
      results.push({ teamId, ...c, outcome: 'NO_OFFER', reasons: no!.reasons, offerId: null, decisionId: id, replayed: false });
      Object.assign(entry, { outcome: 'NO_OFFER', offerId: null, decisionId: id, reason: no!.reasons[0], seedKey, ...(no!.draw ? { factor: no!.draw.factor, market: no!.draw.market, target: no!.draw.target } : {}) });
    }
  }
  const finalJson = JSON.stringify(summary);
  if (finalJson !== JSON.stringify(readSummary(save))) writeSummary(save, summary);
  return { ...schedule, date, candidates: results, marketModelBuilds: builds };
}
function mergeOutcomes(fresh: Summary, prior: Summary): Summary {
  for (const [t, v] of Object.entries(fresh.teams)) v.candidates = v.candidates.map(e => ({ ...(prior.teams[t]?.candidates.find(p => p.playerId === e.playerId && p.contractId === e.contractId) ?? {}), ...e }));
  return fresh;
}
function expected(error: unknown): NoOffer | null {
  if (error instanceof NoOffer) return error;
  if (error instanceof ExtensionContinuityError) return new NoOffer(['CPU_EXTENSION_CONTINUITY_UNAVAILABLE', bounded(`${error.code}: ${error.message}`)]);
  if (error instanceof ExtensionOfferError && (error.statusCode === 404 || error.statusCode === 422))
    return new NoOffer(error.blockers.length ? classify(error.blockers) : [/continuity|baseline|noon/i.test(error.message) ? 'CPU_EXTENSION_CONTINUITY_UNAVAILABLE' : 'CPU_EXTENSION_NOT_LEGAL', bounded(error.message)]);
  if (error instanceof ExtensionReadError && (error.statusCode === 404 || error.statusCode === 422)) return new NoOffer(['CPU_EXTENSION_NOT_LEGAL', bounded(error.message)]);
  return null;
}

interface EvaluateContext {
  actor: { teamId: string; clock: ExtensionContinuityClock }; c: CpuExtensionCandidate; m: { save_seed: number; current_date: string };
  date: string; windowId: string; capYear: number; seedParts: readonly (string | number)[];
  marketContext: () => { fin: Extract<ReturnType<typeof seasonFinancials>, { ok: true }>; model: MarketModel } | null;
}
/** Runs in the candidate savepoint. Returns a created PENDING offer or throws NoOffer. Probes never write or draw willingness. */
function evaluate(save: SaveHandle, x: EvaluateContext) {
  const { actor, c, date } = x;
  // Frozen identity skips (no reroll when traded away/back, already pending or committed).
  const k = save.sqlite.prepare('SELECT player_id, team_id, terminated_date FROM contract WHERE id=?').get(c.contractId) as { player_id: string; team_id: string; terminated_date: string | null } | undefined;
  if (!k || k.player_id !== c.playerId || k.team_id !== actor.teamId || k.terminated_date !== null) throw new NoOffer(['CPU_EXTENSION_CANDIDATE_CHANGED', 'Frozen candidate is no longer this team\'s unterminated contract']);
  if (save.sqlite.prepare("SELECT 1 FROM extension_offer WHERE contract_id=? AND status='PENDING'").get(c.contractId)) throw new NoOffer(['CPU_EXTENSION_PENDING_OFFER_EXISTS', 'A pending extension offer already exists for this contract']);
  if (save.sqlite.prepare('SELECT 1 FROM contract_extension WHERE contract_id=?').get(c.contractId)) throw new NoOffer(['CPU_EXTENSION_BOOKS_BLOCKED', 'EXTENSION_EXISTING_COMMITMENT: same-contract re-extension is unsupported']);
  // Source authority (cheap, at the actor clock). UNKNOWN stays unavailable, never REJECT.
  const g = gatherExtensionInputs(save, c.contractId, actor);
  const history = g.playerEvidence.contractHistory;
  const serviceMissing = g.blockers.some(b => b.code === 'EXTENSION_SERVICE_EVIDENCE_REQUIRED');
  const statuses = { history: history.status, service: serviceMissing ? 'UNKNOWN' : 'KNOWN' };
  if (history.status !== 'KNOWN' || serviceMissing)
    throw new NoOffer([...(history.status !== 'KNOWN' ? ['CPU_EXTENSION_HISTORY_UNAVAILABLE'] : []), ...(serviceMissing ? ['CPU_EXTENSION_SERVICE_UNAVAILABLE'] : []), ...(history.status !== 'KNOWN' ? [bounded(history.reason)] : [])], { statuses });
  if (g.blockers.length) throw new NoOffer(classify(g.blockers), { statuses, historyId: history.ref });
  const record = g.read('CONTRACT_HISTORY');
  if (record.status !== 'KNOWN' || record.ref !== history.ref) throw new NoOffer(['CPU_EXTENSION_HISTORY_UNAVAILABLE', 'Sourced history head changed during gathering'], { statuses });
  const seasons = record.value.termYears.map(y => y.season);
  if (!seasons.length) throw new NoOffer(['CPU_EXTENSION_HISTORY_UNAVAILABLE', 'Sourced history lists no effective term years'], { statuses });
  // Latest sourced effective term establishes the start; raw saved years were only a triage filter.
  const firstSeason = Math.max(...seasons) + 1;
  const minimum = g.read('MINIMUM_SALARY', c.playerId, c.contractId, firstSeason);
  const yos = g.playerEvidence.yosAtExtensionStart;
  if (minimum.status !== 'KNOWN' || minimum.value.payableSeason !== firstSeason || minimum.value.contractFirstSeason !== history.value.originalTermSeasons[0] || (yos.status === 'KNOWN' && minimum.value.yos !== yos.value) || !Number.isSafeInteger(minimum.value.amount) || minimum.value.amount <= 0)
    throw new NoOffer(['CPU_EXTENSION_MINIMUM_UNAVAILABLE', `No cited applicable minimum matching the original contract for ${firstSeason}`], { statuses: { ...statuses, minimum: minimum.status }, firstSeason });
  const sourced = { statuses: { ...statuses, minimum: 'KNOWN' }, firstSeason, historyId: history.ref, minimumId: minimum.ref, minimum: minimum.value.amount };
  // Continuity precondition (read-only): a verified head exactly at this noon, or fresh registration at the saved noon.
  if (!verifiedExtensionCheckpointAt(save, c.contractId, actor) && x.m.current_date !== date)
    throw new NoOffer(['CPU_EXTENSION_CONTINUITY_UNAVAILABLE', 'No verified continuation at this noon; fresh baselines register only at the saved current noon'], sourced);
  // Public pricing hint, built at most once per day and only after cheap source triage passed.
  const mc = x.marketContext();
  const profile = mc ? playerProfiles(save, [c.playerId], date).get(c.playerId) : undefined;
  const share = mc && profile?.ovr !== null && profile?.ovr !== undefined ? mc.model.shareFor(profile.ovr) : NaN;
  const market = mc && profile && Number.isFinite(share) && share > 0 ? marketSalary(mc.model, profile, mc.fin.lf) : NaN;
  if (!mc || !profile || !Number.isSafeInteger(market) || market <= 0) throw new NoOffer(['CPU_EXTENSION_MARKET_UNAVAILABLE', 'Active rated profile, observed market share and saved signing-year financials are required'], sourced);
  const raw = new Rng(deriveSeed(x.m.save_seed, ...x.seedParts)).nextFloat();
  const factor = P.offerFactor.min + (P.offerFactor.max - P.offerFactor.min) * raw;
  const target = Math.round(market * factor / P.roundTo) * P.roundTo;
  const draw = { phase: 'CPU_GENERATION', sampled: true, raw, factor, market, target };
  const priced = { ...sourced, market, financials: { source: mc.fin.source, projected: mc.fin.projected } };
  // Structural probes (<=2): two flat years; one year only when two fail solely on ordinary term length.
  const inspect = (salaries: number[]) => inspectVeteranExtensionAt(save, { playerId: c.playerId, contractId: c.contractId, firstSeason, salaries } satisfies ExtensionInspectionTerms, actor);
  const priceOnly = new Set(['EXTENSION_FIRST_YEAR_LIMIT', 'EXTENSION_SCHEDULE_RECONCILIATION_REQUIRED']);
  const structural = (r: ReturnType<typeof inspect>) => [...r.blockers, ...r.submission.blockers].filter(b => !priceOnly.has(b.code));
  let years: number = P.termYears[0]!, probe = inspect(Array(years).fill(target));
  const s1 = structural(probe);
  if (s1.length && s1.every(b => b.code === 'EXTENSION_TERM')) { years = P.termYears[1]!; probe = inspect(Array(years).fill(target)); }
  const derived = probe.validation.derived;
  if (!derived || derived.standardFirstYearLimitExact === null) throw new NoOffer(['CPU_EXTENSION_NOT_LEGAL', 'Pure validation produced no derived standard envelope', ...classify(structural(probe)).slice(0, 4)], priced, draw);
  if (structural(probe).length) throw new NoOffer(classify(structural(probe)), priced, draw);
  if (derived.startYearResolution.state === 'RESOLVED') throw new NoOffer(['CPU_EXTENSION_RESOLVED_START_UNSUPPORTED', 'Only pending start-year acceptance is implemented; no offer the response would VOID'], priced, draw);
  const salary = Math.min(target, Math.floor(derived.standardFirstYearLimitExact));
  if (salary < minimum.value.amount) throw new NoOffer(['CPU_EXTENSION_BELOW_LEGAL_FLOOR', `Priced ${salary} is below the cited applicable minimum ${minimum.value.amount}`], { ...priced, salary }, draw);
  // One final inspection of the single selected schedule; the shared submit re-inspects authoritatively.
  const final = inspect(Array(years).fill(salary));
  const blockers = [...final.blockers, ...final.submission.blockers];
  if (blockers.length || !final.legal) throw new NoOffer(classify(blockers), { ...priced, salary, years }, draw);
  const { offer } = submitExtensionOfferInTransaction(save, { terms: { playerId: c.playerId, contractId: c.contractId, firstSeason, salaries: Array(years).fill(salary) },
    idempotencyKey: cpuExtensionIdempotencyKey(date, x.windowId, actor.teamId, c.contractId), actor, authority: { kind: 'CPU_SIMULATION', generationReceiptId: receiptId(date, actor.teamId, c) } });
  return { offerId: offer.id, market, factor, target, salary, years };
}
