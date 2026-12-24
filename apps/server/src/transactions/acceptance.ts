import { readNamespace } from '../save/namespaceStore.js';
import { unsignedTradeRights } from '../draft/tradeRights.js';
import { gameSettings } from '../save/gameSettings.js';
import { savedSettingsIfAny } from '../save/settingsMemo.js';
import {
  evaluateTrade, observedBpmWeight, valuePick, type ContractOption, type EvaluationInput, type EvidenceSource, type PickProtectionSpec, type PickValuationInput, type PriorLeg,
  type PriorRejection, type TradeEvaluation, type ValuedPick, type ValuedPlayer,
} from '@nba/ai';
import { buildLeagueCalendar, type Contract, type Trade } from '@nba/cba';
import { bpmFromOverall } from '@nba/engine';
import {
  contract, contractYear, draftPick, game, injury, person, pickProtection, player, playerSeasonAdvanced, playerSeasonStats, rosterSlot, saveMeta, season as seasonTable,
  swapRight, team, trade, tradeOffer, type SaveHandle,
} from '@nba/schema';
import { and, desc, eq, isNull, lt } from 'drizzle-orm';
import { savedPublicStats } from '../save/publicStats.js';
import { ageOn, SaveReader } from '../save/readModel.js';

/** Accept a valid date or zoned ISO instant; compare UTC calendar dates, never timestamp strings. */
function evidenceDate(raw: string | null): string | undefined {
  if (!raw || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(raw)) return;
  const day = raw.slice(0, 10);
  const date = new Date(day);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) return;
  const instant = new Date(raw);
  return Number.isFinite(instant.getTime()) ? instant.toISOString().slice(0, 10) : undefined;
}

/**
 * Assets the evaluator genuinely cannot value (the only remaining COUNTERPARTY_ACCEPTANCE_UNAVAILABLE causes).
 * Everything else, including multi-year, option, partial/non-guaranteed, two-way, minimum, injured and
 * no-BPM players and ordinary draft picks (PICK_VALUE_V1), is valued by a documented GAME approximation.
 */
export const UNVALUABLE_REASONS = {
  AUTHORITY: 'Only two-team proposals that involve the proposing team, with verified financial inputs, can be evaluated.',
  PICK_VALUATION: 'This pick is past, selected, extinguished, in a swap pool or carries a protection kind the pick model does not value.',
  FROZEN_PICK: 'Frozen picks cannot be traded (B8), so they are never valued.',
  ROSTER_RECORD: 'The counterparty has no roster player with a valid position and years of service.',
  PLAYER_RECORD: 'The player record is missing, retired or has no valid position.',
  CONTRACT_OWNERSHIP: 'The player needs exactly one live contract held by the sending team.',
  CONTRACT_TYPE: 'Ten-day, hardship, offer-sheet and rookie-extension contracts need special salary inputs (a signed sign-and-trade contract is valued on its fixed terms).',
  TRADE_KICKER: 'An unwaived trade kicker changes the acquiring salary; it has no valuation input yet.',
  CONTRACT_TERMS: 'Remaining contract years are not consecutive from the current cap season, or salaries are invalid.',
  SEASON_ENDING_INJURY: 'Players expected out past the end of the regular season are not valued (GAME convention).',
  EVIDENCE_INTEGRITY: 'Saved current-season evidence is dirty, mismatched, future-dated or out of range.',
  NO_PRODUCTION_EVIDENCE: 'There is no public BPM, sample or public rating to value this player.',
} as const;
export type UnvaluableReason = keyof typeof UNVALUABLE_REASONS;
export interface CounterpartyAcceptance { evaluation?: TradeEvaluation; unavailable?: { reason: UnvaluableReason; assetId?: string } }

const UNSUPPORTED_TYPES = new Set(['TEN_DAY', 'HARDSHIP_TEN_DAY', 'OFFER_SHEET', 'ROOKIE_EXTENSION']);
/**
 * With no public rating to anchor to, the sample at which observed BPM is used alone (work-queue Item 1:
 * with a rating, observed BPM always blends via `observedBpmWeight`, capped at 0.65). The same threshold
 * gates the ±20 BPM integrity check.
 */
const FULL_SAMPLE = { minutes: 500, games: 10 };
/** Availability assumed when a player is listed injured with no expected return date. */
const UNKNOWN_INJURY_AVAILABILITY = 0.85;
/** Two-way players are limited to 50 active League games: half a standard role (GAME convention). */
const TWO_WAY_ROLE = 0.5;
export const REJECTION_MEMORY_CODE = 'AI_REJECTION_MEMORY_V1';

const days = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
const VALID_POSITIONS = ['PG', 'SG', 'SF', 'PF', 'C'];
const validPositions = (positions: unknown) => Array.isArray(positions) && positions.length > 0 &&
  positions.every(p => typeof p === 'string' && VALID_POSITIONS.includes(p));

/**
 * Persisted memory the evaluator needs about this pair of teams (server-loaded, replay-safe).
 * `proposerTeamId` is the team making the proposal (the user's team for user proposals).
 */
export function negotiationMemory(save: SaveHandle, proposerTeamId: string, teamId: string, currentDate: string): NonNullable<EvaluationInput['memory']> {
  const rejections: PriorRejection[] = [];
  for (const o of save.db.select().from(tradeOffer).where(eq(tradeOffer.status, 'REJECTED')).all()) {
    if (o.proposerTeamId !== proposerTeamId || !o.teamIds.includes(teamId) || o.createdDate > currentDate || days(o.createdDate, currentDate) >= 30) continue;
    const note = o.legalityResult?.warnings.find(w => w.code === REJECTION_MEMORY_CODE);
    try {
      const m = note ? JSON.parse(note.detail) as { teamId: string; incoming: string[]; outgoing: string[]; cashDelta: number } : undefined;
      if (m && m.teamId === teamId) rejections.push({ date: o.createdDate, incoming: m.incoming, outgoing: m.outgoing, cashDelta: m.cashDelta });
    } catch { /* unreadable memory is ignored, never trusted */ }
  }
  const legs: PriorLeg[] = [];
  for (const t of save.db.select().from(trade).where(eq(trade.status, 'EXECUTED')).all()) {
    if (!t.teamIds.includes(proposerTeamId) || !t.teamIds.includes(teamId) || t.date > currentDate || days(t.date, currentDate) >= 30) continue;
    const a = t.matchingPlan._acceptance as { teamId?: string; components?: PriorLeg['components'] } | undefined;
    if (a?.teamId === teamId && Array.isArray(a.components)) legs.push({ date: t.date, components: a.components.map(c => ({ id: c.id, side: c.side, projectedWar: c.projectedWar, ...(c.talentWar !== undefined ? { talentWar: c.talentWar } : {}) })) });
  }
  return { rejections, legs };
}

type PlayerRow = typeof player.$inferSelect;
type PersonRow = typeof person.$inferSelect;
type AdvancedRow = typeof playerSeasonAdvanced.$inferSelect;
type StatsRow = typeof playerSeasonStats.$inferSelect;

/**
 * Valuation evidence read once from the transaction's snapshot. The user-trade adapter builds one per
 * evaluation; the CPU trade generator builds one per trading day and values the whole league with it.
 * Either way every player is valued by the same `valuePlayer`, so the two can never disagree.
 */
export interface ValuationEnv {
  season: number;
  currentDate: string;
  people: Map<string, PlayerRow>;
  persons: Map<string, PersonRow>;
  slots: (typeof rosterSlot.$inferSelect)[];
  advanced: Map<string, AdvancedRow[]>;
  stats: Map<string, StatsRow[]>;
  prior: ReturnType<typeof savedPublicStats>;
  ratings: Map<string, { overall: number | null; potential: number | null }>;
  keyDates: ReturnType<typeof buildLeagueCalendar>['keyDates'];
  contractsByPlayer: Map<string, Contract[]>;
  yearRows: (contractId: string) => (typeof contractYear.$inferSelect)[];
  openInjury: (playerId: string) => (typeof injury.$inferSelect) | undefined;
}

const group = <T>(rows: T[], key: (r: T) => string) => {
  const out = new Map<string, T[]>();
  for (const r of rows) (out.get(key(r)) ?? out.set(key(r), []).get(key(r))!).push(r);
  return out;
};

/** `ratingIds`: the players whose public ratings may be needed (the ratings fallback). */
export function valuationEnv(save: SaveHandle, season: number, currentDate: string, models: Map<string, Contract>, ratingIds: readonly string[]): ValuationEnv {
  const years = new Map<string, (typeof contractYear.$inferSelect)[]>();
  const injuries = new Map<string, (typeof injury.$inferSelect) | undefined>();
  const ended = new Set(save.db.select({ id: contract.id }).from(contract)
    .where(lt(contract.termEnd, currentDate)).all().map(c => c.id));
  return {
    season, currentDate,
    people: new Map(save.db.select().from(player).all().map(p => [p.personId, p])),
    persons: new Map(save.db.select().from(person).all().map(p => [p.id, p])),
    slots: save.db.select().from(rosterSlot).all(),
    advanced: group(save.db.select().from(playerSeasonAdvanced).all().filter(r => r.season === season && r.seasonType === 'REGULAR_SEASON'), r => r.playerId),
    stats: group(save.db.select().from(playerSeasonStats).all().filter(r => r.season === season && r.seasonType === 'REGULAR_SEASON'), r => r.playerId),
    prior: savedPublicStats(readNamespace(save, 'publicStatsSource'), season, currentDate),
    ratings: new SaveReader(save).publicRatings(ratingIds),
    keyDates: buildLeagueCalendar(season).keyDates,
    contractsByPlayer: group([...models.values()].filter(c => !ended.has(c.id)), c => c.playerId),
    yearRows: (contractId) => years.get(contractId) ?? years.set(contractId, save.db.select().from(contractYear).where(eq(contractYear.contractId, contractId)).all()).get(contractId)!,
    openInjury: (playerId) => {
      if (!injuries.has(playerId)) {
        injuries.set(playerId, save.db.select().from(injury).where(and(eq(injury.playerId, playerId), isNull(injury.actualReturn))).all()
          .sort((x, y) => (x.expectedReturn ?? '').localeCompare(y.expectedReturn ?? '')).at(-1));
      }
      return injuries.get(playerId);
    },
  };
}

/** The roster rows that drive a team's direction and needs (invalid rows are skipped, not fatal). */
export function evaluationRoster(env: ValuationEnv, teamId: string): EvaluationInput['roster'] {
  return env.slots.filter(s => s.teamId === teamId).map(s => env.people.get(s.playerId))
    .filter((p): p is PlayerRow => !!p && validPositions(p.positions) && Number.isSafeInteger(p.yos) && p.yos >= 0)
    .map(p => ({ id: p.personId, position: p.positions[0]!, yos: p.yos }));
}

/** One player's valuation inputs, or the reason the evaluator cannot value him. */
export function valuePlayer(env: ValuationEnv, playerId: string, fromTeamId: string): ValuedPlayer | { reason: UnvaluableReason } {
  const { season, currentDate } = env;
  const p = env.people.get(playerId);
  if (!p || p.retiredSeason !== null || !validPositions(p.positions)) return { reason: 'PLAYER_RECORD' };
  const contracts = env.contractsByPlayer.get(playerId) ?? [];
  const c = contracts[0];
  if (contracts.length !== 1 || !c || c.teamId !== fromTeamId) return { reason: 'CONTRACT_OWNERSHIP' };
  if (UNSUPPORTED_TYPES.has(c.type)) return { reason: 'CONTRACT_TYPE' };
  if (c.tradeKickerPct) return { reason: 'TRADE_KICKER' };

  // ── Contract terms: team cost, guarantee and the live option per remaining season. ──
  const years = c.years.filter(y => y.season >= season).sort((x, y) => x.season - y.season);
  if (!years.length || years.length > 6 || years.some((y, i) => y.season !== season + i || !Number.isSafeInteger(y.baseSalary) || y.baseSalary < 0 ||
    !Number.isSafeInteger(y.likelyBonus) || y.likelyBonus < 0 || !Number.isSafeInteger(y.guarantee.amount) || y.guarantee.amount < 0)) return { reason: 'CONTRACT_TERMS' };
  const rows = env.yearRows(c.id);
  const terms = years.map(y => {
    // A one-year reimbursed veteran minimum costs the team its reimbursed cap hit (league pays the rest).
    const cost = y.reimbursedCapHit ?? y.baseSalary + y.likelyBonus;
    const row = rows.find(r => r.season === y.season);
    const raw: ContractOption = y.option === 'ROOKIE_TEAM_OPTION' ? 'TEAM' : y.option;
    // Exercised options are guaranteed terms; a current-year option is live only before its deadline.
    const live = raw !== 'NONE' && row?.optionExercised !== true &&
      (y.season > season || (row?.optionExercised === null && !!row.optionDeadline && row.optionDeadline >= currentDate));
    return { cost, guaranteed: y.guarantee.type === 'FULL' ? cost : Math.min(cost, y.guarantee.amount), option: live ? raw : 'NONE' as ContractOption };
  });

  // ── Injury: availability discount for the rest of the season; season-ending is not valued. ──
  const open = env.openInjury(playerId);
  let availability = 1;
  if (open?.expectedReturn) {
    if (open.expectedReturn > env.keyDates.regularSeasonEnd) return { reason: 'SEASON_ENDING_INJURY' };
    const from = currentDate > env.keyDates.regularSeasonStart ? currentDate : env.keyDates.regularSeasonStart;
    const span = days(from, env.keyDates.regularSeasonEnd);
    availability = span > 0 ? Math.max(0, 1 - Math.max(0, days(from, open.expectedReturn)) / span) : 1;
  } else if (p.injuryStatus !== 'HEALTHY') {
    if (/season/i.test(p.injuryStatus)) return { reason: 'SEASON_ENDING_INJURY' };
    availability = UNKNOWN_INJURY_AVAILABILITY;
  }

  // ── Production evidence: current season (all stints), else prior-season snapshot, else ratings. ──
  const publicRows = env.advanced.get(playerId) ?? [];
  const publicStats = env.stats.get(playerId) ?? [];
  let observed: number | undefined, minutes = 0, games = 0, source: EvidenceSource = 'PRIOR_SEASON';
  if (publicRows.length || publicStats.length) {
    // Current-season rows are authoritative: integrity failures never fall back to history.
    source = 'CURRENT_SEASON';
    if (publicRows.length !== publicStats.length) return { reason: 'EVIDENCE_INTEGRITY' };
    let weighted = 0;
    for (const box of publicStats) {
      const adv = publicRows.find(r => r.teamId === box.teamId);
      const computed = evidenceDate(adv?.computedAt ?? null);
      if (!adv || adv.dirty || !computed || computed > currentDate || computed < `${season}-07-01` ||
        !Number.isSafeInteger(box.gp) || box.gp < 0 || !Number.isSafeInteger(box.secondsDs) || box.secondsDs < 0 || box.secondsDs > box.gp * 100 * 600) return { reason: 'EVIDENCE_INTEGRITY' };
      if (typeof adv.bpm !== 'number' || !Number.isFinite(adv.bpm)) continue;
      const m = box.secondsDs / 600;
      weighted += adv.bpm * m; minutes += m; games += box.gp;
    }
    if (minutes > 0) observed = weighted / minutes;
  } else {
    // Prior-season all-team totals follow the player, never the importing roster's team.
    const historical = env.prior?.players[playerId];
    if (historical && historical.teamId === null && historical.plusMinus === null) {
      const bpm = historical.advanced?.bpm, mp = historical.totals?.mp, gp = historical.totals?.games;
      if (typeof bpm === 'number' && Number.isFinite(bpm) && typeof mp === 'number' && Number.isFinite(mp) && mp > 0 &&
        typeof gp === 'number' && Number.isSafeInteger(gp) && gp > 0 && mp <= gp * 100) { observed = bpm; minutes = mp; games = gp; }
    }
  }
  let bpm: number;
  const fullSample = observed !== undefined && minutes >= FULL_SAMPLE.minutes && games >= FULL_SAMPLE.games;
  if (fullSample && Math.abs(observed!) > 20) return { reason: 'EVIDENCE_INTEGRITY' };
  const overall = env.ratings.get(playerId)?.overall;
  if (typeof overall === 'number' && Number.isFinite(overall)) {
    // Item 1: observed BPM always shrinks toward the displayed public rating, which keeps >= 35% weight (GAME convention).
    const w = observed === undefined ? 0 : observedBpmWeight(minutes, games);
    const obs = observed === undefined ? 0 : fullSample ? observed : Math.max(-15, Math.min(15, observed));
    bpm = w * obs + (1 - w) * bpmFromOverall(overall);
    source = w > 0 ? 'BLEND' : 'RATINGS';
  } else if (fullSample) {
    bpm = observed!; // no rating to anchor to: a full sample stands alone (pre-Item-1 behaviour)
  } else return { reason: 'NO_PRODUCTION_EVIDENCE' };
  return { id: playerId, position: p.positions[0]!, bpm, salaries: terms.map(t => t.cost),
    terms: terms.map(t => ({ guaranteed: t.guaranteed, option: t.option })), age: ageOn(env.persons.get(playerId)?.birthDate ?? null, currentDate),
    availability, roleFactor: c.type === 'TWO_WAY' ? TWO_WAY_ROLE : 1, evidence: source };
}

// ── Draft picks (PICK_VALUE_V1) ──────────────────────────────────────────────────────────────

/** Games before the record and the roster rating weigh equally in projected strength (GAME convention). */
export const STRENGTH_RECORD_HALF_WEIGHT_GAMES = 20;
export interface TeamStrength { teamId: string; games: number; winPct: number; top8: number; strength: number; rank: number }

/**
 * Projected strength per team, ranked 1 = weakest (GAME convention). Strength blends the regular-season
 * win percentage, weighted gp / (gp + 20), with the team's roster-rating percentile (mean OVR of its
 * top 8 standard players). It drives each pick's expected draft position.
 */
export function teamStrengths(save: SaveHandle, season: number): Map<string, TeamStrength> {
  const teams = save.db.select({ id: team.id }).from(team).all().map(t => t.id).sort();
  const finals = save.db.select().from(game).where(and(eq(game.season, season), eq(game.status, 'FINAL'), eq(game.seasonType, 'REGULAR_SEASON'))).all();
  const slots = save.db.select().from(rosterSlot).all().filter(s => s.slotType === 'STANDARD');
  const ratings = new SaveReader(save).ratings(slots.map(s => s.playerId));
  const raw = teams.map(id => {
    const mine = finals.filter(g => g.homeTeamId === id || g.awayTeamId === id);
    const wins = mine.filter(g => (g.homeTeamId === id) === ((g.homeScore ?? 0) > (g.awayScore ?? 0))).length;
    const ovr = slots.filter(s => s.teamId === id).map(s => ratings.get(s.playerId)?.overall ?? 0).sort((a, b) => b - a).slice(0, 8);
    return { teamId: id, games: mine.length, winPct: mine.length ? wins / mine.length : 0.5, top8: ovr.length ? ovr.reduce((a, b) => a + b, 0) / ovr.length : 0 };
  });
  const byRating = [...raw].sort((a, b) => a.top8 - b.top8 || a.teamId.localeCompare(b.teamId));
  const scored = raw.map(t => {
    const ratingPct = (byRating.indexOf(t) + 0.5) / raw.length;
    const w = t.games / (t.games + STRENGTH_RECORD_HALF_WEIGHT_GAMES);
    return { ...t, strength: w * t.winPct + (1 - w) * ratingPct };
  });
  const ranked = [...scored].sort((a, b) => a.strength - b.strength || a.teamId.localeCompare(b.teamId));
  return new Map(ranked.map((t, i) => [t.teamId, { ...t, rank: i + 1 }]));
}

const PROTECTION_KINDS = new Set(['TOP_N', 'RANGE', 'LOTTERY', 'UNPROTECTED']);

/** Strength comes from the latest season row (its record), even after the cap year rolls on July 1. */
export function strengthSeason(save: SaveHandle): number {
  return save.db.select({ s: seasonTable.season }).from(seasonTable).orderBy(desc(seasonTable.season)).get()?.s ?? 0;
}

/**
 * Pure PICK_VALUE_V1 input for one saved pick (its own-year protection row, the unexercised swap rows),
 * or the reason it cannot be valued. Frozen picks (any freeze flag, B8) are never valued: the CBA
 * validator refuses them and the generator never offers them. Shared by the adapter and the generator.
 */
export function pickInput(row: typeof draftPick.$inferSelect, protections: (typeof pickProtection.$inferSelect)[], openSwaps: (typeof swapRight.$inferSelect)[],
  nextDraftYear: number, strengths: () => Map<string, TeamStrength>): PickValuationInput | { reason: UnvaluableReason } {
  if (row.extinguished || row.resolvedPlayerId || row.draftYear < nextDraftYear || (row.round !== 1 && row.round !== 2)) return { reason: 'PICK_VALUATION' };
  if (row.frozenTriggerSeason !== null || row.frozenPermanent) return { reason: 'FROZEN_PICK' };
  if (openSwaps.some(s => s.pool.includes(row.id))) return { reason: 'PICK_VALUATION' };
  const own = protections.filter(r => r.pickId === row.id).sort((a, b) => a.seq - b.seq)[0];
  if (own && !PROTECTION_KINDS.has(own.kind)) return { reason: 'PICK_VALUATION' };
  const protection: PickProtectionSpec | undefined = !own || own.kind === 'UNPROTECTED' ? undefined
    : own.kind === 'TOP_N' ? { kind: 'TOP_N', n: own.rangeMax ?? 0 }
      : own.kind === 'RANGE' ? { kind: 'RANGE', min: own.rangeMin ?? 0, max: own.rangeMax ?? 0 } : { kind: 'LOTTERY' };
  const resolved = row.resolvedPickNumber === null ? null : row.round === 1 ? row.resolvedPickNumber : row.resolvedPickNumber - 30;
  return { round: row.round, yearsOut: Math.max(0, row.draftYear - nextDraftYear), expectedPosition: row.resolvedPickNumber ?? strengths().get(row.originalOwnerId)?.rank ?? 15.5,
    resolvedPosition: resolved, ...(protection ? { protection } : {}), lockedToLast: row.penaltyMoveToEnd };
}

/** One saved pick's PICK_VALUE_V1 value, or the reason it cannot be valued. */
export function valuePickAsset(save: SaveHandle, pickId: string, nextDraftYear: number, cap: number,
  strengths: () => Map<string, TeamStrength>, currentDraftYear?: number): ValuedPick | { reason: UnvaluableReason } {
  const row = save.db.select().from(draftPick).where(eq(draftPick.id, pickId)).get();
  if (!row) return { reason: 'PICK_VALUATION' };
  const horizon = currentDraftYear === row.draftYear && row.resolvedPickNumber !== null ? currentDraftYear : nextDraftYear;
  const input = pickInput(row, save.db.select().from(pickProtection).where(eq(pickProtection.pickId, pickId)).all(),
    save.db.select().from(swapRight).all().filter(s => s.exercised === null), horizon, strengths);
  if ('reason' in input) return input;
  return { id: pickId, value: valuePick(input, cap).value, yearsOut: input.yearsOut };
}

export interface AcceptanceOptions {
  /** Explicit CPU participant for a managed multi-team proposal. */
  currentDraftYear?: number;
  targetTeamId?: string;
  /** The team making the proposal; the other team is evaluated. Defaults to the saved user team. */
  proposerTeamId?: string;
  /** First draft that can still be traded (the trade context's `nextDraftYear`). Defaults to season + 1. */
  nextDraftYear?: number;
  /**
   * Read-only evidence reused across inspections of one unchanged database state (see `AcceptanceReuse`).
   * Absent = every call reads its own evidence, exactly as before.
   */
  reuse?: AcceptanceReuse;
}

/**
 * Per-state cache for a caller that inspects many proposals without writing in between (the CPU room-trade search).
 * The caller owns validity: create a fresh object whenever the database may have changed. `env` is only reused for the
 * same models/season/date; it is built with every model player's ratings (a superset of any proposal's ids; ratings are per-player).
 */
export interface AcceptanceReuse { env?: ValuationEnv; models?: Map<string, Contract>; season?: number; date?: string; strengths?: Map<string, TeamStrength> }

/** Server-only adapter: all valuation evidence comes from the transaction's saved snapshot. */
export function counterpartyAcceptance(save: SaveHandle, proposal: Trade,
  meta: { saveSeed: number; dayIndex: number; currentDate: string; userTeamId: string | null },
  season: number, models: Map<string, Contract>, financials: EvaluationInput['financials'], options: AcceptanceOptions = {}): CounterpartyAcceptance {
  const no = (reason: UnvaluableReason, assetId?: string): CounterpartyAcceptance => ({ unavailable: { reason, ...(assetId ? { assetId } : {}) } });
  const proposer = options.proposerTeamId ?? meta.userTeamId;
  if ((options.targetTeamId === undefined ? proposal.teams.length !== 2 : proposal.teams.length < 2 || proposal.teams.length > 4) || !proposer || !proposal.teams.includes(proposer) ||
    (options.targetTeamId !== undefined && (options.targetTeamId === proposer || !proposal.teams.includes(options.targetTeamId))) ||
    !Number.isSafeInteger(meta.saveSeed) || !Number.isSafeInteger(meta.dayIndex) || meta.dayIndex < 0 ||
    !Number.isSafeInteger(financials.cap) || !Number.isSafeInteger(financials.minimumSalary) || financials.minimumSalary <= 0 ||
    financials.cap <= 13 * financials.minimumSalary) return no('AUTHORITY');
  const teamId = options.targetTeamId ?? proposal.teams.find(id => id !== proposer)!;
  const reuse = options.reuse;
  const own = () => valuationEnv(save, season, meta.currentDate, models, proposal.assets.flatMap(a => a.kind === 'PLAYER' ? [a.playerId] : []));
  // Reuse pays only when one state is inspected more than once: the first call builds just its proposal's evidence,
  // the second builds (and caches) the all-model-players superset.
  const same = !!reuse && reuse.models === models && reuse.season === season && reuse.date === meta.currentDate;
  const env = !reuse ? own()
    : same && reuse.env ? reuse.env
    : same ? (reuse.env = valuationEnv(save, season, meta.currentDate, models, [...models.values()].map(c => c.playerId)))
    : (reuse.models = models, reuse.season = season, reuse.date = meta.currentDate, delete reuse.env, own());
  // Roster members without a valid position or YOS are skipped for direction/needs, not a reason to refuse.
  const roster = evaluationRoster(env, teamId);
  if (!roster.length) return no('ROSTER_RECORD');
  const incoming: ValuedPlayer[] = [], outgoing: ValuedPlayer[] = [];
  const incomingPicks: ValuedPick[] = [], outgoingPicks: ValuedPick[] = [];
  let strengths: Map<string, TeamStrength> | undefined = reuse?.strengths;
  const nextDraftYear = options.nextDraftYear ?? season + 1;
  let cashIn = 0, cashOut = 0;
  for (const a of proposal.assets) {
    if (a.from !== teamId && a.to !== teamId) continue;
    if (a.kind === 'CASH') {
      if (a.to === teamId) cashIn += a.amount; else cashOut += a.amount;
      if (!Number.isSafeInteger(cashIn) || !Number.isSafeInteger(cashOut)) return no('AUTHORITY');
      continue;
    }
    if (a.kind === 'DRAFT_RIGHTS') {
      const right = unsignedTradeRights(save).find(r => r.playerId === a.playerId && r.owner === a.from);
      if (!right || right.number === null) return no('PICK_VALUATION', a.playerId);
      const v = valuePick({ round: right.round as 1 | 2, yearsOut: 0, expectedPosition: right.number }, financials.cap);
      (a.to === teamId ? incomingPicks : outgoingPicks).push({ id: a.playerId, value: v.value, yearsOut: 0 });
      continue;
    }
    if (a.kind === 'PICK') {
      const k = valuePickAsset(save, a.pickId, nextDraftYear, financials.cap, () => (strengths ??= (reuse ? (reuse.strengths ??= teamStrengths(save, strengthSeason(save))) : teamStrengths(save, strengthSeason(save)))), options.currentDraftYear);
      if ('reason' in k) return no(k.reason, a.pickId);
      (a.to === teamId ? incomingPicks : outgoingPicks).push(k);
      continue;
    }
    if (a.kind !== 'PLAYER') return no('AUTHORITY');
    const v = valuePlayer(env, a.playerId, a.from);
    if ('reason' in v) return no(v.reason, a.playerId);
    (a.to === teamId ? incoming : outgoing).push(v);
  }
  return { evaluation: evaluateTrade({ saveSeed: meta.saveSeed, dayIndex: meta.dayIndex, date: meta.currentDate, teamId, financials,
    difficulty: proposer === meta.userTeamId && teamId !== meta.userTeamId ? gameSettings(savedSettingsIfAny(save)).tradeDifficulty : 1,
    roster, incoming, outgoing, cashIn, cashOut,
    ...(incomingPicks.length || outgoingPicks.length ? { incomingPicks, outgoingPicks } : {}),
    memory: negotiationMemory(save, proposer, teamId, meta.currentDate) }) };
}

/** Back-compatible accessor: the evaluation, or undefined when the proposal cannot be valued. */
export function trustedCounterpartyEvaluation(...args: Parameters<typeof counterpartyAcceptance>): TradeEvaluation | undefined {
  return counterpartyAcceptance(...args).evaluation;
}

export function counterpartyAcceptanceBlocker(result?: CounterpartyAcceptance | TradeEvaluation) {
  const r: CounterpartyAcceptance = !result ? { unavailable: { reason: 'AUTHORITY' } } : 'currency' in result ? { evaluation: result } : result;
  if (!r.evaluation) {
    const u = r.unavailable ?? { reason: 'AUTHORITY' as const };
    return { code: 'COUNTERPARTY_ACCEPTANCE_UNAVAILABLE', ...(u.assetId ? { assetId: u.assetId } : {}),
      detail: `Counterparty cannot value this proposal (${u.reason}): ${UNVALUABLE_REASONS[u.reason]}` };
  }
  const e = r.evaluation;
  if (!e.accepted) return { code: 'COUNTERPARTY_REJECTED',
    detail: `Counterparty ${e.direction} rejects: ${e.reasons.map(x => `${x.code} (${x.detail})`).join('; ')} Utility ${Math.round(e.utility)}; required edge ${e.minimumEdge}; incoming ${Math.round(e.incomingValue)}, outgoing ${Math.round(e.outgoingValue)}, roster needs ${e.needDelta}, cash ${e.cashDelta}.` };
  return null;
}
