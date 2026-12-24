import { applyRotation, engineTactics, loadRotation, loadTactics, type GamePlanTactics } from './gamePlan.js';
import { adjustmentLayer, applyTacticalLayer } from '../coaching/adjustments/layer.js';
import { getEffectiveTactics } from '../coaching/coachService.js';
import { computePlayerBadgeBitmask, GAME_ENGINE_VERSION, simulateGame, type GameSimInput, type PlayerSimView, type TeamSnapshot, type TeamTactics } from '@nba/engine';
import { person, player, playerPhysical, playerTendencies, rosterSlot, team, type SaveHandle } from '@nba/schema';
import { ATTRIBUTE_KEYS, type Position } from '@nba/schema/enums';
import { asc, eq, inArray } from 'drizzle-orm';
import type { ExhibitionDto } from '../api/types.js';
import { ageOn, SaveReader } from './readModel.js';
import { gLeagueAssignments } from '../development/programs.js';
import { loadCoachClutch } from './coachClutch.js';
import { applyDelegation, coachRotationPreferences } from '../coaching/delegation.js';
import { savedMetaColumnsIfAny, savedSettingsIfAny } from './settingsMemo.js';
import type { Statement } from 'better-sqlite3';

const attributeReads = new WeakMap<SaveHandle['sqlite'], Statement>();

export class ExhibitionError extends Error {
  constructor(public readonly statusCode: 400 | 404 | 422, message: string) { super(message); }
}

/** No coercion of duplicate query values, blank seeds, or malformed team IDs. */
export function parseExhibitionQuery(query: Record<string, unknown>): { home: string; away: string; seed: number } {
  const { home, away, seed } = query;
  if (typeof home !== 'string' || typeof away !== 'string' || !/^[a-zA-Z]{3}$/.test(home) || !/^[a-zA-Z]{3}$/.test(away)) {
    throw new ExhibitionError(400, 'home and away must each be a single three-letter team ID');
  }
  if (typeof seed !== 'string' || !/^\d+$/.test(seed) || !Number.isSafeInteger(Number(seed)) || Number(seed) > 0xffff_ffff) {
    throw new ExhibitionError(400, 'seed is required and must be a single uint32 integer (0 through 4294967295)');
  }
  if (home.toUpperCase() === away.toUpperCase()) throw new ExhibitionError(400, 'home and away must be different teams');
  return { home: home.toUpperCase(), away: away.toUpperCase(), seed: Number(seed) };
}

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

/**
 * Target minutes by rotation rank: starters 35–30, bench 24 down to 6 (sums to 240). Mirrors a
 * typical League ten-man rotation; stars carry ~35 MPG, the 10th man garbage minutes.
 */
export const ROTATION_MINUTES = [35, 34, 33, 32, 30, 24, 20, 16, 10, 6] as const;

const GUARDS: readonly Position[] = ['PG', 'SG'];
const BIGS: readonly Position[] = ['PF', 'C'];

/**
 * Coach's default rotation: rank by impact OVR, keep two-way players behind standard contracts,
 * start the best five that include at least one guard and one big, then the next five off the bench.
 */
export function defaultRotation(players: readonly PlayerSimView[], ovr: ReadonlyMap<string, number>, twoWay: ReadonlySet<string> = new Set()): TeamSnapshot['rotation'] {
  const score = (p: PlayerSimView) => (ovr.get(p.playerId) ?? 50) - (twoWay.has(p.playerId) ? 100 : 0);
  const ranked = [...players].sort((a, b) => score(b) - score(a) || b.usage - a.usage || a.playerId.localeCompare(b.playerId));
  const top = ranked.slice(0, Math.min(10, ranked.length));
  const starters = top.slice(0, 5);
  const has = (group: readonly Position[]) => starters.some((p) => p.positions.some((pos) => group.includes(pos)));
  for (const group of [GUARDS, BIGS]) {
    if (has(group)) continue;
    const swapIn = ranked.slice(5).find((p) => p.positions.some((pos) => group.includes(pos)));
    if (!swapIn) continue;
    // Replace the weakest starter whose removal doesn't break the other constraint.
    const other = group === GUARDS ? BIGS : GUARDS;
    for (let i = starters.length - 1; i >= 0; i--) {
      const trial = starters.filter((_, j) => j !== i).concat(swapIn);
      if (trial.some((p) => p.positions.some((pos) => other.includes(pos))) || !has(other)) {
        starters.splice(i, 1, swapIn);
        break;
      }
    }
  }
  const bench = ranked.filter((p) => !starters.includes(p)).slice(0, Math.max(0, 10 - starters.length));
  const selected = [...starters, ...bench];
  const raw: number[] = selected.map((_, i) => ROTATION_MINUTES[i] ?? 0);
  // Short benches: rescale so minutes still total 240, capping anyone at 42.
  const total = raw.reduce((s, m) => s + m, 0);
  const minutes = raw.map((m) => Math.min(42, (m * 240) / total));
  return { players: selected.map((p, i) => ({ playerId: p.playerId, starter: i < 5, targetMinutes: minutes[i]! })) };
}

/** Data shared by every snapshot built in one batch (one attribute read for a whole sim day). */
export interface SnapshotContext {
  attributes: Map<string, Map<string, number>>;
  date?: string;
  gameProfileId?: string;
  /** Players on Development League assignment today (Phase 6); they do not dress for League games. */
  gLeague?: ReadonlySet<string>;
}

/** `date` is the game day (a multi-day advance moves `currentDate` only at the end); default the save's date. */
export function loadSnapshotContext(save: SaveHandle, date?: string): SnapshotContext {
  const attributes = new Map<string, Map<string, number>>();
  let read = attributeReads.get(save.sqlite);
  if (!read) {
    read = save.sqlite.prepare('SELECT player_id AS playerId, attr_key AS attrKey, current FROM player_attributes ORDER BY rowid');
    attributeReads.set(save.sqlite, read);
  }
  for (const a of read.all() as { playerId: string; attrKey: string; current: number }[]) {
    const values = attributes.get(a.playerId) ?? new Map<string, number>();
    values.set(a.attrKey, a.current);
    attributes.set(a.playerId, values);
  }
  const meta = savedMetaColumnsIfAny(save);
  const source = savedSettingsIfAny(save)?.ratingsSource;
  const gameProfileId = typeof source === 'object' && source !== null && 'gameProfileId' in source && typeof source.gameProfileId === 'string'
    ? source.gameProfileId
    : undefined;
  const gLeague = meta ? new Set(gLeagueAssignments(save, date ?? meta.currentDate).keys()) : new Set<string>();
  return { attributes, gLeague, ...(meta ? { date: date ?? meta.currentDate } : {}), ...(gameProfileId ? { gameProfileId } : {}) };
}

export interface SnapshotOptions {
  /** One-game opponent plan for a delegated team; applied to this snapshot only, never saved. */
  gameOverlay?: Partial<GamePlanTactics>;
  ctx?: SnapshotContext;
  /** Starting freshness 0–100 for every player (back-to-backs start tired). */
  freshness?: number;
  /**
   * Official games (Task 4A): the exact approved playing pool from the resolved Active List. The engine sees
   * these players and no one else; the Development League / injury emergency fallback never adds anyone outside it.
   * Absent = exhibition/read-only mode (unchanged behavior).
   */
  official?: { playingIds: readonly string[] };
}

/** Fresh buffers and arrays on every read; this function performs no save writes. */
/** The engine's availability rule for tonight: these listed statuses keep a player out unless the team cannot field five. */
export const unavailableStatus = (status: string) => /^(out|inactive|suspended|injured|doubtful)\b/i.test(status);

type SimRow = { pl: typeof player.$inferSelect; pe: typeof person.$inferSelect; ph: typeof playerPhysical.$inferSelect | null; tendencies: typeof playerTendencies.$inferSelect | null };
type Missing = { attributes: number; tendencies: number; heights: number; positions: number };

/** One player's engine view (shared by team snapshots and event-only rosters such as All-Star). */
function simView({ pl, pe, ph, tendencies }: SimRow, attributes: SnapshotContext['attributes'], freshness: number, miss: Missing): PlayerSimView {
  const values = attributes.get(pl.personId);
  const attrs = Int16Array.from(ATTRIBUTE_KEYS.map((key) => {
    const value = values?.get(key);
    if (value === undefined || !Number.isFinite(value)) { miss.attributes++; return 50; }
    return Math.round(clamp(value, 0, 100));
  }));
  if (!tendencies) miss.tendencies++;
  if (!ph || ph.heightIn <= 0) miss.heights++;
  const heightIn = ph && ph.heightIn > 0 ? ph.heightIn : 78;
  // Listed height is the only physical signal available when the importer has no position.
  const inferredPosition: Position = heightIn < 76 ? 'PG' : heightIn < 79 ? 'SG' : heightIn < 81 ? 'SF' : heightIn < 83 ? 'PF' : 'C';
  if (pl.positions.length === 0) miss.positions++;
  return {
    playerId: pl.personId, name: `${pe.firstName} ${pe.lastName}`.trim(), positions: pl.positions.length ? [...pl.positions] : [inferredPosition],
    heightIn, attrs, badgeMask: computePlayerBadgeBitmask({ attrs }), freshness, available: true,
    usage: tendencies ? clamp(tendencies.usage, 1, 100) : 20,
    threePointTendency: tendencies ? clamp(tendencies.threePoint / 100, 0, 1) : 0.35,
  };
}

/** Engine views for an arbitrary player list (event-only rosters); read only, ordered by player id. */
export function playerSimViews(save: SaveHandle, ids: readonly string[], ctx: SnapshotContext, freshness = 100): PlayerSimView[] {
  if (!ids.length) return [];
  const miss = { attributes: 0, tendencies: 0, heights: 0, positions: 0 };
  return save.db.select({ pl: player, pe: person, ph: playerPhysical, tendencies: playerTendencies }).from(player)
    .innerJoin(person, eq(person.id, player.personId))
    .leftJoin(playerPhysical, eq(playerPhysical.playerId, player.personId))
    .leftJoin(playerTendencies, eq(playerTendencies.playerId, player.personId))
    .where(inArray(player.personId, [...ids])).orderBy(asc(player.personId)).all()
    .map((r) => simView(r, ctx.attributes, freshness, miss));
}

export function buildTeamSnapshotWithNotes(save: SaveHandle, teamId: string, opts: SnapshotOptions = {}): { snapshot: TeamSnapshot; modelNotes: string[] } {
  const id = teamId.toUpperCase();
  const summary = save.db.select().from(team).where(eq(team.id, id)).get();
  if (!summary) throw new ExhibitionError(404, `Team ${id} not found`);
  const ctx = opts.ctx ?? loadSnapshotContext(save);
  const freshness = opts.freshness ?? 100;
  const rows = save.db.select({ slot: rosterSlot, pl: player, pe: person, ph: playerPhysical, tendencies: playerTendencies })
    .from(rosterSlot)
    .innerJoin(player, eq(player.personId, rosterSlot.playerId))
    .innerJoin(person, eq(person.id, rosterSlot.playerId))
    .leftJoin(playerPhysical, eq(playerPhysical.playerId, rosterSlot.playerId))
    .leftJoin(playerTendencies, eq(playerTendencies.playerId, rosterSlot.playerId))
    .where(eq(rosterSlot.teamId, id)).orderBy(asc(rosterSlot.playerId)).all();
  const { attributes } = ctx;
  const gameProfileId = ctx.gameProfileId;
  let missingAttributes = 0;
  let missingTendencies = 0;
  let missingHeights = 0;
  let missingPositions = 0;
  const active = rows.filter(({ slot, pl }) => !slot.isInactive && pl.retiredSeason === null);
  const isHealthy = ({ pl }: (typeof rows)[number]) => !unavailableStatus(pl.injuryStatus);
  const assigned = ctx.gLeague ?? new Set<string>();
  const eligible = active.filter(({ pl }) => !assigned.has(pl.personId));
  const withTeam = eligible.filter(isHealthy);
  // Emergency recall for this game only (no write): healthy Development League assignees before injured players.
  const healthy = withTeam.length >= 5 ? withTeam : [...withTeam, ...active.filter((r) => assigned.has(r.pl.personId) && isHealthy(r))];
  const officialPool = opts.official ? new Set(opts.official.playingIds) : null;
  // Emergency: a team must field five. Dress injured players with short timelines before season-ending ones.
  const dressed = officialPool ? rows.filter((r) => officialPool.has(r.pl.personId)) : healthy.length >= 5 ? healthy : [
    ...healthy,
    ...eligible.filter((r) => !healthy.includes(r)).sort((a, b) => Number(/for season/i.test(a.pl.injuryStatus)) - Number(/for season/i.test(b.pl.injuryStatus))),
  ].slice(0, Math.max(5, healthy.length));
  if (officialPool && dressed.length !== officialPool.size) throw new ExhibitionError(422, `Team ${id}: the approved playing pool no longer matches the roster.`);
  const miss = { attributes: 0, tendencies: 0, heights: 0, positions: 0 };
  const players: PlayerSimView[] = dressed.map((r) => simView(r, attributes, freshness, miss));
  missingAttributes += miss.attributes; missingTendencies += miss.tendencies; missingHeights += miss.heights; missingPositions += miss.positions;
  if (players.length < 5) throw new ExhibitionError(422, `Team ${id} requires at least five active players; found ${players.length}`);
  const modelNotes = ['Exhibition model uses default tactics, automatic position-aware rotations, and rested freshness (100).'];
  if (missingAttributes) modelNotes.push(`${id}: ${missingAttributes} missing attribute values use neutral fallback 50.`);
  if (missingTendencies) modelNotes.push(`${id}: ${missingTendencies} players lack tendencies; usage 20 and three-point tendency 0.35 are defaults.`);
  if (missingHeights) modelNotes.push(`${id}: ${missingHeights} missing heights use 78 inches.`);
  if (missingPositions) modelNotes.push(`${id}: ${missingPositions} missing positions use a height-based estimate (PG below 76, SG below 79, SF below 81, PF below 83, otherwise C; inches).`);
  const savedRatings = new SaveReader(save).ratings(players.map((p) => p.playerId));
  const ovr = new Map(players.map((p) => [p.playerId, savedRatings.get(p.playerId)?.overall ?? 0]));
  const twoWay = new Set(rows.filter((r) => r.slot.slotType === 'TWO_WAY').map((r) => r.pl.personId));
  const ages = new Map<string, number>();
  if (ctx.date) for (const r of rows) { const age = ageOn(r.pe.birthDate, ctx.date); if (age !== null) ages.set(r.pl.personId, age); }
  const baselineRotation = defaultRotation(players, ovr, twoWay);
  const reserveRotation = players.filter(p => !baselineRotation.players.some(r => r.playerId === p.playerId)).sort((a,b) => (ovr.get(b.playerId) ?? 0) - (ovr.get(a.playerId) ?? 0))
    .map(p => ({ playerId: p.playerId, starter: false, targetMinutes: 6 }));
  const staffRotation = coachRotationPreferences(save, id, baselineRotation, ages, reserveRotation);
  const plan = loadRotation(save, id);
  const rotation = (plan && applyRotation(plan, players, staffRotation)) ?? staffRotation;
  if (plan && rotation === staffRotation) modelNotes.push(`${id}: too few planned players are available; the staff rotation was used.`);
  let tactics: TeamTactics;
  try {
    // In-season coaching adjustments on the staff's standing plan (none for a full-GM user team).
    const standing = applyTacticalLayer(loadTactics(save, id), adjustmentLayer(save, id));
    // A CPU coach's one-game plan sits on its standing plan; the user's goes through delegation below.
    const cpuOverlay = opts.gameOverlay && id !== savedMetaColumnsIfAny(save)?.userTeamId ? opts.gameOverlay : undefined;
    const effective = getEffectiveTactics(save, id, players, rotation, cpuOverlay ? { ...standing, ...cpuOverlay } : standing);
    tactics = effective.tactics;
    modelNotes.push(`${id}: Scheme ${effective.schemeFit.scheme} (fit ${(effective.schemeFit.fitScore * 100).toFixed(0)}%, staff synergy ${effective.synergy.overallSynergy}%).`);
  } catch {
    tactics = engineTactics(loadTactics(save, id));
  }
  const target = tactics.clutch?.atoPrimaryTargetPlayerId;
  if (target?.mode === 'USER_LOCKED' && target.value !== 'BEST_CLUTCH_SCORER' && !players.some(p => p.playerId === target.value)) {
    tactics.clutch = { ...tactics.clutch, atoPrimaryTargetPlayerId: { mode: 'USER_LOCKED', value: 'BEST_CLUTCH_SCORER' } };
    modelNotes.push(`${id}: the designated ATO target is unavailable; the best eligible clutch scorer will be used.`);
  }
  tactics.coachClutch = loadCoachClutch(save, id);
  return { snapshot: applyDelegation(save, id, { id, name: `${summary.city} ${summary.name}`, players, rotation, tactics, ...(gameProfileId ? { gameProfileId } : {}) }, staffRotation, opts.gameOverlay), modelNotes };
}

/** Shared with calibration tools; model disclosures are available through buildTeamSnapshotWithNotes. */
export function buildTeamSnapshot(save: SaveHandle, teamId: string, opts: SnapshotOptions = {}): TeamSnapshot {
  return buildTeamSnapshotWithNotes(save, teamId, opts).snapshot;
}

export class ExhibitionService {
  constructor(private readonly save: SaveHandle) {}

  simulate(query: Record<string, unknown>): { dto: ExhibitionDto; modelNotes: string[] } {
    const { home, away, seed } = parseExhibitionQuery(query);
    const reader = new SaveReader(this.save);
    const homeSummary = reader.team(home);
    const awaySummary = reader.team(away);
    if (!homeSummary) throw new ExhibitionError(404, `Team ${home} not found`);
    if (!awaySummary) throw new ExhibitionError(404, `Team ${away} not found`);
    const homeView = buildTeamSnapshotWithNotes(this.save, home);
    const awayView = buildTeamSnapshotWithNotes(this.save, away);
    const input: GameSimInput = {
      gameId: `exhibition:${home}:${away}:${seed}`, engineVersion: GAME_ENGINE_VERSION, gameSeed: seed,
      home: homeView.snapshot, away: awayView.snapshot, env: { homeCourtAdvantage: 0.02 },
    };
    return {
      dto: { home: homeSummary, away: awaySummary, result: simulateGame(input, { sink: 'full', seed }) },
      modelNotes: [...new Set([...homeView.modelNotes, ...awayView.modelNotes])],
    };
  }
}
