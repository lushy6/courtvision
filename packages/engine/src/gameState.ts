import { clamp, detExp, type Rng } from '@nba/core';
import { grudgeDrainFactor } from './atmosphereEffects.js';
import { perkDrainFactor } from './coachPerks.js';
import { ATTRIBUTE_KEYS, POSITIONS, type AttributeKey, type Position } from '@nba/schema/enums';
import type { BoxStats, GameProfile, GameResult, GameSimInput, LineupStint, PlayEvent, PlayerGameLog, PlayerSimView, SimulateGameOptions, TeamGameLog, TeamSnapshot } from './gameTypes.js';
import { resolveGameProfile } from './gameProfile.js';
import { isDeadBall } from './gameCommands.js';
import { computePlayerBadgeBitmask, PLAYER_BADGE_MASK } from './playerBadges.js';
import { resolveClutchGamePlan, type ResolvedClutchGamePlan } from './clutchPolicies.js';
import { DEFENSE_SCHEMES, FOUL_TROUBLE_TACTICS, HELP_POLICIES, PLAYBOOKS, REBOUND_POLICIES, resolveSchemeMods, TRANSITION_POLICIES, type SchemeMods } from './schemeTactics.js';

export const GAME_ENGINE_VERSION = '0.3.0';
const attributeIndex = new Map(ATTRIBUTE_KEYS.map((key, i) => [key, i]));
export const attr = (p: PlayerState, key: AttributeKey): number => p.view.attrs[attributeIndex.get(key)!]!;
export const effective = (p: PlayerState, key: AttributeKey): number => attr(p, key) - Math.max(0, 88 - p.energy) * 0.22;
export const z = (rating: number): number => (rating - 50) / 15;
export const blankStats = (): BoxStats => ({ pts: 0, fgm: 0, fga: 0, fg3m: 0, fg3a: 0, ftm: 0, fta: 0, orb: 0, drb: 0, ast: 0, stl: 0, blk: 0, tov: 0, pf: 0 });

export interface PlayerState { view: PlayerSimView; badgeMask: number; log: PlayerGameLog; energy: number; target: number; starter: boolean; enteredAtDs: number; consecutiveMakes: number;
  /** Scratch value for the current rotation decision. */
  rank: number }
export interface TeamState {
  view: TeamSnapshot; players: PlayerState[]; court: PlayerState[]; log: TeamGameLog;
  periodFouls: number; lastTwoFouls: number; stint: LineupStint | undefined;
  coverageStaminaMultiplier: number; clutch: ResolvedClutchGamePlan;
  timeoutsRemaining: number; timeoutsUsed: number; lateTimeoutCapApplied: boolean;
  /** Wave-1 modifiers resolved from `view.tactics`, and this team's defensive exposure meter (0-40). */
  scheme: SchemeMods; exposure: number;
}
export interface GameState {
  input: GameSimInput; result: GameResult; teams: [TeamState, TeamState]; profile: GameProfile;
  period: number; clock: number; shotClock: number; elapsed: number; eventIndex: number; rng: Rng;
  source: 'INBOUND' | 'STEAL' | 'DREB' | 'OREB';
  lastEvent?: { type: PlayEvent['type']; isDeadBall: boolean; index: number };
  commandReplayIndex?: number;
  /** Set by the active possession, so defensive scheme fatigue excludes offense. */
  activeOffense?: TeamState | undefined;
  /** Explicit pending throw-in and completed inbounds touch; source alone is insufficient. */
  inboundTeam?: TeamState | undefined;
  inboundTouched?: boolean;
}

function assert(ok: unknown, field: string): asserts ok { if (!ok) throw new Error(`Invalid game input: ${field}`); }
const finite = (n: number, lo: number, hi: number) => Number.isFinite(n) && n >= lo && n <= hi;
function validateBadgeMask(mask: number | undefined): void {
  assert(mask === undefined || Number.isInteger(mask) && finite(mask, 0, PLAYER_BADGE_MASK), 'badgeMask must contain only known PlayerBadgeBit flags');
}
function validateTactics(team: TeamSnapshot): void {
  const t = team.tactics;
  const hunt = ['NONE', 'WEAKEST_PERIMETER_DEFENDER', 'SLOW_FOOTED_BIG', 'PLAYER_IN_FOUL_TROUBLE'];
  const coverage = ['DROP', 'SWITCH_ALL', 'BLITZ_AND_RECOVER', 'ICE_SIDE_PNR', 'HIGH_HEDGE'];
  const fouls = ['ALWAYS', 'NEVER', 'UNDER_7_SEC_NO_TIMEOUTS'];
  const validTarget = (value: unknown) => typeof value === 'string' && value.trim().length > 0
    && (value === 'BEST_CLUTCH_SCORER' || team.players.some(p => p.playerId === value));
  assert(t.pnrHuntPolicy === undefined || hunt.includes(t.pnrHuntPolicy), 'pnrHuntPolicy');
  assert(t.pnrCoverageScheme === undefined || coverage.includes(t.pnrCoverageScheme), 'pnrCoverageScheme');
  assert(t.defenseScheme === undefined || DEFENSE_SCHEMES.includes(t.defenseScheme), 'defenseScheme');
  assert(t.helpPolicy === undefined || HELP_POLICIES.includes(t.helpPolicy), 'helpPolicy');
  assert(t.playbook === undefined || PLAYBOOKS.includes(t.playbook), 'playbook');
  assert(t.isoHunt === undefined || typeof t.isoHunt === 'boolean', 'isoHunt');
  assert(t.transitionPolicy === undefined || TRANSITION_POLICIES.includes(t.transitionPolicy), 'transitionPolicy');
  assert(t.reboundPolicy === undefined || REBOUND_POLICIES.includes(t.reboundPolicy), 'reboundPolicy');
  assert(t.foulTroublePolicy === undefined || FOUL_TROUBLE_TACTICS.includes(t.foulTroublePolicy), 'foulTroublePolicy');
  assert(t.clutch === undefined || t.clutch !== null && typeof t.clutch === 'object' && !Array.isArray(t.clutch), 'clutch');
  assert(t.coachClutch === undefined || t.coachClutch !== null && typeof t.coachClutch === 'object' && !Array.isArray(t.coachClutch), 'coachClutch');
  if (t.clutch) {
    for (const [policy, valid, name] of [
      [t.clutch.twoForOnePolicy, (v: unknown) => typeof v === 'boolean', 'twoForOnePolicy'],
      [t.clutch.foulUpThreePolicy, (v: unknown) => typeof v === 'string' && fouls.includes(v), 'foulUpThreePolicy'],
      [t.clutch.atoPrimaryTargetPlayerId, validTarget, 'atoPrimaryTargetPlayerId'],
    ] as const) {
      assert(policy === undefined || policy !== null && typeof policy === 'object'
        && (policy.mode === 'AUTO_COACH' || policy.mode === 'USER_LOCKED' && valid(policy.value)), name);
    }
  }
  if (t.coachClutch) {
    assert(t.coachClutch.twoForOne === undefined || typeof t.coachClutch.twoForOne === 'boolean', 'coach twoForOne');
    assert(t.coachClutch.foulUpThree === undefined || fouls.includes(t.coachClutch.foulUpThree), 'coach foulUpThree');
    assert(t.coachClutch.atoPrimaryTargetPlayerId === undefined || validTarget(t.coachClutch.atoPrimaryTargetPlayerId), 'coach atoPrimaryTargetPlayerId');
  }
}
export function validateGame(input: GameSimInput, opts: SimulateGameOptions): void {
  assert(input && opts, 'input and options required');
  assert(input.engineVersion === GAME_ENGINE_VERSION, 'unsupported engineVersion');
  for (const seed of [input.gameSeed, opts.seed]) assert(Number.isInteger(seed) && finite(seed, 0, 0xffffffff), 'seed must be uint32');
  assert(input.gameSeed === opts.seed, 'seed mismatch');
  assert(opts.sink === 'stats' || opts.sink === 'full', 'sink');
  assert(typeof input.gameId === 'string' && input.gameId.trim(), 'gameId');
  assert(input.env && finite(input.env.homeCourtAdvantage, -1, 1), 'homeCourtAdvantage');
  assert(input.env.fatigueRate === undefined || finite(input.env.fatigueRate, 0, 2), 'fatigueRate');
  for (const side of ['home', 'away'] as const) assert(input.env.familiarity?.[side] === undefined || finite(input.env.familiarity[side], 0, 1), 'familiarity');
  const ids = new Set<string>();
  assert(input.home && input.away && input.home.id !== input.away.id, 'distinct teams');
  assert((input.home.gameProfileId ?? 'initial-imported-2026-27-fit-1') === (input.away.gameProfileId ?? 'initial-imported-2026-27-fit-1'), 'matching game profiles');
  resolveGameProfile(input.home.gameProfileId);
  for (const team of [input.home, input.away]) {
    assert(typeof team.id === 'string' && team.id.trim() && typeof team.name === 'string', 'team identity');
    assert(team.tactics && finite(team.tactics.tempo, 0.85, 1.15) && finite(team.tactics.threePointBias, -0.2, 0.2), 'tactics');
    assert(Array.isArray(team.players) && team.players.filter(p => p.available).length >= 5, 'five available players required');
    validateTactics(team);
    for (const p of team.players) {
      assert(typeof p.playerId === 'string' && p.playerId.trim() && !ids.has(p.playerId), 'unique playerId'); ids.add(p.playerId);
      assert(typeof p.name === 'string' && typeof p.available === 'boolean', 'player identity/availability');
      assert(p.attrs instanceof Int16Array && p.attrs.length === ATTRIBUTE_KEYS.length && p.attrs.every((a: number) => a >= 0 && a <= 100), 'ordered attributes');
      validateBadgeMask(p.badgeMask);
      assert(finite(p.freshness, 0, 100) && finite(p.heightIn, 48, 100), 'freshness/height');
      assert(Number.isFinite(p.usage) && p.usage > 0 && finite(p.threePointTendency, 0, 1), 'tendencies');
      assert(Array.isArray(p.positions) && p.positions.length > 0 && p.positions.every((pos: Position) => POSITIONS.includes(pos)), 'positions');
    }
    assert(team.rotation && Array.isArray(team.rotation.players), 'rotation');
    const entries = new Set<string>();
    for (const entry of team.rotation.players) {
      assert(!entries.has(entry.playerId) && team.players.some(p => p.playerId === entry.playerId), 'rotation player'); entries.add(entry.playerId);
      assert(finite(entry.targetMinutes, 0, 48) && typeof entry.starter === 'boolean', 'rotation minutes/starter');
    }
    assert(team.players.filter(p => p.available && team.rotation.players.some(e => e.playerId === p.playerId && e.targetMinutes > 0)).length >= 5, 'five available positive-target rotation players');
    assert(team.rotation.players.filter(e => e.starter).length === 5, 'five designated starters');
  }
}

export function createTeam(originalView: TeamSnapshot): TeamState {
  const view: TeamSnapshot = {
    ...originalView,
    tactics: { ...originalView.tactics },
    rotation: {
      ...originalView.rotation,
      players: originalView.rotation.players.map(p => ({ ...p })),
    },
  };
  const players = [...view.players].sort((a, b) => a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0).map(p => {
    validateBadgeMask(p.badgeMask);
    const plan = view.rotation.players.find(e => e.playerId === p.playerId);
    return { view: p, badgeMask: p.badgeMask ?? computePlayerBadgeBitmask(p), energy: p.freshness, target: plan?.targetMinutes ?? 0, starter: plan?.starter ?? false, enteredAtDs: 0, consecutiveMakes: 0, rank: 0,
      log: { ...blankStats(), playerId: p.playerId, teamId: view.id, name: p.name, started: false, courtTimeDs: 0, plusMinus: 0, fouledOut: false } };
  });
  const court = players.filter(p => p.view.available && p.target > 0).sort((a, b) => Number(b.starter) - Number(a.starter) || b.target - a.target).slice(0, 5);
  for (const p of court) p.log.started = true;
  const scheme = view.tactics.pnrCoverageScheme;
  const coverageStaminaMultiplier = scheme === 'SWITCH_ALL' ? 1.12 : scheme === 'BLITZ_AND_RECOVER' ? 1.25 : scheme === 'HIGH_HEDGE' ? 1.16 : scheme === 'ICE_SIDE_PNR' ? 1.08 : 1;
  return {
    view,
    players,
    court,
    log: { ...blankStats(), teamId: view.id, possessions: 0, teamRebounds: 0, foulLimitExceptions: 0 },
    periodFouls: 0,
    lastTwoFouls: 0,
    stint: undefined,
    coverageStaminaMultiplier,
    clutch: resolveClutchGamePlan(view.tactics.clutch, view.tactics.coachClutch),
    timeoutsRemaining: 7,
    timeoutsUsed: 0,
    lateTimeoutCapApplied: false,
    scheme: resolveSchemeMods(view.tactics),
    exposure: 0,
  };
}

export function stat(team: TeamState, player: PlayerState, key: keyof BoxStats, amount = 1): void {
  team.log[key] += amount; player.log[key] += amount;
}
export function emit(
  s: GameState,
  type: PlayEvent['type'],
  team: TeamState,
  description: string,
  player?: PlayerState,
  points = 0,
  secondary?: PlayerState,
  details?: Partial<PlayEvent>,
): void {
  const index = s.eventIndex++;
  const deadBall = isDeadBall(type, details);
  s.lastEvent = { type, isDeadBall: deadBall, index };
  if (s.result.events) {
    s.result.events.push({
      index,
      period: s.period,
      clockDs: s.clock,
      shotClockDs: s.shotClock,
      type,
      teamId: team.view.id,
      ...(player ? { playerId: player.view.playerId } : {}),
      ...(secondary ? { secondaryPlayerId: secondary.view.playerId } : {}),
      points,
      homeScore: s.teams[0].log.pts,
      awayScore: s.teams[1].log.pts,
      description,
      ...details,
    });
  }
}
export function score(s: GameState, offense: TeamState, player: PlayerState, points: number): void {
  stat(offense, player, 'pts', points);
  for (const t of s.teams) {
    for (const p of t.court) p.log.plusMinus += t === offense ? points : -points;
    if (t.stint) { if (t === offense) t.stint.pointsFor += points; else t.stint.pointsAgainst += points; }
  }
}
export function advance(s: GameState, ds: number): void {
  s.clock -= ds; s.shotClock = Math.max(0, s.shotClock - ds); s.elapsed += ds;
  const restMultiplier = detExp(-ds / 2000);
  for (const team of s.teams) for (const p of team.players) {
    const ceiling = energyCeiling(p, s.input.env.fatigueRate ?? 1);
    if (team.court.includes(p)) {
      p.log.courtTimeDs += ds;
      const coverageCost = s.activeOffense && team !== s.activeOffense ? team.coverageStaminaMultiplier : 1;
      const intensity = (1 + 1.5 * (team.view.tactics.tempo - 1)) * coverageCost * team.scheme.stamina;
      const fatigue = s.input.env.fatigueRate ?? 1;
      p.energy = clamp(p.energy - ds * 0.0045 * (1.45 - attr(p, 'stamina') / 100) * intensity * grudgeDrainFactor(s, team, p) * perkDrainFactor(s, team, p) * fatigue, 0, ceiling);
    } else p.energy = clamp(ceiling - (ceiling - p.energy) * restMultiplier, 0, ceiling);
  }
}

function energyCeiling(p: PlayerState, rate: number): number {
  return Math.max(0, p.view.freshness - rate * 0.12 * Math.max(0, p.log.courtTimeDs / 600 - 28));
}

/** Break energy bonuses are provisional physiology constants, with no game-clock time. */
export function recoverBetweenPeriods(s: GameState): void {
  for (const t of s.teams) for (const p of t.players) {
    const ceiling = energyCeiling(p, s.input.env.fatigueRate ?? 1);
    const recovery = s.period === 3 ? 0.7 * (ceiling - p.energy) : s.period > 4 ? 5 : 8;
    p.energy = clamp(p.energy + recovery, 0, ceiling);
  }
}
