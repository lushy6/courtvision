import { buildLeagueCalendar } from '@nba/cba';
import { deriveSeed, Rng, type IsoDate } from '@nba/core';
import {
  CAMP_FOCUS_KEYS, CAMP_MAX_GAIN, CAMP_SHARE, CAMP_SLOTS_PER_TEAM, DEFAULT_PRACTICE, focusedGrowth, G_LEAGUE_MAX_ASSIGNED,
  G_LEAGUE_MIN_NBA_STANDARD, isCampFocus, isGLeagueEligible, isGLeagueRehabEligible, isMenteeEligible, isMentorEligible, isPracticeLevel, MENTOR_KEYS,
  MENTOR_MAX_GAIN, MENTOR_OFFSEASON_SHARE, MENTOR_PAIRS_PER_TEAM, mentorScale, PRACTICE_EFFECTS, stochasticRound, weakestFocus,
  type AttrValues, type PracticeLevel,
} from '@nba/dev';
import { person, player, playerAttributes, rosterSlot, season, team, type SaveHandle } from '@nba/schema';
import { ATTRIBUTE_KEYS, type AttributeKey } from '@nba/schema/enums';
import { and, asc, eq } from 'drizzle-orm';
import { ageOn } from '../save/readModel.js';
import { savedMetaColumns } from '../save/settingsMemo.js';
import { importedRealizationLookup } from './calibration.js';
import {
  developmentSettings, writeDevelopmentSettings, type AppliedCamp, type AppliedMentorship, type CampPick, type DevelopmentSettings,
  type MentorPair, type OffseasonProgramsResult,
} from './store.js';

/**
 * Phase 6 development programs on a save (B11): practice/load, offseason camps, Development League assignment
 * and mentorship. Rules and effect sizes live in `@nba/dev` (programs.ts); this module owns capacity
 * checks, the CPU defaults and the one-time ledger.
 *
 * CPU defaults (deterministic, from current public-to-the-team ratings and stable ids):
 * - practice NORMAL (exactly the pre-Phase-6 behaviour);
 * - camps for the three youngest players aged 25 or under, each on his weakest skill group;
 * - mentorship pairs the highest-scale eligible veterans with the youngest eligible players;
 * - every two-way player is on Development League assignment during the regular season.
 * The user's team gets the same staff default for camps and mentorship until the user sets a plan.
 */

export class DevelopmentError extends Error {
  constructor(public readonly statusCode: 400 | 403 | 404 | 409, message: string) {
    super(message);
    this.name = 'DevelopmentError';
  }
}

/** GAME convention: camps go to players aged 25 or under by staff default. */
const CAMP_DEFAULT_MAX_AGE = 25;

function state(save: SaveHandle) {
  const m = savedMetaColumns(save);
  const s = save.db.select().from(season).orderBy(asc(season.season)).all().at(-1)!.season;
  return { userTeamId: m.userTeamId, date: m.currentDate as IsoDate, season: s, seed: m.saveSeed };
}

/** Development League assignments are effective during the regular season only (no Development League playoffs or summer). */
export function gLeagueWindow(s: number): { start: IsoDate; end: IsoDate } {
  const k = buildLeagueCalendar(s).keyDates;
  return { start: k.regularSeasonStart as IsoDate, end: k.regularSeasonEnd as IsoDate };
}

// ── Practice ─────────────────────────────────────────────────────────────────────────────────

/** Practice level per team: the user's saved choice, NORMAL for everyone else. */
export function practiceLevels(save: SaveHandle): (teamId: string | null | undefined) => PracticeLevel {
  const { userTeamId } = state(save);
  const saved = userTeamId ? developmentSettings(save).practice?.[userTeamId] : undefined;
  const mine = isPracticeLevel(saved) ? saved : DEFAULT_PRACTICE;
  return (teamId) => (teamId && teamId === userTeamId ? mine : DEFAULT_PRACTICE);
}

export function practiceFreshness(level: PracticeLevel, backToBack: boolean): number {
  const f = PRACTICE_EFFECTS[level].freshness;
  return backToBack ? f.backToBack : f.rested;
}

// ── Development League ─────────────────────────────────────────────────────────────────────────────────

/** Players on Development League assignment on `date`, mapped to the parent team. Pure read. */
export function gLeagueAssignments(save: SaveHandle, date: string): Map<string, string> {
  const { userTeamId, season: s } = state(save);
  const out = new Map<string, string>();
  const w = gLeagueWindow(s);
  if (date < w.start || date > w.end) return out;
  const mine = developmentSettings(save).gLeague?.[s] ?? {};
  for (const slot of save.db.select().from(rosterSlot).orderBy(asc(rosterSlot.playerId)).all()) {
    if (slot.teamId === userTeamId) {
      if (mine[slot.playerId]?.teamId === slot.teamId) out.set(slot.playerId, slot.teamId);
    } else if (slot.slotType === 'TWO_WAY') out.set(slot.playerId, slot.teamId);
  }
  return out;
}

/** Credit one weekly tick to every assigned player; idempotent per (season, player, tick date). */
export function creditGLeagueWeek(save: SaveHandle, s: number, date: string, assigned: ReadonlyMap<string, string>): void {
  if (!assigned.size) return;
  writeDevelopmentSettings(save, (dev) => {
    const season = { ...(dev.gLeagueWeeks?.[s] ?? {}) };
    for (const id of [...assigned.keys()].sort()) {
      const prev = season[id];
      if (prev?.lastTick === date) continue;
      season[id] = { weeks: (prev?.weeks ?? 0) + 1, lastTick: date };
    }
    return { ...dev, gLeagueWeeks: { ...dev.gLeagueWeeks, [s]: season } };
  });
}

export function gLeagueWeeks(save: SaveHandle, s: number): (playerId: string) => number {
  const weeks = developmentSettings(save).gLeagueWeeks?.[s] ?? {};
  return (id) => weeks[id]?.weeks ?? 0;
}

// ── Team roster for programs ─────────────────────────────────────────────────────────────────

export interface ProgramPlayer {
  id: string;
  name: string;
  teamId: string;
  slotType: string;
  age: number | null;
  yos: number;
  /** Draft year; a player drafted after the ending season is a new arrival with no offseason development. */
  draftYear?: number | null;
  injured: boolean;
  current: AttrValues | null;
  potential: AttrValues | null;
}

type AttrRow = { playerId: string; attrKey: keyof AttrValues; current: number; potential: number };
type Stmt = { all(...args: unknown[]): unknown[] };
const attrReads = new WeakMap<SaveHandle['sqlite'], { all: Stmt; one: Stmt }>();
/** O4: four scalars in rowid order (the former full-scan order); a single id reads only its own rows. */
function attrRows(save: SaveHandle, ids: ReadonlySet<string>): AttrRow[] {
  let r = attrReads.get(save.sqlite);
  if (!r) {
    const cols = 'SELECT player_id AS playerId, attr_key AS attrKey, current, potential FROM player_attributes';
    r = { all: save.sqlite.prepare(`${cols} ORDER BY rowid`), one: save.sqlite.prepare(`${cols} WHERE player_id = ? ORDER BY rowid`) };
    attrReads.set(save.sqlite, r);
  }
  return (ids.size === 1 ? r.one.all([...ids][0]!) : r.all.all()) as AttrRow[];
}

function attributeMaps(save: SaveHandle, ids: ReadonlySet<string>) {
  const cur = new Map<string, AttrValues>();
  const pot = new Map<string, AttrValues>();
  for (const a of attrRows(save, ids)) {
    if (!ids.has(a.playerId)) continue;
    (cur.get(a.playerId) ?? cur.set(a.playerId, {} as AttrValues).get(a.playerId)!)[a.attrKey] = a.current;
    (pot.get(a.playerId) ?? pot.set(a.playerId, {} as AttrValues).get(a.playerId)!)[a.attrKey] = a.potential;
  }
  for (const [id, c] of cur) {
    const p = pot.get(id)!;
    for (const k of ATTRIBUTE_KEYS) { c[k] ??= 50; p[k] ??= c[k]; }
  }
  return { cur, pot };
}

/** Rostered, unretired players of one team (or all teams), sorted by id. */
export function programPlayers(save: SaveHandle, date: string, teamId?: string): ProgramPlayer[] {
  const rows = save.db.select({ slot: rosterSlot, pl: player, pe: person }).from(rosterSlot)
    .innerJoin(player, eq(player.personId, rosterSlot.playerId)).innerJoin(person, eq(person.id, rosterSlot.playerId))
    .where(teamId ? eq(rosterSlot.teamId, teamId) : undefined).orderBy(asc(rosterSlot.playerId)).all()
    .filter((r) => r.pl.retiredSeason === null);
  const { cur, pot } = attributeMaps(save, new Set(rows.map((r) => r.pl.personId)));
  return rows.map(({ slot, pl, pe }) => ({
    id: pl.personId, name: `${pe.firstName} ${pe.lastName}`.trim(), teamId: slot.teamId, slotType: slot.slotType,
    age: ageOn(pe.birthDate, date), yos: pl.yos, draftYear: pl.draftYear, injured: pl.injuryStatus !== 'HEALTHY',
    current: cur.get(pl.personId) ?? null, potential: pot.get(pl.personId) ?? null,
  }));
}

// ── Staff (CPU) defaults ─────────────────────────────────────────────────────────────────────

export function defaultCampPicks(players: readonly ProgramPlayer[]): CampPick[] {
  return players.filter((p) => p.current && p.age !== null && p.age <= CAMP_DEFAULT_MAX_AGE)
    .sort((a, b) => a.age! - b.age! || a.id.localeCompare(b.id))
    .slice(0, CAMP_SLOTS_PER_TEAM)
    .map((p) => ({ playerId: p.id, focus: weakestFocus(p.current!) }));
}

export function defaultMentorPairs(players: readonly ProgramPlayer[]): MentorPair[] {
  const mentors = players.filter((p) => p.current && isMentorEligible(p))
    .sort((a, b) => mentorScale(b.current!) - mentorScale(a.current!) || a.id.localeCompare(b.id));
  const mentees = players.filter((p) => p.current && isMenteeEligible(p))
    .sort((a, b) => a.age! - b.age! || a.id.localeCompare(b.id));
  const n = Math.min(MENTOR_PAIRS_PER_TEAM, mentors.length, mentees.length);
  return Array.from({ length: n }, (_, i) => ({ mentorId: mentors[i]!.id, menteeId: mentees[i]!.id }));
}

/** The plan that will apply for `teamId` this season: the user's saved plan, or the staff default. */
export function effectivePlan(save: SaveHandle, teamId: string, players: readonly ProgramPlayer[], dev: DevelopmentSettings = developmentSettings(save)) {
  const { userTeamId, season: s } = state(save);
  const savedCamps = teamId === userTeamId ? dev.camps?.[s]?.[teamId] : undefined;
  const savedPairs = teamId === userTeamId ? dev.mentorships?.[s]?.[teamId] : undefined;
  return {
    campsAuto: savedCamps === undefined,
    camps: savedCamps ?? defaultCampPicks(players),
    mentorshipsAuto: savedPairs === undefined,
    mentorships: savedPairs ?? defaultMentorPairs(players),
  };
}

/**
 * P10-2: pairs in effect on `date` for every team (user plan or staff default), kept only while
 * both players are still on that roster with ratings and the mentee is still mentee-eligible.
 */
export function activeMentorPairs(save: SaveHandle, date: string): { teamId: string; mentorId: string; menteeId: string; scale: number }[] {
  const everyone = programPlayers(save, date);
  const dev = developmentSettings(save);
  const out: { teamId: string; mentorId: string; menteeId: string; scale: number }[] = [];
  for (const teamId of [...new Set(everyone.map((p) => p.teamId))].sort()) {
    const players = everyone.filter((p) => p.teamId === teamId);
    const byId = new Map(players.map((p) => [p.id, p]));
    const seen = new Set<string>();
    for (const pair of effectivePlan(save, teamId, players, dev).mentorships.slice(0, MENTOR_PAIRS_PER_TEAM)) {
      const mentor = byId.get(pair.mentorId);
      const mentee = byId.get(pair.menteeId);
      if (!mentor?.current || !mentee?.current || mentor.id === mentee.id || seen.has(mentee.id) || !isMentorEligible(mentor) || !isMenteeEligible(mentee)) continue;
      seen.add(mentee.id);
      out.push({ teamId, mentorId: mentor.id, menteeId: mentee.id, scale: mentorScale(mentor.current) });
    }
  }
  return out;
}

// ── User edits ───────────────────────────────────────────────────────────────────────────────

function requireUserTeam(save: SaveHandle, teamId: string) {
  const st = state(save);
  if (!save.db.select().from(team).where(eq(team.id, teamId)).get()) throw new DevelopmentError(404, `Team ${teamId} not found`);
  if (teamId !== st.userTeamId) throw new DevelopmentError(403, 'You can only set the development plan for your own team');
  return st;
}

export function validateCampPicks(players: readonly ProgramPlayer[], picks: unknown): CampPick[] {
  if (!Array.isArray(picks)) throw new DevelopmentError(400, 'camps must be an array or null');
  if (picks.length > CAMP_SLOTS_PER_TEAM) throw new DevelopmentError(400, `Only ${CAMP_SLOTS_PER_TEAM} camp slots per offseason`);
  const byId = new Map(players.map((p) => [p.id, p]));
  const seen = new Set<string>();
  return picks.map((raw) => {
    const p = (raw ?? {}) as Partial<CampPick>;
    if (typeof p.playerId !== 'string' || !byId.get(p.playerId)?.current) throw new DevelopmentError(400, `${String(p.playerId)} is not a rated player on this roster`);
    if (!isCampFocus(p.focus)) throw new DevelopmentError(400, `Unknown camp focus ${String(p.focus)}`);
    if (seen.has(p.playerId)) throw new DevelopmentError(400, `${p.playerId} already has a camp slot`);
    seen.add(p.playerId);
    return { playerId: p.playerId, focus: p.focus };
  });
}

export function validateMentorPairs(players: readonly ProgramPlayer[], pairs: unknown): MentorPair[] {
  if (!Array.isArray(pairs)) throw new DevelopmentError(400, 'mentorships must be an array or null');
  if (pairs.length > MENTOR_PAIRS_PER_TEAM) throw new DevelopmentError(400, `Only ${MENTOR_PAIRS_PER_TEAM} mentor pairs per season`);
  const byId = new Map(players.map((p) => [p.id, p]));
  const used = new Set<string>();
  return pairs.map((raw) => {
    const p = (raw ?? {}) as Partial<MentorPair>;
    const mentor = typeof p.mentorId === 'string' ? byId.get(p.mentorId) : undefined;
    const mentee = typeof p.menteeId === 'string' ? byId.get(p.menteeId) : undefined;
    if (!mentor?.current || !isMentorEligible(mentor)) throw new DevelopmentError(400, `${String(p.mentorId)} cannot mentor (needs age 30+ and 8+ years of service)`);
    if (!mentee?.current || !isMenteeEligible(mentee)) throw new DevelopmentError(400, `${String(p.menteeId)} cannot be mentored (age 23 or under, 3 or fewer years of service)`);
    if (used.has(mentor.id) || used.has(mentee.id)) throw new DevelopmentError(400, 'Each mentor takes one mentee, and each mentee has one mentor');
    used.add(mentor.id).add(mentee.id);
    return { mentorId: mentor.id, menteeId: mentee.id };
  });
}

/** PUT body: any of practice / camps / mentorships (null = back to the staff default). */
export function updateDevelopmentPlan(save: SaveHandle, teamId: string, body: unknown): void {
  const b = (body ?? {}) as { practice?: unknown; camps?: unknown; mentorships?: unknown };
  save.sqlite.transaction(() => {
    const st = requireUserTeam(save, teamId);
    const players = programPlayers(save, st.date, teamId);
    if (b.practice !== undefined && !isPracticeLevel(b.practice)) throw new DevelopmentError(400, 'practice must be LIGHT, NORMAL or HEAVY');
    const camps = b.camps === undefined || b.camps === null ? b.camps : validateCampPicks(players, b.camps);
    const pairs = b.mentorships === undefined || b.mentorships === null ? b.mentorships : validateMentorPairs(players, b.mentorships);
    writeDevelopmentSettings(save, (dev) => {
      const next = { ...dev };
      if (isPracticeLevel(b.practice)) next.practice = { ...dev.practice, [teamId]: b.practice };
      if (camps !== undefined) next.camps = setSeasonTeam(dev.camps, st.season, teamId, camps);
      if (pairs !== undefined) next.mentorships = setSeasonTeam(dev.mentorships, st.season, teamId, pairs);
      return next;
    });
  })();
}

function setSeasonTeam<T>(all: Record<string, Record<string, T>> | undefined, s: number, teamId: string, value: T | null): Record<string, Record<string, T>> {
  const seasonRows = { ...(all?.[s] ?? {}) };
  if (value === null) delete seasonRows[teamId];
  else seasonRows[teamId] = value;
  return { ...all, [s]: seasonRows };
}

/** Assign a user player to the affiliate, or recall him. Capacity and eligibility are rechecked here. */
export function setGLeagueAssignment(save: SaveHandle, teamId: string, body: unknown): void {
  const b = (body ?? {}) as { playerId?: unknown; action?: unknown; rehab?: unknown };
  save.sqlite.transaction(() => {
    const st = requireUserTeam(save, teamId);
    if (b.action !== 'ASSIGN' && b.action !== 'RECALL') throw new DevelopmentError(400, 'action must be ASSIGN or RECALL');
    const players = programPlayers(save, st.date, teamId);
    const p = players.find((x) => x.id === b.playerId);
    if (!p) throw new DevelopmentError(400, `${String(b.playerId)} is not on this roster`);
    const assigned = gLeagueAssignments(save, st.date);
    if (b.action === 'RECALL') {
      if (!assigned.has(p.id)) throw new DevelopmentError(409, `${p.name} is not on assignment`);
      writeDevelopmentSettings(save, (dev) => {
        const seasonRows = { ...(dev.gLeague?.[st.season] ?? {}) };
        delete seasonRows[p.id];
        return { ...dev, gLeague: { ...dev.gLeague, [st.season]: seasonRows } };
      });
      return;
    }
    const w = gLeagueWindow(st.season);
    if (st.date < w.start || st.date > w.end) throw new DevelopmentError(409, 'Development League assignments are only possible during the regular season');
    if (assigned.has(p.id)) throw new DevelopmentError(409, `${p.name} is already on assignment`);
    // P10-1: rehab needs both an explicit opt-in and an actual current injury; the flag alone never bypasses the YOS gate.
    const rehab = b.rehab === true;
    if (rehab && !isGLeagueRehabEligible(p)) throw new DevelopmentError(400, `${p.name} cannot go on a rehab assignment: only injured standard-contract players`);
    if (!rehab && !isGLeagueEligible(p)) throw new DevelopmentError(400, `${p.name} cannot be assigned: only two-way players and players with 3 or fewer years of service (injured players may opt into a rehab assignment)`);
    if (!rehab && p.injured) throw new DevelopmentError(400, `${p.name} is injured: opt into a rehab assignment instead`);
    const mine = players.filter((x) => assigned.has(x.id));
    if (mine.length >= G_LEAGUE_MAX_ASSIGNED) throw new DevelopmentError(409, `At most ${G_LEAGUE_MAX_ASSIGNED} players can be on assignment at once`);
    const standardLeft = players.filter((x) => x.slotType === 'STANDARD' && !assigned.has(x.id) && x.id !== p.id).length;
    if (p.slotType === 'STANDARD' && standardLeft < G_LEAGUE_MIN_NBA_STANDARD) {
      throw new DevelopmentError(409, `Keep at least ${G_LEAGUE_MIN_NBA_STANDARD} standard-contract players with the team`);
    }
    writeDevelopmentSettings(save, (dev) => ({
      ...dev, gLeague: { ...dev.gLeague, [st.season]: { ...(dev.gLeague?.[st.season] ?? {}), [p.id]: { teamId, since: st.date, ...(rehab ? { rehab: true } : {}) } } },
    }));
  })();
}

// ── Offseason application (exactly once, inside the rollover transaction) ────────────────────

function writeGrowth(save: SaveHandle, playerId: string, next: AttrValues, rng: Rng, date: string): number {
  let points = 0;
  for (const a of save.db.select().from(playerAttributes).where(eq(playerAttributes.playerId, playerId)).all()) {
    const k = a.attrKey as AttributeKey;
    if (next[k] <= a.current) continue;
    const ceiling = Math.max(a.current, Math.floor(Math.max(a.potential, a.current)));
    const v = Math.max(a.current, Math.min(ceiling, stochasticRound(next[k], rng)));
    if (v === a.current) continue;
    points += v - a.current;
    save.db.update(playerAttributes).set({ current: v, lastDelta: a.lastDelta + v - a.current, updatedAt: date })
      .where(and(eq(playerAttributes.playerId, playerId), eq(playerAttributes.attrKey, a.attrKey))).run();
  }
  return points;
}

/**
 * Camps and mentorship for the offseason that ends season `endingSeason`. Called by the yearly
 * development step after the regular offseason tick. The `applied[endingSeason]` entry is the ledger:
 * a second call (replay, reopen, retried rollover) returns it and changes nothing.
 */
export function applyOffseasonPrograms(save: SaveHandle, endingSeason: number, date: IsoDate, seed: number): OffseasonProgramsResult {
  const dev = developmentSettings(save);
  const previous = dev.applied?.[endingSeason];
  if (previous) return previous;
  const { userTeamId } = state(save);
  const result: OffseasonProgramsResult = { season: endingSeason, date, camps: [], mentorships: [], skipped: [] };
  const everyone = programPlayers(save, date);
  const realization = importedRealizationLookup(save);
  const teams = save.db.select({ id: team.id }).from(team).orderBy(asc(team.id)).all().map((t) => t.id);
  for (const teamId of teams) {
    // Same rule as the yearly tick: new draft arrivals did not play the ending season and get no offseason programs.
    const players = everyone.filter((p) => p.teamId === teamId && !(p.draftYear != null && p.draftYear > endingSeason));
    const byId = new Map(players.map((p) => [p.id, p]));
    const isUser = teamId === userTeamId;
    const userCamps = isUser ? dev.camps?.[endingSeason]?.[teamId] : undefined;
    const userPairs = isUser ? dev.mentorships?.[endingSeason]?.[teamId] : undefined;
    const camps = (userCamps ?? defaultCampPicks(players)).slice(0, CAMP_SLOTS_PER_TEAM);
    const pairs = (userPairs ?? defaultMentorPairs(players)).slice(0, MENTOR_PAIRS_PER_TEAM);

    for (const pick of camps) {
      const p = byId.get(pick.playerId);
      if (!p?.current || !p.potential || p.age === null || !isCampFocus(pick.focus)) {
        result.skipped.push({ teamId, playerId: pick.playerId, reason: 'not on the roster with ratings at camp time' });
        continue;
      }
      const rng = new Rng(deriveSeed(seed, 'camp', endingSeason, p.id));
      const k = realization(p.id, p.current, p.age);
      const grown = focusedGrowth(p.current, p.potential, CAMP_FOCUS_KEYS[pick.focus],
        { age: p.age, share: CAMP_SHARE, maxGain: CAMP_MAX_GAIN, ...(k === undefined ? {} : { realization: k }) }, rng);
      const points = writeGrowth(save, p.id, grown.current, rng, date);
      result.camps.push({ teamId, playerId: p.id, focus: pick.focus, points } satisfies AppliedCamp);
    }

    const mentored = new Set<string>();
    for (const pair of pairs) {
      const mentor = byId.get(pair.mentorId);
      const mentee = byId.get(pair.menteeId);
      if (!mentor?.current || !mentee?.current || !mentee.potential || mentee.age === null || mentor.id === mentee.id || mentored.has(mentee.id)) {
        result.skipped.push({ teamId, playerId: pair.menteeId, reason: 'mentor or mentee not on the roster with ratings' });
        continue;
      }
      mentored.add(mentee.id);
      // Camp gains just written are the mentee's new baseline.
      const fresh = attributeMaps(save, new Set([mentee.id]));
      const rng = new Rng(deriveSeed(seed, 'mentorship', endingSeason, mentee.id));
      const base = fresh.cur.get(mentee.id)!;
      const k = realization(mentee.id, base, mentee.age);
      const grown = focusedGrowth(base, fresh.pot.get(mentee.id)!, MENTOR_KEYS,
        { age: mentee.age, share: MENTOR_OFFSEASON_SHARE * mentorScale(mentor.current), maxGain: MENTOR_MAX_GAIN, ...(k === undefined ? {} : { realization: k }) }, rng);
      const points = writeGrowth(save, mentee.id, grown.current, rng, date);
      result.mentorships.push({ teamId, mentorId: mentor.id, menteeId: mentee.id, points } satisfies AppliedMentorship);
    }
  }
  writeDevelopmentSettings(save, (d) => ({ ...prune(d, endingSeason), applied: { ...compactApplied(d.applied), [endingSeason]: result } }));
  return result;
}

/** Plans and Development League records for finished seasons are no longer read; keep the settings document small. */
function prune(dev: DevelopmentSettings, endingSeason: number): DevelopmentSettings {
  const keep = <T>(r: Record<string, T> | undefined) => r && Object.fromEntries(Object.entries(r).filter(([k]) => Number(k) >= endingSeason));
  const next = { ...dev };
  for (const key of ['camps', 'mentorships', 'gLeague', 'gLeagueWeeks'] as const) {
    const kept = keep(dev[key] as Record<string, unknown> | undefined);
    if (kept) (next as Record<string, unknown>)[key] = kept;
  }
  return next;
}

/** Older ledger entries keep their marker and totals only (the marker is what blocks a second application). */
function compactApplied(applied: DevelopmentSettings['applied']): NonNullable<DevelopmentSettings['applied']> {
  const seasons = Object.keys(applied ?? {}).map(Number).sort((a, b) => b - a);
  return Object.fromEntries(seasons.map((s, i) => {
    const r = applied![s]!;
    return [s, i < 2 ? r : { ...r, camps: [], mentorships: [], skipped: [], totals: r.totals ?? { camps: r.camps.length, mentorships: r.mentorships.length } }];
  }));
}
