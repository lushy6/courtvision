import { createHash } from 'node:crypto';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { COACH_PERK_BRANCH, COACH_PERK_EFFECTS, COACH_PERK_IDS, perkValue, UNSUPPORTED_COACH_PERKS, type GameSimInput, type CoachPerkBranch, type CoachPerkId, type CoachPerkTier, type CoachPerkTiers } from '@nba/engine';
import { award, coach, coachProfile, game, playoffSeries, saveMeta, staff, type SaveHandle } from '@nba/schema';
import { teamStrengths } from '../transactions/acceptance.js';
import { savedSettingsIfAny } from '../save/settingsMemo.js';
import { CPU_GAME_PLANS } from './cpuGamePlans.js';

/**
 * COACH-4 coach XP, unlocks and tier upgrades (GAME model, persisted in `saveMeta.settings.coachProgression`).
 *
 * XP sources, each a one-time receipt keyed by its evidence so replaying or re-settling cannot farm XP:
 * - `rs:<season>:<team>`: regular-season overperformance against a baseline snapshotted the first time the season is
 *   settled (expected win% from the saved record + roster-rating strength, `teamStrengths`); only games after the
 *   snapshot count, so a mid-season save never rewards games played before it.
 * - `series:<id>`: a won playoff series (Play-In and Cup excluded).
 * - `dev:<season>:<player>:<goal>`: a P10-9 badge-goal milestone reached in training (capped per coach per season).
 * - `coy:<season>`: the saved GAME Coach of the Year vote; imported/unknown award rows never grant XP.
 * Every XP_PER_POINT XP is one skill point; tiers cost TIER_COST points (Bronze, Silver, Gold).
 * CPU coaches, and a user coach not set to manual, spend points deterministically by their rating profile.
 */
export const COACH_XP = {
  perPoint: 100,
  tierCost: [1, 2, 3] as const,
  /** XP per win above expectation, capped per season. */
  overperformancePerWin: 8,
  overperformanceCap: 120,
  series: { R1: 40, R2: 60, CONF_FINALS: 80, FINALS: 120 } as Record<string, number>,
  devMilestone: 20,
  devMilestoneSeasonCap: 60,
  coachOfYear: 100,
  /** Starting XP for coaches present at initialization: 10 per rating point of their best rating above 70, capped. */
  startingPerRatingPoint: 10,
  startingRatingFloor: 70,
  startingCap: 300,
  /** Expected win% = base + span * strength (strength 0-1). */
  expectedBase: 0.25,
  expectedSpan: 0.5,
} as const;

export type XpSource = 'REGULAR_SEASON_OVERPERFORMANCE' | 'PLAYOFF_SERIES_WIN' | 'DEVELOPMENT_MILESTONE' | 'COACH_OF_THE_YEAR';
interface CoachAwardCandidate { teamId: string; staffId: string; games: number; wins: number; expectedWinPct: number; score: number; tieKey: string }
export interface CoachAwardVote { model: 'GAME_COACH_OF_YEAR_V1'; date: string; awardId: string; personId: string; winner: CoachAwardCandidate; candidates: CoachAwardCandidate[] }
export interface CoachProgressionEntry { xp: number; spent: number; tiers: CoachPerkTiers; manual: boolean }
export interface CoachProgressionState {
  version: 1;
  coaches: Record<string, CoachProgressionEntry>;
  receipts: Record<string, { staffId: string; xp: number; source: XpSource; season: number }>;
  baselines: Record<string, Record<string, { expectedWinPct: number; games: number; wins: number; staffId?: string }>>;
  awardVotes?: Record<string, CoachAwardVote>;
}
export class CoachPerkError extends Error {
  constructor(public readonly statusCode: 400 | 403 | 409, message: string) { super(message); }
}

export function progressionState(save: SaveHandle): CoachProgressionState | undefined {
  const s = savedSettingsIfAny(save)?.coachProgression as CoachProgressionState | undefined;
  // Progression callers mutate their working copy before persisting it.
  return s?.version === 1 ? structuredClone(s) : undefined;
}
function persist(save: SaveHandle, value: CoachProgressionState) {
  const meta = save.db.select({ settings: saveMeta.settings }).from(saveMeta).get()!;
  save.db.update(saveMeta).set({ settings: { ...meta.settings, coachProgression: value } }).run();
}
const blank = (xp = 0): CoachProgressionEntry => ({ xp, spent: 0, tiers: {}, manual: false });
export const availablePoints = (e: CoachProgressionEntry) => Math.floor(e.xp / COACH_XP.perPoint) - e.spent;
export const isSupportedPerk = (id: CoachPerkId) => UNSUPPORTED_COACH_PERKS[id] === undefined;

/** Explicit save-creation/open boundary. Seeds every existing coach once; no writes when already initialized. */
export function ensureCoachProgression(save: SaveHandle): void {
  if (!save.db.select({ id: saveMeta.saveSeed }).from(saveMeta).get() || progressionState(save)) return;
  const state: CoachProgressionState = { version: 1, coaches: {}, receipts: {}, baselines: {} };
  for (const c of save.db.select().from(coach).orderBy(asc(coach.staffId)).all()) {
    const best = Math.max(c.tacticalOffense, c.tacticalDefense, c.playerDevelopment, c.manManagement);
    state.coaches[c.staffId] = blank(Math.min(COACH_XP.startingCap, Math.max(0, best - COACH_XP.startingRatingFloor) * COACH_XP.startingPerRatingPoint));
  }
  autoAllocate(save, state);
  persist(save, state);
}

function headCoaches(save: SaveHandle): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of save.db.select({ id: staff.id, teamId: staff.teamId }).from(staff).where(eq(staff.role, 'HEAD_COACH')).orderBy(asc(staff.id)).all()) {
    if (r.teamId && !out.has(r.teamId)) out.set(r.teamId, r.id);
  }
  return out;
}

function grant(state: CoachProgressionState, key: string, staffId: string, xp: number, source: XpSource, season: number): boolean {
  if (state.receipts[key]) return false;
  state.receipts[key] = { staffId, xp, source, season };
  (state.coaches[staffId] ??= blank()).xp += xp;
  return true;
}

function regularSeasonRecords(save: SaveHandle, s: number): Map<string, { games: number; wins: number }> {
  const out = new Map<string, { games: number; wins: number }>();
  const rows = save.db.select({ h: game.homeTeamId, a: game.awayTeamId, hs: game.homeScore, as: game.awayScore }).from(game)
    .where(and(eq(game.season, s), eq(game.seasonType, 'REGULAR_SEASON'), eq(game.status, 'FINAL'))).all();
  for (const g of rows) {
    const hw = (g.hs ?? 0) > (g.as ?? 0);
    for (const [id, won] of [[g.h, hw], [g.a, !hw]] as const) {
      const r = out.get(id) ?? { games: 0, wins: 0 };
      r.games++; if (won) r.wins++;
      out.set(id, r);
    }
  }
  return out;
}

/**
 * Settle due XP receipts for `season` and spend points for auto-allocating coaches. Idempotent; called once per
 * advance (never per game or possession). No-op for saves without progression state.
 */
export function settleCoachProgression(save: SaveHandle, s: number): void {
  if (!progressionState(save)) return;
  save.sqlite.transaction(() => settleProgressionInTransaction(save, s))();
}
function settleProgressionInTransaction(save: SaveHandle, s: number): void {
  const state = progressionState(save);
  if (!state) return;
  let changed = false;
  const key = String(s);
  const heads = headCoaches(save);
  if (!state.baselines[key]) {
    const records = regularSeasonRecords(save, s);
    state.baselines[key] = Object.fromEntries([...teamStrengths(save, s)].map(([id, t]) => [id, {
      expectedWinPct: Math.round((COACH_XP.expectedBase + COACH_XP.expectedSpan * t.strength) * 1000) / 1000,
      games: records.get(id)?.games ?? 0, wins: records.get(id)?.wins ?? 0, ...(heads.has(id) ? { staffId: heads.get(id)! } : {}) }]));
    changed = true;
  }
  const baseline = state.baselines[key]!;
  const rsPending = Object.keys(baseline).some(id => !state.receipts[`rs:${s}:${id}`]);
  if ((rsPending || !state.awardVotes?.[key]) && !save.db.select({ id: game.id }).from(game).where(and(eq(game.season, s), eq(game.seasonType, 'REGULAR_SEASON'), eq(game.status, 'SCHEDULED'))).get()) {
    const records = regularSeasonRecords(save, s);
    if (records.size) {
      for (const [teamId, b] of Object.entries(baseline).sort(([a], [c]) => a.localeCompare(c))) {
        const head = heads.get(teamId);
        if (!head) continue;
        const r = records.get(teamId) ?? { games: 0, wins: 0 };
        const games = r.games - b.games, over = (r.wins - b.wins) - b.expectedWinPct * games;
        changed = grant(state, `rs:${s}:${teamId}`, head, Math.min(COACH_XP.overperformanceCap, Math.max(0, Math.round(over * COACH_XP.overperformancePerWin))),
          'REGULAR_SEASON_OVERPERFORMANCE', s) || changed;
      }
      changed = settleCoachAward(save, state, s, records, heads) || changed;
    }
  }
  const won = save.db.select({ id: playoffSeries.id, round: playoffSeries.round, winner: playoffSeries.winnerTeamId }).from(playoffSeries)
    .where(and(eq(playoffSeries.season, s), inArray(playoffSeries.round, Object.keys(COACH_XP.series)))).all();
  for (const row of won.sort((a, b) => a.id.localeCompare(b.id))) {
    const head = row.winner ? heads.get(row.winner) : undefined;
    if (head) changed = grant(state, `series:${row.id}`, head, COACH_XP.series[row.round]!, 'PLAYOFF_SERIES_WIN', s) || changed;
  }
  if (autoAllocate(save, state)) changed = true;
  if (changed) persist(save, state);
}

/** GAME vote: recorded post-baseline wins above expectation *1000 + win% *10000.
 * Require an unchanged baseline coach and at least half the largest observed sample; legacy unknown coach
 * baselines and mid-window replacements are unavailable. Seeded SHA-256 breaks exact ties, then staff id.
 * The full candidate evidence is saved once; no historical baseline or missing games are invented. */
function settleCoachAward(save: SaveHandle, state: CoachProgressionState, s: number, records: ReturnType<typeof regularSeasonRecords>, heads: Map<string, string>): boolean {
  if (state.awardVotes?.[s] || save.db.select({ id: award.id }).from(award).where(and(eq(award.season, s), eq(award.type, 'COY'))).get()) return false;
  const meta = save.db.select().from(saveMeta).get()!;
  const observed = Object.entries(state.baselines[String(s)]!).flatMap(([teamId, b]) => {
    const r = records.get(teamId), staffId = heads.get(teamId), games = (r?.games ?? 0) - b.games, wins = (r?.wins ?? 0) - b.wins;
    if (!staffId || b.staffId !== staffId || games <= 0) return [];
    return [{ teamId, staffId, games, wins, expectedWinPct: b.expectedWinPct,
      score: Math.round((wins - b.expectedWinPct * games) * 1000 + wins / games * 10000),
      tieKey: createHash('sha256').update(`${meta.saveSeed}:coach-of-year:${s}:${staffId}`).digest('hex') }];
  });
  const minGames = Math.max(1, Math.ceil(Math.max(0, ...observed.map(c => c.games)) / 2));
  const candidates = observed.filter(c => c.games >= minGames).sort((a,b) => b.score - a.score || a.tieKey.localeCompare(b.tieKey) || a.staffId.localeCompare(b.staffId));
  const winner = candidates[0];
  if (!winner) return false;
  const personId = save.db.select({ id: staff.personId }).from(staff).where(eq(staff.id, winner.staffId)).get()!.id;
  const awardId = `coach-award:v1:${s}:COY`;
  save.db.insert(award).values({ id: awardId, season: s, type: 'COY', personId, teamId: winner.teamId, rank: 1 }).run();
  (state.awardVotes ??= {})[s] = { model: 'GAME_COACH_OF_YEAR_V1', date: meta.currentDate, awardId, personId, winner, candidates };
  grant(state, `coy:${s}`, winner.staffId, COACH_XP.coachOfYear, 'COACH_OF_THE_YEAR', s);
  // GAME convention: Executive of the Year goes to the general manager of the best-scoring team above expectation
  // (same ranked evidence as Coach of the Year) that has a GM on staff. No GM, no award: nothing is invented.
  if (!save.db.select({ id: award.id }).from(award).where(and(eq(award.season, s), eq(award.type, 'EOY'))).get()) {
    for (const c of candidates) {
      const gm = save.db.select({ personId: staff.personId }).from(staff).where(and(eq(staff.teamId, c.teamId), eq(staff.role, 'GM'))).get();
      if (!gm) continue;
      save.db.insert(award).values({ id: `exec-award:v1:${s}:EOY`, season: s, type: 'EOY', personId: gm.personId, teamId: c.teamId, rank: 1 }).run();
      break;
    }
  }
  return true;
}

/** P10-9 badge-goal milestone receipt (one per player, goal and season; capped per coach per season). */
export function recordDevelopmentMilestone(save: SaveHandle, teamId: string, playerId: string, goal: string, s: number): void {
  const state = progressionState(save);
  const head = state ? headCoaches(save).get(teamId) : undefined;
  if (!state || !head) return;
  const earned = Object.values(state.receipts).filter(r => r.staffId === head && r.season === s && r.source === 'DEVELOPMENT_MILESTONE').reduce((t, r) => t + r.xp, 0);
  const xp = Math.min(COACH_XP.devMilestone, COACH_XP.devMilestoneSeasonCap - earned);
  if (xp <= 0 || !grant(state, `dev:${s}:${playerId}:${goal}`, head, xp, 'DEVELOPMENT_MILESTONE', s)) return;
  autoAllocate(save, state);
  persist(save, state);
}

const BRANCH_ORDER: readonly CoachPerkBranch[] = ['OFFENSIVE_ARCHITECT', 'DEFENSIVE_COORDINATOR', 'SIDELINE_TACTICIAN', 'PLAYER_WHISPERER'];
function buy(entry: CoachProgressionEntry, id: CoachPerkId): boolean {
  const next = (entry.tiers[id] ?? 0) + 1;
  if (next > 3 || !isSupportedPerk(id)) return false;
  const cost = COACH_XP.tierCost[next - 1]!;
  if (cost > availablePoints(entry)) return false;
  entry.tiers[id] = next as CoachPerkTier;
  entry.spent += cost;
  return true;
}
/**
 * Deterministic spend: branches by the coach's ratings (ties keep catalog order), Bronze breadth before Silver/Gold.
 * Coverage Chameleon only pays off for a coach who plans every game, so it is bought automatically only by adaptive
 * coaches while CPU game plans are on.
 */
function autoAllocate(save: SaveHandle, state: CoachProgressionState): boolean {
  const pending = Object.entries(state.coaches).filter(([, e]) => !e.manual && availablePoints(e) > 0);
  if (!pending.length) return false;
  const ids = pending.map(([id]) => id);
  const ratings = new Map(save.db.select().from(coach).where(inArray(coach.staffId, ids)).all().map(c => [c.staffId, c]));
  const adapt = new Map(save.db.select({ id: coachProfile.staffId, a: coachProfile.adaptivity }).from(coachProfile).where(inArray(coachProfile.staffId, ids)).all().map(p => [p.id, p.a]));
  let changed = false;
  for (const [id, entry] of pending) {
    const c = ratings.get(id);
    const score: Record<CoachPerkBranch, number> = { OFFENSIVE_ARCHITECT: c?.tacticalOffense ?? 50, DEFENSIVE_COORDINATOR: c?.tacticalDefense ?? 50,
      SIDELINE_TACTICIAN: Math.round((adapt.get(id) ?? 0.5) * 100), PLAYER_WHISPERER: c?.playerDevelopment ?? 50 };
    const order = [...BRANCH_ORDER].sort((a, b) => score[b] - score[a] || BRANCH_ORDER.indexOf(a) - BRANCH_ORDER.indexOf(b));
    for (let tier = 1; tier <= 3; tier++) for (const branch of order) for (const perk of COACH_PERK_IDS) {
      if (COACH_PERK_BRANCH[perk] === branch && (entry.tiers[perk] ?? 0) === tier - 1 && (perk !== 'COVERAGE_CHAMELEON' || (CPU_GAME_PLANS.enabled && (adapt.get(id) ?? 0.5) >= CPU_GAME_PLANS.minAdaptivity)) && buy(entry, perk)) changed = true;
    }
  }
  return changed;
}

/** Per-team perk tiers of the current head coaches, for a game's `env.coachPerks`. One state read per call. */
export function teamPerkTiers(save: SaveHandle): Map<string, CoachPerkTiers> {
  const state = progressionState(save), out = new Map<string, CoachPerkTiers>();
  if (!state) return out;
  for (const [teamId, staffId] of headCoaches(save)) {
    const t = state.coaches[staffId]?.tiers;
    if (t && Object.keys(t).length) out.set(teamId, t);
  }
  return out;
}

/** Perks the engine reads in a game; development/culture perks act outside games and are never stored in inputs. */
const ENGINE_PERKS: readonly CoachPerkId[] = ['PACE_AND_SPACE', 'PNR_SURGEON', 'MISMATCH_HUNTER', 'HALF_COURT_EXECUTIONER', 'PAINT_FORTRESS',
  'PASSING_LANE_HAWKS', 'CLOSEOUT_DISCIPLINE', 'ATO_SAVANT', 'IRON_LUNGS', 'LATE_GAME_POISE'];
/** Series Chessmaster acts from Game 3 of a playoff series (the tactical edge needs two games of series memory). */
export const SERIES_CHESS_FROM_GAME = 3;
function enginePerks(t: CoachPerkTiers | undefined, playoffGame: number | null): CoachPerkTiers | undefined {
  if (!t) return undefined;
  const out: CoachPerkTiers = {};
  for (const id of ENGINE_PERKS) if (t[id]) out[id] = t[id];
  if (t.SERIES_CHESSMASTER && playoffGame !== null && playoffGame >= SERIES_CHESS_FROM_GAME) out.SERIES_CHESSMASTER = t.SERIES_CHESSMASTER;
  return Object.keys(out).length ? out : undefined;
}
/** A game's env.coachPerks from the day's precomputed tiers; empty object (byte-identical input) when neither bench has one. */
export function coachPerkEnv(tiers: Map<string, CoachPerkTiers>, homeTeamId: string, awayTeamId: string, playoffGame: number | null = null): Pick<GameSimInput['env'], 'coachPerks'> {
  const home = enginePerks(tiers.get(homeTeamId), playoffGame), away = enginePerks(tiers.get(awayTeamId), playoffGame);
  return home || away ? { coachPerks: { ...(home ? { home } : {}), ...(away ? { away } : {}) } } : {};
}

/**
 * P10-9 training speed from the team's head coach: Rookie Accelerator (+15/25/35%, age <= 23) and Shot Doctor
 * (CATCH_SHOOT_3, including its freeThrow component). weeklyTrainingGrowth separately models the bounded
 * +1/2/3 catchShoot3/freeThrow ceiling; saved potentials and weekly max-gain caps stay unchanged.
 */
export function trainingPerkSpeed(t: CoachPerkTiers | undefined, age: number, program: string): number {
  if (!t) return 1;
  let f = 1;
  if (age <= COACH_PERK_EFFECTS.rookieAcceleratorMaxAge) f *= perkValue(t, 'ROOKIE_ACCELERATOR', COACH_PERK_EFFECTS.rookieAcceleratorSpeed, 1);
  if (program === 'CATCH_SHOOT_3') f *= perkValue(t, 'SHOT_DOCTOR', COACH_PERK_EFFECTS.shotDoctorSpeed, 1);
  return f;
}

export interface CoachPerkView {
  staffId: string; xp: number; points: number; manual: boolean; nextPointAt: number;
  perks: { id: CoachPerkId; branch: CoachPerkBranch; tier: number; nextCost: number | null; unsupported: string | null }[];
  receipts: { key: string; xp: number; source: XpSource; season: number }[];
  modelNote: string;
}
export function coachPerkView(save: SaveHandle): CoachPerkView {
  const meta = save.db.select({ userTeamId: saveMeta.userTeamId }).from(saveMeta).get();
  if (!meta?.userTeamId) throw new CoachPerkError(403, 'Choose a managed franchise to manage coach perks.');
  const state = progressionState(save);
  if (!state) throw new CoachPerkError(409, 'Coach progression is not initialized. Reopen the franchise.');
  const staffId = headCoaches(save).get(meta.userTeamId);
  if (!staffId) throw new CoachPerkError(409, 'Your franchise has no head coach.');
  const e = state.coaches[staffId] ?? blank();
  return { staffId, xp: e.xp, points: availablePoints(e), manual: e.manual, nextPointAt: (Math.floor(e.xp / COACH_XP.perPoint) + 1) * COACH_XP.perPoint,
    perks: COACH_PERK_IDS.map(id => {
      const tier = e.tiers[id] ?? 0;
      return { id, branch: COACH_PERK_BRANCH[id], tier, nextCost: tier < 3 && isSupportedPerk(id) ? (COACH_XP.tierCost as readonly number[])[tier]! : null, unsupported: UNSUPPORTED_COACH_PERKS[id] ?? null };
    }),
    receipts: Object.entries(state.receipts).filter(([, r]) => r.staffId === staffId).map(([key, r]) => ({ key, ...r })).sort((a, b) => a.key.localeCompare(b.key)),
    modelNote: 'GAME model: XP from regular-season wins above a saved preseason/acceptance-strength baseline, playoff series wins, Coach of the Year and P10-9 badge milestones. Coach of the Year uses recorded wins above expectation plus win percentage, with seeded ties; unknown baselines and replaced coaches are excluded. One saved vote grants 100 XP. Every 100 XP is a skill point; Bronze/Silver/Gold cost 1/2/3. Spending a point yourself switches this coach to manual allocation.' };
}

/** POST { perkId, staffId?, expectedTier? }: upgrade one tier. Browser commands guard both coach and tier. */
export function unlockCoachPerk(save: SaveHandle, body: unknown): CoachPerkView {
  const request = body as { perkId?: unknown; staffId?: unknown; expectedTier?: unknown } | null;
  const id = request?.perkId;
  if (typeof id !== 'string' || !(COACH_PERK_IDS as readonly string[]).includes(id)) throw new CoachPerkError(400, 'Unknown coach perk.');
  if (!isSupportedPerk(id as CoachPerkId)) throw new CoachPerkError(400, UNSUPPORTED_COACH_PERKS[id as CoachPerkId]!);
  save.sqlite.transaction(() => {
    const view = coachPerkView(save), state = progressionState(save)!;
    const entry = (state.coaches[view.staffId] ??= blank());
    if (request?.staffId !== undefined || request?.expectedTier !== undefined) {
      if (request.staffId !== view.staffId || request.expectedTier !== (entry.tiers[id as CoachPerkId] ?? 0))
        throw new CoachPerkError(409, 'The coach or perk tier changed. Refresh the skill tree before upgrading.');
    }
    if ((entry.tiers[id as CoachPerkId] ?? 0) >= 3) throw new CoachPerkError(409, 'This perk is already Gold.');
    entry.manual = true;
    if (!buy(entry, id as CoachPerkId)) throw new CoachPerkError(409, 'Not enough skill points for this tier.');
    persist(save, state);
  })();
  return coachPerkView(save);
}
