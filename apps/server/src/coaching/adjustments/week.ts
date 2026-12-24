import { addDays, diffDays, type IsoDate } from '@nba/core';
import { buildLeagueCalendar } from '@nba/cba';
import { game, inboxMessage, injury, playerSeasonStats, rosterSlot, saveMeta, team, teamSeasonStats, type SaveHandle } from '@nba/schema';
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { savedSettings } from '../../save/settingsMemo.js';
import { loadTactics } from '../../save/gamePlan.js';
import { getCoachProfile } from '../coachService.js';
import type { CoachingIdentity } from '../ecosystemTypes.js';
import { coachBaseTactics, effectiveCadence, loadDelegation } from '../delegation.js';
import { reviewTeam, type CoachBase, type LeagueRates, rates, type TempoStep } from './engine.js';
import { readAdjustments, writeAdjustments, emptyTeamState, type AdjustmentEvent, type Lever, type TeamStatSnapshot } from './state.js';

/**
 * Weekly coaching adjustments for every team (Step 2 wiring). Runs on the season loop's weekly tick, after the
 * day's games, inside the day's transaction: one read of each source table for the whole league, one write of
 * the season document. A change applies from the next day's games.
 */
const MULTI_WEEK_DAYS = 14;
const CORE_MPG = 15;

/** The GM tactic lock names (shared control) → the coach levers they hold. */
export const LOCK_LEVERS: Readonly<Record<string, Lever>> = { tempo: 'TEMPO', shotProfile: 'SHOT_MIX', pnrCoverageScheme: 'PNR_COVERAGE', pnrHuntPolicy: 'PNR_HUNT', helpPolicy: 'HELP', transitionPolicy: 'TRANSITION' };

export function teamSnapshots(save: SaveHandle, season: number): Map<string, TeamStatSnapshot> {
  const out = new Map<string, TeamStatSnapshot>();
  for (const r of save.db.select().from(teamSeasonStats).where(and(eq(teamSeasonStats.season, season), eq(teamSeasonStats.seasonType, 'REGULAR_SEASON'))).all()) {
    const o = r.opp ?? {};
    out.set(r.teamId, { gp: r.gp, w: r.w, l: r.l, pts: r.pts, oppPts: o.pts ?? 0, fga: r.fga, fg3a: r.fg3a, fg3m: r.fg3m, tov: r.tov,
      oppFga: o.fga ?? 0, oppFg3a: o.fg3a ?? 0, oppFg3m: o.fg3m ?? 0, poss: r.possessionsEstimate || r.possessionsExact });
  }
  return out;
}

export function leagueRates(snaps: Iterable<TeamStatSnapshot>): LeagueRates {
  const sum: TeamStatSnapshot = { gp: 0, w: 0, l: 0, pts: 0, oppPts: 0, fga: 0, fg3a: 0, fg3m: 0, tov: 0, oppFga: 0, oppFg3a: 0, oppFg3m: 0, poss: 0 };
  for (const s of snaps) for (const k of Object.keys(sum) as (keyof TeamStatSnapshot)[]) sum[k] += s[k];
  const r = rates(sum);
  return { tovRate: r.tovRate, threeRate: r.threeRate, threePct: r.threePct, ortg: r.ortg, drtg: r.drtg, oppThreeRate: r.oppThreeRate };
}

interface RosterCore { core: string[]; out: string[] }
/** Rotation core (≥15 MPG for this team this season) and top-3-minutes players out multi-week, per team. */
function rosterCores(save: SaveHandle, season: number, date: string): Map<string, RosterCore> & { onTeam: Map<string, string> } {
  const onTeam = new Map(save.db.select({ p: rosterSlot.playerId, t: rosterSlot.teamId }).from(rosterSlot).all().map(r => [r.p, r.t]));
  const injured = new Set(save.db.select({ p: injury.playerId }).from(injury)
    .where(and(isNull(injury.actualReturn), sql`${injury.dateOccurred} <= ${date}`, or(isNull(injury.expectedReturn), sql`${injury.expectedReturn} > ${addDays(date as IsoDate, MULTI_WEEK_DAYS)}`))).all().map(r => r.p));
  const byTeam = new Map<string, { id: string; mpg: number }[]>();
  for (const r of save.db.select({ p: playerSeasonStats.playerId, t: playerSeasonStats.teamId, gp: playerSeasonStats.gp, s: playerSeasonStats.secondsDs }).from(playerSeasonStats)
    .where(and(eq(playerSeasonStats.season, season), eq(playerSeasonStats.seasonType, 'REGULAR_SEASON'))).all()) {
    if (!r.gp) continue;
    const list = byTeam.get(r.t) ?? []; list.push({ id: r.p, mpg: r.s / 600 / r.gp }); byTeam.set(r.t, list);
  }
  const out = new Map<string, RosterCore>();
  for (const [t, list] of byTeam) {
    // Only players still on the team: a departed player's stats row stays behind, but he is no longer core.
    const mine = list.filter(p => onTeam.get(p.id) === t).sort((a, b) => b.mpg - a.mpg || a.id.localeCompare(b.id));
    const core = mine.filter(p => p.mpg >= CORE_MPG).map(p => p.id).sort();
    const top3 = mine.slice(0, 3).map(p => p.id);
    out.set(t, { core, out: top3.filter(id => injured.has(id)).sort() });
  }
  return Object.assign(out, { onTeam });
}

/** The roster changed fundamentally since the last review (see ADJUSTMENT_RULES). */
export function rosterChanged(previous: string | null, current: RosterCore, onTeam: ReadonlyMap<string, string>, teamId: string): boolean {
  if (previous === null) return false;
  let prev: RosterCore;
  try { prev = JSON.parse(previous) as RosterCore; } catch { return false; }
  if (prev.core.some(id => onTeam.get(id) !== teamId)) return true; // a rotation player left (trade/waiver)
  return prev.out.join(',') !== current.out.join(','); // a top-3 player went out multi-week, or returned
}

function coachBase(save: SaveHandle, teamId: string, coachMode: boolean): CoachBase {
  const profile = getCoachProfile(save, teamId);
  const identity = (savedSettings(save).coachingEcosystem as { profiles?: Record<string, CoachingIdentity> } | undefined)?.profiles?.[profile.staffId];
  const t = coachMode ? coachBaseTactics(save, teamId) : loadTactics(save, teamId);
  return { staffId: profile.staffId, adaptivity: profile.adaptivity, ego: identity?.ego ?? 50, adaptable: identity?.adaptable ?? false, tacticalOffense: profile.tacticalOffense,
    tempo: t.tempo as TempoStep, shotProfile: t.shotProfile, pnrCoverage: t.pnrCoverageScheme ?? 'DROP', pnrHunt: (t.pnrHuntPolicy ?? 'NONE') !== 'NONE',
    helpPolicy: t.helpPolicy ?? 'STANDARD', transitionPolicy: t.transitionPolicy ?? 'STANDARD',
    rotationDepth: profile.rotationDepth, youthTrust: identity?.youthTrust ?? 50 };
}

/** Diagnostics only (balance checks compare a season with and without adjustments); always on in the game. */
export const COACH_ADJUSTMENTS_DIAGNOSTIC: { enabled: boolean; disabledLevers: Lever[] } = { enabled: true, disabledLevers: [] };

export interface WeekSummary { reviewed: number; events: AdjustmentEvent[] }

/** Review every team's plan for the week ending `date` (idempotent per date). */
export function runCoachingAdjustmentWeek(save: SaveHandle, season: number, date: string): WeekSummary {
  if (!COACH_ADJUSTMENTS_DIAGNOSTIC.enabled) return { reviewed: 0, events: [] };
  const k = buildLeagueCalendar(season).keyDates;
  if (date < k.regularSeasonStart) return { reviewed: 0, events: [] };
  const meta = save.db.select({ seed: saveMeta.saveSeed, user: saveMeta.userTeamId }).from(saveMeta).get();
  if (!meta) return { reviewed: 0, events: [] };
  const snaps = teamSnapshots(save, season);
  const league = leagueRates(snaps.values());
  const cores = rosterCores(save, season, date);
  const remaining = new Set(save.db.select({ h: game.homeTeamId, a: game.awayTeamId }).from(game)
    .where(and(eq(game.season, season), eq(game.seasonType, 'REGULAR_SEASON'), sql`${game.status} <> 'FINAL'`)).all().flatMap(g => [g.h, g.a]));
  const weekIndex = Math.floor(diffDays(k.regularSeasonStart, date as IsoDate) / 7);
  const afterAllStar = date > k.allStarGame;
  const doc = readAdjustments(save, season);
  const teams = { ...doc.teams };
  const events: AdjustmentEvent[] = [];
  let reviewed = 0;
  for (const { id } of save.db.select({ id: team.id }).from(team).orderBy(team.id).all()) {
    const now = snaps.get(id);
    const state = teams[id] ?? emptyTeamState();
    if (!now) continue;
    const user = id === meta.user;
    const control = user ? loadDelegation(save, id) : null;
    const coachMode = !!control && control.mode !== 'NO_COACH_CONTROL';
    const mode = user && !coachMode ? 'SUGGEST' : 'AUTO';
    const locked = new Set<Lever>(control?.mode === 'SEMI_COLLABORATIVE' ? control.tacticLocks.map(l => LOCK_LEVERS[l]).filter((l): l is Lever => !!l) : []);
    for (const l of COACH_ADJUSTMENTS_DIAGNOSTIC.disabledLevers) locked.add(l);
    const base = coachBase(save, id, coachMode);
    const cadence = effectiveCadence(control?.cadence, base.adaptivity);
    // HOLD freezes every lever. MONTHLY reviews every fourth week, but a new coach or the season's end cannot wait.
    if (cadence === 'HOLD') for (const l of Object.keys(LEVER_LABEL) as Lever[]) locked.add(l);
    if (cadence === 'MONTHLY' && weekIndex % 4 !== 0 && remaining.has(id) && state.coachId === base.staffId) continue;
    const core = cores.get(id) ?? { core: [], out: [] };
    const result = reviewTeam({ saveSeed: meta.seed, season, weekIndex, date, teamId: id, coach: base, now, league, state,
      rosterSignature: JSON.stringify(core), rosterChanged: rosterChanged(state.rosterSignature, core, cores.onTeam, id),
      regularSeasonOver: !remaining.has(id), afterAllStar, mode, locked });
    teams[id] = result.state;
    events.push(...result.events);
    reviewed++;
  }
  writeAdjustments(save, { ...doc, teams, log: events.length ? [...doc.log, ...events] : doc.log });
  notifyUser(save, meta.user, events, date);
  return { reviewed, events };
}

const LEVER_LABEL: Readonly<Record<Lever, string>> = { TEMPO: 'Pace', SHOT_MIX: 'Shot mix', PNR_COVERAGE: 'Pick-and-roll coverage', PNR_HUNT: 'Mismatch hunting', HELP: 'Help rule', TRANSITION: 'Transition', ROTATION_SIZE: 'Rotation size', AGE_TILT: 'Minutes by age' };
/** Full/shared coach control: each applied change, flip or revert of the user's coach goes to the inbox. */
function notifyUser(save: SaveHandle, userTeamId: string | null, events: readonly AdjustmentEvent[], date: string): void {
  if (!userTeamId) return;
  for (const e of events) {
    if (e.teamId !== userTeamId || !e.lever || !['APPLY', 'FLIP', 'REVERT'].includes(e.kind)) continue;
    const id = `coach-adjust:${e.id}`;
    if (save.db.select({ id: inboxMessage.id }).from(inboxMessage).where(eq(inboxMessage.id, id)).get()) continue;
    save.db.insert(inboxMessage).values({ id, date, category: 'STAFF', from: 'Head Coach', fromPersonId: null, subject: `Coach adjustment · ${LEVER_LABEL[e.lever]}`,
      body: `${e.kind === 'REVERT' ? 'Reverted' : e.kind === 'FLIP' ? 'Changed course' : 'Adjusted'}: ${e.reason} Review it on the Coach's Board.`, actions: [], read: false, resolved: true }).run();
  }
}
