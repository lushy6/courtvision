import { addDays, type IsoDate } from '@nba/core';
import { COACH_PERK_EFFECTS, nonNeutralSchemeTactics, perkValue, type GameSimInput, type TeamSnapshot } from '@nba/engine';
import { game, gameSimInput, playerSeasonStats, saveMeta, teamGameLog, type SaveHandle } from '@nba/schema';
import { and, asc, eq, gte, inArray, or } from 'drizzle-orm';
import { buildTeamSnapshot } from '../save/exhibition.js';
import { loadTactics, type GamePlanTactics } from '../save/gamePlan.js';
import { savedSettingsIfAny } from '../save/settingsMemo.js';
import { applyPlayoffDynamics, playoffContext, playoffLiability } from '../season/playoffDynamics.js';
import { adjustmentLayer, applyTacticalLayer } from './adjustments/layer.js';
import { teamSnapshots } from './adjustments/week.js';
import { CPU_GAME_PLANS } from './cpuGamePlans.js';
import { getCoachProfile } from './coachService.js';
import { coachBoard, effectiveCadence, loadDelegation, type DelegationConfig, type NextGamePlanView } from './delegation.js';
import { teamPerkTiers } from './progression.js';

/**
 * Wave 2: the one-game opponent plan and the cost of changing it. Both act only when the user's effective cadence
 * is EVERY_GAME, so an absent or WEEKLY cadence leaves game inputs exactly as before. The plan is rebuilt from the
 * save for each game and never written into the GM's or the coach's base plan. Adaptive CPU coaches do the same
 * behind CPU_GAME_PLANS.
 */
export const MATCHUP_RULES = { minGames: 5, recentGames: 5, starPpg: 28, threeRate: 0.42, lostBy: 10, porousDrtg: 120, tovRate: 0.16,
  coldThreePct: 0.32, coldThreeRate: 0.38, busyGames: 4, busyDays: 6, strongWinPct: 0.6, strongAhead: 2 } as const;

const TEMPO_ORDER = ['VERY_SLOW', 'SLOW', 'NORMAL', 'FAST', 'VERY_FAST'] as const;
type GameRow = typeof game.$inferSelect;

/**
 * League-wide reads shared by every planning team on one day, loaded on first use. Everything taken from it is dated
 * before the game or belongs to a team that has not played yet today, so a live session (built before the day's games)
 * and the season loop (built between them) see the same values.
 */
export function planningCache(save: SaveHandle, season: number) {
  const once = <T>(load: () => T) => { let value: T | undefined; return () => (value ??= load()); };
  const memo = <T>(load: (id: string) => T) => { const values = new Map<string, T>(); return (id: string) => { if (!values.has(id)) values.set(id, load(id)); return values.get(id)!; }; };
  const games = once(() => {
    const byTeam = new Map<string, GameRow[]>();
    for (const r of save.db.select().from(game).where(eq(game.season, season)).orderBy(asc(game.date), asc(game.id)).all())
      for (const id of [r.homeTeamId, r.awayTeamId]) { const list = byTeam.get(id); if (list) list.push(r); else byTeam.set(id, [r]); }
    return byTeam;
  });
  const scorers = once(() => save.db.select({ id: playerSeasonStats.playerId, teamId: playerSeasonStats.teamId, gp: playerSeasonStats.gp, pts: playerSeasonStats.pts }).from(playerSeasonStats)
    .where(and(eq(playerSeasonStats.season, season), eq(playerSeasonStats.seasonType, 'REGULAR_SEASON'))).all());
  return {
    games: (teamId: string) => games().get(teamId) ?? [],
    scorers,
    stats: once(() => teamSnapshots(save, season)),
    adaptivity: memo(id => getCoachProfile(save, id).adaptivity),
    perks: once(() => teamPerkTiers(save)),
    userTeamId: once(() => save.db.select({ u: saveMeta.userTeamId }).from(saveMeta).get()?.u ?? ''),
  };
}
export type PlanningCache = ReturnType<typeof planningCache>;
/** The team's finished games before this one, latest first. */
const playedBefore = (cache: PlanningCache, teamId: string, g: GameRow) => cache.games(teamId).filter(r => r.status === 'FINAL' && r.date < g.date).reverse();

export interface MatchupEvidence {
  recent: { drtg: number; tovRate: number; threeRate: number; threePct: number } | null;
  /** Latest earlier meeting this season, from our side. */
  lastMeetingMargin: number | null;
  opponent: { star: { name: string; ppg: number } | null; threeRate: number | null; weakDefender: string | null };
  backToBack: boolean;
  /** Games within the next few days, tonight included. */
  gamesSoon: number;
  strongAhead: number;
}
export interface MatchupChange { setting: keyof GamePlanTactics; value: string | number; reason: string }

const pct = (v: number) => `${(v * 100).toFixed(0)}%`;

/** Pure rules: at most one change per setting, only where the plan does not already do it. */
export function matchupChanges(e: MatchupEvidence, plan: GamePlanTactics): MatchupChange[] {
  const R = MATCHUP_RULES, out: MatchupChange[] = [];
  const add = (setting: keyof GamePlanTactics, value: string | number, current: unknown, reason: string) => {
    if (value !== current && !out.some(c => c.setting === setting)) out.push({ setting, value, reason });
  };
  const coverage = plan.pnrCoverageScheme ?? 'DROP';
  const { star, threeRate, weakDefender } = e.opponent;
  const shooters = threeRate !== null && threeRate >= R.threeRate;
  if (star && star.ppg >= R.starPpg) add('pnrCoverageScheme', 'BLITZ_AND_RECOVER', coverage, `${star.name} averages ${star.ppg.toFixed(1)} points, so we send two and make someone else beat us.`);
  else if (shooters && coverage === 'DROP') add('pnrCoverageScheme', 'SWITCH_ALL', coverage, `They take ${pct(threeRate)} of their shots from three; dropping would hand them open ones.`);
  else if (coverage === 'DROP' && e.lastMeetingMargin !== null && e.lastMeetingMargin <= -R.lostBy) add('pnrCoverageScheme', 'HIGH_HEDGE', coverage, `We lost by ${-e.lastMeetingMargin} last time, so we show them a different pick-and-roll look.`);
  else if (coverage === 'DROP' && e.recent && e.recent.drtg >= R.porousDrtg) add('pnrCoverageScheme', 'HIGH_HEDGE', coverage, `We have given up ${e.recent.drtg.toFixed(1)} points per 100 lately; pressure the ball higher.`);
  if (shooters) add('helpPolicy', 'STAY_HOME', plan.helpPolicy ?? 'STANDARD', `Stay attached to shooters: ${pct(threeRate)} of their shots are threes.`);
  if (weakDefender) add('pnrHuntPolicy', 'WEAKEST_PERIMETER_DEFENDER', plan.pnrHuntPolicy ?? 'NONE', `${weakDefender} struggles to guard on the perimeter; drag that matchup into the pick-and-roll.`);
  const slower = TEMPO_ORDER[Math.max(0, TEMPO_ORDER.indexOf(plan.tempo as typeof TEMPO_ORDER[number]) - 1)]!;
  if (e.backToBack) add('tempo', slower, plan.tempo, 'Second night of a back-to-back: slow it down to save legs.');
  else if (e.gamesSoon >= R.busyGames) add('tempo', slower, plan.tempo, `${e.gamesSoon} games in ${R.busyDays} days: slow it down to save legs.`);
  else if (e.strongAhead >= R.strongAhead) add('tempo', slower, plan.tempo, `${e.strongAhead} strong opponents follow soon: manage minutes with a calmer pace.`);
  else if (e.recent && e.recent.tovRate >= R.tovRate) add('tempo', slower, plan.tempo, `Turnovers on ${pct(e.recent.tovRate)} of recent possessions: take more care with the ball.`);
  if (e.recent && e.recent.threePct < R.coldThreePct && e.recent.threeRate >= R.coldThreeRate && plan.shotProfile > -2)
    add('shotProfile', plan.shotProfile - 1, plan.shotProfile, `We are shooting ${pct(e.recent.threePct)} from three lately; look inside more.`);
  return out;
}

const involves = (teamId: string) => or(eq(game.homeTeamId, teamId), eq(game.awayTeamId, teamId));

export function matchupEvidence(save: SaveHandle, teamId: string, g: GameRow, opponent: TeamSnapshot, cache = planningCache(save, g.season)): MatchupEvidence {
  const R = MATCHUP_RULES;
  const played = playedBefore(cache, teamId, g);
  const last = played.slice(0, R.recentGames).map(r => r.id);
  let recent: MatchupEvidence['recent'] = null;
  if (last.length >= R.recentGames) {
    const rows = save.db.select().from(teamGameLog).where(inArray(teamGameLog.gameId, last)).all();
    const sum = (mine: boolean, f: (r: typeof rows[number]) => number) => rows.reduce((n, r) => n + ((r.teamId === teamId) === mine ? f(r) : 0), 0);
    const poss = sum(true, r => r.possessionsEstimate || r.possessionsExact), oppPoss = sum(false, r => r.possessionsEstimate || r.possessionsExact);
    const fga = sum(true, r => r.fga), fg3a = sum(true, r => r.fg3a);
    if (poss && oppPoss && fga && fg3a) recent = { drtg: sum(false, r => r.pts) / oppPoss * 100, tovRate: sum(true, r => r.tov) / poss, threeRate: fg3a / fga, threePct: sum(true, r => r.fg3m) / fg3a };
  }
  const opponentId = opponent.id;
  const meeting = played.find(r => r.homeTeamId === opponentId || r.awayTeamId === opponentId);
  const lastMeetingMargin = meeting && meeting.homeScore !== null && meeting.awayScore !== null
    ? (meeting.homeTeamId === teamId ? 1 : -1) * (meeting.homeScore - meeting.awayScore) : null;

  const rotation = opponent.rotation.players.filter(p => p.targetMinutes > 0);
  const ids = new Set(rotation.map(p => p.playerId));
  const names = new Map(opponent.players.map(p => [p.playerId, p.name]));
  const scorer = cache.scorers().filter(r => r.teamId === opponentId && r.gp >= R.minGames && ids.has(r.id)).sort((a, b) => b.pts / b.gp - a.pts / a.gp || a.id.localeCompare(b.id))[0];
  const weak = rotation.filter(p => p.targetMinutes >= 15).map(p => opponent.players.find(x => x.playerId === p.playerId))
    .find(p => p && playoffLiability(p) === 'DEFENSIVE_LIABILITY');
  const them = cache.stats().get(opponentId);

  const ahead = cache.games(teamId).filter(r => r.date > g.date).slice(0, 4);
  const horizon = addDays(g.date as IsoDate, R.busyDays - 1);
  const strong = ahead.filter(r => {
    const id = r.homeTeamId === teamId ? r.awayTeamId : r.homeTeamId;
    const done = playedBefore(cache, id, g).filter(x => x.seasonType === 'REGULAR_SEASON');
    return done.length >= R.minGames && done.filter(x => (x.homeScore! > x.awayScore!) === (x.homeTeamId === id)).length / done.length >= R.strongWinPct;
  }).length;

  return {
    recent, lastMeetingMargin,
    opponent: {
      star: scorer ? { name: names.get(scorer.id) ?? scorer.id, ppg: scorer.pts / scorer.gp } : null,
      threeRate: them && them.gp >= R.minGames && them.fga ? them.fg3a / them.fga : null,
      weakDefender: weak?.name ?? null,
    },
    backToBack: played[0]?.date === addDays(g.date as IsoDate, -1),
    gamesSoon: 1 + ahead.filter(r => r.date <= horizon).length,
    strongAhead: strong,
  };
}

/** Whether the user's team plans each game on its own. Cheap and false for any save without an explicit cadence. */
export function plansEveryGame(save: SaveHandle, teamId: string): boolean {
  const stored = (savedSettingsIfAny(save)?.coachingDelegation as Record<string, DelegationConfig> | undefined)?.[teamId];
  if (!stored?.cadence) return false;
  const config = loadDelegation(save, teamId);
  return !!config.cadence && effectiveCadence(config.cadence, getCoachProfile(save, teamId).adaptivity) === 'EVERY_GAME';
}

export interface MatchupPlan { mode: 'APPLY' | 'SUGGEST'; overlay: Partial<GamePlanTactics>; changes: MatchupChange[] }

/**
 * CPU plans leave pace and shot mix alone: those rules only ever push down (slow for rest or turnovers, inside when
 * cold) and would drag league pace and three-point volume with them.
 */
const CPU_SKIPPED = new Set<keyof GamePlanTactics>(['tempo', 'shotProfile']);

/** The plan for one game. GM locks win under shared control; full GM control only ever gets suggestions. */
export function matchupPlan(save: SaveHandle, teamId: string, g: GameRow, opponent: TeamSnapshot, cache = planningCache(save, g.season)): MatchupPlan {
  if (teamId !== cache.userTeamId()) {
    const standing = applyTacticalLayer(loadTactics(save, teamId), adjustmentLayer(save, teamId));
    const own = matchupChanges(matchupEvidence(save, teamId, g, opponent, cache), standing).filter(c => !CPU_SKIPPED.has(c.setting));
    return { mode: 'APPLY', changes: own, overlay: Object.fromEntries(own.map(c => [c.setting, c.value])) };
  }
  const config = loadDelegation(save, teamId);
  const suggest = config.mode === 'NO_COACH_CONTROL';
  const current = suggest ? loadTactics(save, teamId) : coachBoard(save, teamId).tactics;
  const locked = new Set<string>(config.mode === 'SEMI_COLLABORATIVE' ? config.tacticLocks : []);
  const changes = matchupChanges(matchupEvidence(save, teamId, g, opponent, cache), current).filter(c => !locked.has(c.setting));
  return { mode: suggest ? 'SUGGEST' : 'APPLY', changes, overlay: suggest ? {} : Object.fromEntries(changes.map(c => [c.setting, c.value])) };
}

/** Settings a team has to learn; sliders such as pace and shot mix cost nothing. */
function schemeValues(tactics: TeamSnapshot['tactics']): Record<string, string> {
  const chosen = nonNeutralSchemeTactics(tactics) as Record<string, unknown>;
  return {
    pnrCoverageScheme: tactics.pnrCoverageScheme ?? 'DROP', pnrHuntPolicy: tactics.pnrHuntPolicy ?? 'NONE',
    ...Object.fromEntries(['defenseScheme', 'helpPolicy', 'playbook', 'isoHunt', 'transitionPolicy', 'reboundPolicy'].map(k => [k, String(chosen[k] ?? '')])),
  };
}

/**
 * 0 (settled) to 1 (everything is new): each setting counts by how rarely it was used in the last few games, and two
 * brand-new settings are the maximum. Adaptive coaches need fewer games to settle; Coverage Chameleon cuts the cost.
 */
export function unfamiliarity(save: SaveHandle, teamId: string, g: GameRow, tactics: TeamSnapshot['tactics'], cache = planningCache(save, g.season)): number {
  const adaptivity = cache.adaptivity(teamId);
  const window = adaptivity >= 0.7 ? 2 : adaptivity >= 0.45 ? 3 : 4;
  const recent = playedBefore(cache, teamId, g).slice(0, window);
  if (!recent.length) return 0;
  const home = new Map(recent.map(r => [r.id, r.homeTeamId]));
  const past = save.db.select({ id: gameSimInput.gameId, snapshot: gameSimInput.snapshot }).from(gameSimInput).where(inArray(gameSimInput.gameId, [...home.keys()])).all().map(r => {
    const input = JSON.parse(Buffer.from(r.snapshot as Uint8Array).toString('utf-8')) as GameSimInput;
    return schemeValues((home.get(r.id) === teamId ? input.home : input.away).tactics);
  });
  if (!past.length) return 0;
  const novelty = Object.entries(schemeValues(tactics)).reduce((sum, [key, value]) => sum + 1 - past.filter(p => p[key] === value).length / past.length, 0);
  const chameleon = perkValue(cache.perks().get(teamId), 'COVERAGE_CHAMELEON', COACH_PERK_EFFECTS.chameleonFamiliarityFactor, 1);
  return Math.round(Math.min(1, novelty * 0.5) * chameleon * 1000) / 1000;
}

type Snap = (teamId: string, gameOverlay?: Partial<GamePlanTactics>) => TeamSnapshot;

/**
 * Both teams and the extra env for one game: the only way the season loop and the live session build them, so a
 * watched game and a simulated one get the same input. Each side plans against the other's unplanned snapshot.
 */
export function gameSides(save: SaveHandle, g: GameRow, userTeamId: string | null, snap: Snap, cache = planningCache(save, g.season)): { home: TeamSnapshot; away: TeamSnapshot; env: Pick<GameSimInput['env'], 'familiarity'> } {
  const plans = (id: string) => (id === userTeamId ? plansEveryGame(save, id) : CPU_GAME_PLANS.enabled && cache.adaptivity(id) >= CPU_GAME_PLANS.minAdaptivity);
  const homePlans = plans(g.homeTeamId), awayPlans = plans(g.awayTeamId);
  const home = snap(g.homeTeamId), away = snap(g.awayTeamId);
  if (!homePlans && !awayPlans) return { home, away, env: {} };
  const planned = (own: TeamSnapshot, opponent: TeamSnapshot) => {
    const { overlay } = matchupPlan(save, own.id, g, opponent, cache);
    const next = Object.keys(overlay).length ? snap(own.id, overlay) : own;
    return { next, cost: unfamiliarity(save, own.id, g, next.tactics, cache) };
  };
  const h = homePlans ? planned(home, away) : null, a = awayPlans ? planned(away, home) : null;
  const familiarity = { ...(h && h.cost > 0 ? { home: h.cost } : {}), ...(a && a.cost > 0 ? { away: a.cost } : {}) };
  return { home: h?.next ?? home, away: a?.next ?? away, env: Object.keys(familiarity).length ? { familiarity } : {} };
}

/** Coach's Board view of the next scheduled game; null unless the team plans every game. */
export function nextGamePlanView(save: SaveHandle, teamId: string): NextGamePlanView | null {
  const meta = save.db.select({ u: saveMeta.userTeamId, date: saveMeta.currentDate }).from(saveMeta).get();
  if (!meta || teamId !== meta.u || !plansEveryGame(save, teamId)) return null;
  const g = save.db.select().from(game).where(and(eq(game.status, 'SCHEDULED'), involves(teamId), gte(game.date, meta.date))).orderBy(asc(game.date), asc(game.id)).limit(1).get();
  if (!g) return null;
  const opponentTeamId = g.homeTeamId === teamId ? g.awayTeamId : g.homeTeamId;
  const po = playoffContext(save, g);
  const plan = matchupPlan(save, teamId, g, buildTeamSnapshot(save, opponentTeamId));
  const mine = applyPlayoffDynamics(save, buildTeamSnapshot(save, teamId, { gameOverlay: plan.overlay }), po);
  return {
    gameId: g.id, date: g.date, opponentTeamId, mode: plan.mode,
    changes: plan.changes.map(c => ({ setting: c.setting, to: String(c.value), reason: c.reason })),
    unfamiliarity: unfamiliarity(save, teamId, g, mine.tactics),
  };
}
