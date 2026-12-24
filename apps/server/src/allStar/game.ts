import { deriveSeed, type IsoDate } from '@nba/core';
import { GAME_ENGINE_VERSION, LiveGameSession, simulateGame, type LiveCommandInput, type GameResult, type GameSimInput, type PlayerSimView, type TeamSnapshot } from '@nba/engine';
import { player, rosterSlot, saveMeta, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { loadSnapshotContext, playerSimViews, unavailableStatus } from '../save/exhibition.js';
import { DEFAULT_TACTICS, engineTactics } from '../save/gamePlan.js';
import { readNamespace } from '../save/namespaceStore.js';
import { RISING_STARS_TEAMS, type AllStarEvent } from './event.js';
import { lockDate, putSeasonAllStar, seasonAllStar, type SeasonAllStar } from './selection.js';

/**
 * All-Star 3B slice 1: the showcase game on event-only state.
 * At the roster lock the final rosters are frozen as engine inputs (event-only: no roster, contract or tactics writes).
 * One seeded result per season (save seed, 'all-star-game', season) from that frozen input, so the unattended calendar
 * advance, an explicit Sim and (later) a no-intervention live game all produce the same game.
 * Result, MVP and participation are stored apart from the selection honors. Nothing is written to the game, log,
 * stats, standings or injury tables, and no fatigue carries over. Seasons without selection evidence never play it.
 */
export const GAME_RULES = {
  version: 'COURTVISION_ALL_STAR_GAME_V1', starterMinutes: 26, homeCourtAdvantage: 0,
  homeConvention: 'The West is the home side in even-numbered seasons (2026-27 is in Phoenix), the East in odd ones.',
  mvpRule: 'Most points + rebounds + assists on the winning side; ties by points, then player id.',
} as const;

type Conf = 'EAST' | 'WEST';
export interface EventPlayer { playerId: string; name: string; teamId: string; conference: Conf; starter: boolean; view: Omit<PlayerSimView, 'attrs'> & { attrs: number[] } }
export interface EventRosters { frozenOn: IsoDate; rulesVersion: string; engineVersion: string; seed: number; home: Conf; rosters: Record<Conf, EventPlayer[]>; excluded: { playerId: string; conference: Conf; reason: string }[] }
export interface AllStarGame { playedOn: IsoDate; via: 'CALENDAR' | 'SIM' | 'LIVE'; commands?: number; engineVersion: string; seed: number; home: Conf; score: Record<Conf, number>; periods: number; winner: Conf;
  mvp: { playerId: string; name: string; conference: Conf; pts: number; reb: number; ast: number } | null }
/** Event-only live progress: an op log replayed on the frozen input (numbers = dead-ball steps, objects = accepted commands). */
export interface LiveProgress { coach: Conf; seed: number; revision: number; ops: (number | { teamId: string; type: string; payload: unknown })[] }
export interface Participation { players: { playerId: string; conference: Conf; status: 'PLAYED' | 'DID_NOT_PLAY' | 'UNAVAILABLE'; minutes: number; pts: number; reb: number; ast: number; reason: string | null }[] }

export const eventOf = (save: SaveHandle, season: number) =>
  ((readNamespace(save, 'allStar') as { events?: Record<string, AllStarEvent> } | undefined)?.events?.[String(season)]) ?? null;

/** Pure-ish: the frozen roster inputs from the saved selection, availability and replacements. */
function freeze(save: SaveHandle, rec: SeasonAllStar, date: IsoDate): EventRosters | null {
  if (rec.selection?.status !== 'SELECTED' || !rec.availability) return null;
  const sel = rec.selection;
  const avail = new Map(rec.availability.players.map((p) => [p.playerId, p]));
  const score = new Map(sel.snapshot.map((r) => [r.playerId, r.score]));
  const wanted: { playerId: string; conference: Conf; starter: boolean }[] = [
    ...sel.selected.filter((s) => avail.get(s.playerId)?.available !== false).map((s) => ({ playerId: s.playerId, conference: s.conference, starter: s.role === 'STARTER' })),
    ...(rec.replacements ?? []).map((r) => ({ playerId: r.replacementPlayerId, conference: r.conference, starter: false })),
  ];
  const excluded: EventRosters['excluded'] = [];
  const teamOf = new Map<string, string>();
  for (const w of wanted) {
    const slot = save.db.select({ t: rosterSlot.teamId }).from(rosterSlot).where(eq(rosterSlot.playerId, w.playerId)).get();
    const status = save.db.select({ s: player.injuryStatus }).from(player).where(eq(player.personId, w.playerId)).get()?.s ?? '';
    if (!slot) { excluded.push({ playerId: w.playerId, conference: w.conference, reason: 'No longer on a League roster at the lock.' }); continue; }
    if (unavailableStatus(status)) { excluded.push({ playerId: w.playerId, conference: w.conference, reason: `Listed ${status} at the lock.` }); continue; }
    teamOf.set(w.playerId, slot.t);
  }
  const ctx = loadSnapshotContext(save, date);
  const views = new Map<string, PlayerSimView>();
  for (const v of playerSimViews(save, [...teamOf.keys()], ctx, 100)) views.set(v.playerId, v);
  const rosters: Record<Conf, EventPlayer[]> = { EAST: [], WEST: [] };
  for (const conf of ['EAST', 'WEST'] as const) {
    const list = wanted.filter((w) => w.conference === conf && views.has(w.playerId))
      .sort((a, b) => Number(b.starter) - Number(a.starter) || (score.get(b.playerId) ?? 0) - (score.get(a.playerId) ?? 0) || a.playerId.localeCompare(b.playerId));
    // Five starters: the voted starters still available, then the best-scoring others.
    rosters[conf] = list.map((w, i) => { const v = views.get(w.playerId)!;
      return { playerId: w.playerId, name: v.name, teamId: teamOf.get(w.playerId)!, conference: conf, starter: i < 5, view: { ...v, attrs: [...v.attrs], freshness: 100, available: true } }; });
  }
  const seed = deriveSeed(save.db.select({ s: saveMeta.saveSeed }).from(saveMeta).get()!.s, 'all-star-game', rec.season);
  return { frozenOn: date, rulesVersion: GAME_RULES.version, engineVersion: GAME_ENGINE_VERSION, seed, home: rec.season % 2 === 0 ? 'WEST' : 'EAST', rosters, excluded };
}

const SHOWCASE_TEAMS = { EAST: 'Eastern Conference All-Stars', WEST: 'Western Conference All-Stars' } as const;
type ExhibitionRosters = Pick<EventRosters, 'engineVersion' | 'seed' | 'home' | 'rosters'>;

function teamSnapshot(conf: Conf, name: string, roster: EventPlayer[]): TeamSnapshot {
  const bench = roster.filter((p) => !p.starter);
  const benchMinutes = 240 - GAME_RULES.starterMinutes * Math.min(5, roster.length);
  const each = bench.length ? Math.floor(benchMinutes / bench.length) : 0;
  const extra = bench.length ? benchMinutes - each * bench.length : 0;
  return {
    id: conf, name,
    players: roster.map((p) => ({ ...p.view, attrs: Int16Array.from(p.view.attrs) })),
    rotation: { players: roster.map((p, i) => ({ playerId: p.playerId, starter: p.starter, targetMinutes: p.starter ? GAME_RULES.starterMinutes : each + (i - 5 < extra ? 1 : 0) })) },
    tactics: engineTactics({ ...DEFAULT_TACTICS }),
  };
}

/** The one game input for this season (deterministic from the frozen rosters). */
export function allStarGameInput(season: number, r: ExhibitionRosters, eventId = 'all-star'): GameSimInput {
  const away: Conf = r.home === 'WEST' ? 'EAST' : 'WEST';
  const names = eventId === 'rising-stars' ? RISING_STARS_TEAMS : SHOWCASE_TEAMS;
  return { gameId: `${eventId}:${season}`, engineVersion: r.engineVersion, gameSeed: r.seed,
    home: teamSnapshot(r.home, names[r.home], r.rosters[r.home]), away: teamSnapshot(away, names[away], r.rosters[away]), env: { homeCourtAdvantage: GAME_RULES.homeCourtAdvantage } };
}

function simulateExhibition(season: number, r: ExhibitionRosters, eventId?: string): GameResult {
  return simulateGame(allStarGameInput(season, r, eventId), { sink: 'stats', seed: r.seed });
}

function summarizeExhibition(r: ExhibitionRosters, res: GameResult, date: IsoDate, via: AllStarGame['via']): { game: AllStarGame; participation: Participation } {
  const confOf = new Map(([...r.rosters.EAST, ...r.rosters.WEST]).map((p) => [p.playerId, p.conference]));
  const score: Record<Conf, number> = { EAST: 0, WEST: 0 };
  score[r.home] = res.box.homeScore; score[r.home === 'WEST' ? 'EAST' : 'WEST'] = res.box.awayScore;
  const winner: Conf = score.WEST > score.EAST ? 'WEST' : 'EAST';
  const logs = res.playerLogs.map((l) => ({ l, conf: confOf.get(l.playerId)!, reb: l.orb + l.drb }));
  const best = logs.filter((x) => x.conf === winner).sort((a, b) => (b.l.pts + b.reb + b.l.ast) - (a.l.pts + a.reb + a.l.ast) || b.l.pts - a.l.pts || a.l.playerId.localeCompare(b.l.playerId))[0];
  const players: Participation['players'] = logs.map(({ l, conf, reb }) => ({ playerId: l.playerId, conference: conf, status: l.courtTimeDs > 0 ? 'PLAYED' as const : 'DID_NOT_PLAY' as const,
    minutes: Math.round(l.courtTimeDs / 60) / 10, pts: l.pts, reb, ast: l.ast, reason: l.courtTimeDs > 0 ? null : 'Coach decision.' }));
  return { game: { playedOn: date, via, engineVersion: r.engineVersion, seed: r.seed, home: r.home, score, periods: res.periods, winner,
    mvp: best ? { playerId: best.l.playerId, name: best.l.name, conference: winner, pts: best.l.pts, reb: best.reb, ast: best.l.ast } : null }, participation: { players } };
}

export function simulateRisingStars(season: number, r: ExhibitionRosters, date: IsoDate) {
  return summarizeExhibition(r, simulateExhibition(season, r, 'rising-stars'), date, 'SIM');
}

/**
 * The single result commit guard for every path (calendar, Sim, live): inside the caller's transaction, it writes the
 * season's result only if none exists and the frozen rosters (seed) the result was built from are still the saved ones.
 */
export function commitAllStarResult(save: SaveHandle, season: number, res: GameResult, via: AllStarGame['via'], frozenSeed: number, commands = 0): { ok: true } | { ok: false; reason: string } {
  if (!save.sqlite.inTransaction) throw new Error('The All-Star result is saved only inside a write transaction');
  const rec = seasonAllStar(save, season);
  const ev = eventOf(save, season);
  if (!rec?.eventRosters || !ev) return { ok: false, reason: 'No All-Star rosters were saved for this season.' };
  if (rec.game) return { ok: false, reason: 'The All-Star Game has already been played.' };
  if (rec.eventRosters.seed !== frozenSeed) return { ok: false, reason: 'The All-Star rosters changed since this game started; nothing was saved.' };
  const out = summarizeExhibition(rec.eventRosters, res, ev.game, via);
  const players = out.participation.players;
  for (const x of rec.eventRosters.excluded) players.push({ playerId: x.playerId, conference: x.conference, status: 'UNAVAILABLE', minutes: 0, pts: 0, reb: 0, ast: 0, reason: x.reason });
  for (const a of rec.availability?.players ?? []) if (!a.available) {
    const conf = rec.selection?.status === 'SELECTED' ? rec.selection.selected.find((s) => s.playerId === a.playerId)?.conference : undefined;
    if (conf) players.push({ playerId: a.playerId, conference: conf, status: 'UNAVAILABLE', minutes: 0, pts: 0, reb: 0, ast: 0, reason: a.reason });
  }
  // The final result is stored apart, and any pending live progress is cleared by the same write.
  putSeasonAllStar(save, { ...rec, game: { ...out.game, ...(via === 'LIVE' ? { commands } : {}) }, participation: out.participation, liveProgress: null });
  return { ok: true };
}

export const newAllStarSession = (season: number, rosters: EventRosters) =>
  new LiveGameSession({ ...allStarGameInput(season, rosters), commandLog: [] }, { seed: rosters.seed, sink: 'full' });

/** Deterministic rebuild: replay the saved op log on the frozen input. */
export function replayAllStarSession(season: number, rosters: EventRosters, ops: LiveProgress['ops']): LiveGameSession {
  const session = newAllStarSession(season, rosters);
  for (const op of ops) {
    if (typeof op === 'number') for (let i = 0; i < op && !session.isGameOver(); i++) session.stepToNextDeadBall();
    else session.applyCommand({ ...(op as LiveCommandInput), source: 'USER' });
  }
  return session;
}

function play(save: SaveHandle, season: number, via: 'CALENDAR' | 'SIM'): boolean {
  const rec = seasonAllStar(save, season), r = rec?.eventRosters;
  if (!r || r.rosters.EAST.length < 5 || r.rosters.WEST.length < 5) return false;
  // Game day with an unfinished live game: replay its saved steps and coach commands, finish it, and save it as LIVE.
  if (via === 'CALENDAR' && rec.liveProgress && rec.liveProgress.seed === r.seed) {
    const session = replayAllStarSession(season, r, rec.liveProgress.ops);
    const commands = rec.liveProgress.ops.filter((o) => typeof o !== 'number').length;
    return commitAllStarResult(save, season, session.simulateToEnd(), 'LIVE', r.seed, commands).ok;
  }
  return commitAllStarResult(save, season, simulateExhibition(season, r), via, r.seed).ok;
}

/** Daily (after processAllStar): freeze rosters once the lock is recorded; play on game day if not already played. */
export function processAllStarGame(save: SaveHandle, date: IsoDate): void {
  const events = Object.values(((readNamespace(save, 'allStar') as { events?: Record<string, AllStarEvent> } | undefined)?.events) ?? {});
  const ev = events.find((e) => e.game === date);
  // Only inside the active window (lock day through game day): an expired 3A-only season never freezes later rosters.
  const lockEv = events.find((e) => { if (date < lockDate(e) || date > e.game) return false; const rec = seasonAllStar(save, e.season); return rec?.availability && !rec.eventRosters; });
  if (lockEv) {
    const rec = seasonAllStar(save, lockEv.season)!;
    const frozen = freeze(save, rec, date);
    if (frozen) putSeasonAllStar(save, { ...rec, eventRosters: frozen });
  }
  if (ev && !seasonAllStar(save, ev.season)?.game) play(save, ev.season, 'CALENDAR');
}

/** POST /api/all-star/sim: the explicit Sim, during the weekend up to game day. Same seeded game as the calendar. */
export function simAllStarGame(save: SaveHandle, season: number, today: IsoDate): { ok: true } | { ok: false; reason: string } {
  const ev = eventOf(save, season);
  const rec = seasonAllStar(save, season);
  if (!ev || !rec?.eventRosters) return { ok: false, reason: 'No All-Star rosters were saved for this season, so the game cannot be played.' };
  if (rec.game) return { ok: false, reason: 'The All-Star Game has already been played.' };
  if (rec.liveProgress) return { ok: false, reason: 'A live All-Star Game is in progress; finish or abandon it first.' };
  if (today > ev.game) return { ok: false, reason: 'All-Star Weekend is over.' };
  return save.sqlite.transaction(() => play(save, season, 'SIM') ? { ok: true as const } : { ok: false as const, reason: 'The rosters are too short to play.' }).immediate();
}
