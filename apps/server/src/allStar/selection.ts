import { addDays, deriveSeed, Rng, type IsoDate } from '@nba/core';
import { award, game, inboxMessage, injury, player, playerGameLog, rosterSlot, saveMeta, team, type SaveHandle } from '@nba/schema';
import { and, eq, inArray, lte } from 'drizzle-orm';
import { personNames } from '../roster/hardshipAlerts.js';
import { savedMetaColumns } from '../save/settingsMemo.js';
import { readNamespace, writeNamespace } from '../save/namespaceStore.js';
import { allStarView, RISING_STARS_TEAMS, weekendSimOpen, type AllStarEvent } from './event.js';
import type { AllStarGame, EventRosters, LiveProgress, Participation } from './game.js';
import type { WeekendResults } from './weekend.js';

/**
 * All-Star 3A slice 3: selections, roster availability and replacements, stored separately per season.
 * Rules are a versioned CourtVision convention (no official 2027 selection format was found):
 * - Selection day: 21 days before the game, from a saved snapshot of final regular-season game logs dated before it.
 * - Eligible: standard roster players with at least 10 games and half their team's games.
 * - Score: per-game production weighted by team win share, plus a small seeded draw (save seed, season, player).
 * - Per conference: starters 2 guards + 3 frontcourt; reserves 2 guards + 3 frontcourt + 2 wild cards.
 * - Roster lock: two days before the weekend (visible from the Sim to All-Star stop). A selected player injured through the game is unavailable and is
 *   replaced by the best-scoring available non-selected player of his conference from the SAVED snapshot.
 * Honors: every original selection keeps its ALL_STAR honor (starters also ALL_STAR_STARTER); a replacement
 * earns ALL_STAR under this policy. Honors use stable ids and are written once. A save whose event was first
 * saved after selection day records SKIPPED_NO_EVIDENCE and grants nothing. Participation belongs to 3B.
 */
export const SELECTION_RULES = {
  version: 'COURTVISION_ALL_STAR_SELECTION_V1', selectionDaysBeforeGame: 21, minGames: 10, minShareOfTeamGames: 0.5,
  starters: { G: 2, FC: 3 }, reserves: { G: 2, FC: 3, WILD: 2 }, noiseSd: 0.6,
  replacementPolicy: 'Replacements are named All-Stars and earn the selection; the replaced player keeps his original selection.',
} as const;

type Group = 'G' | 'FC';
export interface SnapshotRow { playerId: string; teamId: string; conference: 'EAST' | 'WEST'; group: Group; gp: number; mpg: number; ppg: number; rpg: number; apg: number; score: number }
export interface Selected { playerId: string; conference: 'EAST' | 'WEST'; role: 'STARTER' | 'RESERVE'; slot: Group | 'WILD' }
export interface SeasonAllStar {
  season: number; rulesVersion: string;
  selection: { status: 'SELECTED'; date: IsoDate; snapshot: SnapshotRow[]; selected: Selected[] } | { status: 'SKIPPED_NO_EVIDENCE'; date: IsoDate; reason: string } | null;
  availability: { date: IsoDate; players: { playerId: string; available: boolean; reason: string | null }[] } | null;
  replacements: { date: IsoDate; replacedPlayerId: string; replacementPlayerId: string; conference: 'EAST' | 'WEST'; reason: string }[] | null;
  eventRosters?: EventRosters | null;
  liveProgress?: LiveProgress | null;
  game?: AllStarGame | null;
  weekend?: WeekendResults;
  participation: Participation | null;
}
type Ns = { events?: Record<string, AllStarEvent>; seasons?: Record<string, SeasonAllStar> };

export const selectionDate = (ev: AllStarEvent) => addDays(ev.game, -SELECTION_RULES.selectionDaysBeforeGame);
/** Processed while that day is played, so the result is visible when Sim to All-Star stops (weekend start − 1). */
export const lockDate = (ev: AllStarEvent) => addDays(ev.weekendStart, -2);
export function seasonAllStar(save: SaveHandle, season: number): SeasonAllStar | null {
  return ((readNamespace(save, 'allStar') as Ns | undefined)?.seasons?.[String(season)]) ?? null;
}
export const putSeasonAllStar = (save: SaveHandle, r: SeasonAllStar) =>
  writeNamespace(save, 'allStar', { ...((readNamespace(save, 'allStar') ?? {}) as Ns), seasons: { ...(((readNamespace(save, 'allStar') ?? {}) as Ns).seasons ?? {}), [String(r.season)]: r } });
export const emptySeasonAllStar = (season: number): SeasonAllStar => ({ season, rulesVersion: SELECTION_RULES.version, selection: null, availability: null, replacements: null, participation: null });

/** Pure: the conference rosters from a snapshot (sorted by score, ties by id). */
export function pickRosters(snapshot: SnapshotRow[]): Selected[] {
  const out: Selected[] = [];
  for (const conf of ['EAST', 'WEST'] as const) {
    const pool = snapshot.filter((r) => r.conference === conf).sort((a, b) => b.score - a.score || a.playerId.localeCompare(b.playerId));
    const taken = new Set<string>();
    const take = (role: Selected['role'], slot: Selected['slot'], n: number) => {
      for (const r of pool) { if (n <= 0) break; if (taken.has(r.playerId) || (slot !== 'WILD' && r.group !== slot)) continue; taken.add(r.playerId); out.push({ playerId: r.playerId, conference: conf, role, slot }); n--; }
    };
    take('STARTER', 'G', SELECTION_RULES.starters.G); take('STARTER', 'FC', SELECTION_RULES.starters.FC);
    take('RESERVE', 'G', SELECTION_RULES.reserves.G); take('RESERVE', 'FC', SELECTION_RULES.reserves.FC); take('RESERVE', 'WILD', SELECTION_RULES.reserves.WILD);
  }
  return out;
}

function snapshot(save: SaveHandle, season: number, through: IsoDate): SnapshotRow[] {
  const seed = save.db.select({ s: saveMeta.saveSeed }).from(saveMeta).get()!.s;
  const conf = new Map(save.db.select({ id: team.id, c: team.conference }).from(team).all().map((t) => [t.id, t.c as 'EAST' | 'WEST']));
  const finals = save.db.select().from(game).where(and(eq(game.season, season), eq(game.seasonType, 'REGULAR_SEASON'), eq(game.status, 'FINAL'), lte(game.date, through))).all();
  const teamGp = new Map<string, { gp: number; w: number }>();
  for (const g of finals) for (const [t, won] of [[g.homeTeamId, (g.homeScore ?? 0) > (g.awayScore ?? 0)], [g.awayTeamId, (g.awayScore ?? 0) > (g.homeScore ?? 0)]] as const) {
    const r = teamGp.get(t) ?? { gp: 0, w: 0 }; r.gp++; if (won) r.w++; teamGp.set(t, r);
  }
  const slots = new Map(save.db.select({ p: rosterSlot.playerId, t: rosterSlot.teamId }).from(rosterSlot).where(eq(rosterSlot.slotType, 'STANDARD')).all().map((r) => [r.p, r.t]));
  const pos = new Map(save.db.select({ id: player.personId, p: player.positions }).from(player).where(inArray(player.personId, [...slots.keys()])).all().map((r) => [r.id, r.p]));
  const agg = new Map<string, { gp: number; sec: number; pts: number; reb: number; ast: number; stocks: number; tov: number }>();
  const ids = finals.map((g) => g.id);
  for (let i = 0; i < ids.length; i += 500) for (const r of save.db.select().from(playerGameLog).where(inArray(playerGameLog.gameId, ids.slice(i, i + 500))).all()) {
    if (r.secondsPlayedDs <= 0) continue;
    const a = agg.get(r.playerId) ?? { gp: 0, sec: 0, pts: 0, reb: 0, ast: 0, stocks: 0, tov: 0 };
    a.gp += 1; a.sec += r.secondsPlayedDs; a.pts += r.pts; a.reb += r.orb + r.drb; a.ast += r.ast; a.stocks += r.stl + r.blk; a.tov += r.tov; agg.set(r.playerId, a);
  }
  const rows: SnapshotRow[] = [];
  for (const [pid, teamId] of [...slots].sort((a, b) => a[0].localeCompare(b[0]))) {
    const a = agg.get(pid), t = teamGp.get(teamId), c = conf.get(teamId);
    if (!a || !t || !c || a.gp < SELECTION_RULES.minGames || a.gp < t.gp * SELECTION_RULES.minShareOfTeamGames) continue;
    const per = (x: number) => x / a.gp;
    const production = per(a.pts) + 1.2 * per(a.reb) + 1.5 * per(a.ast) + 2 * per(a.stocks) - per(a.tov);
    const noise = new Rng(deriveSeed(seed, 'all-star-selection', season, pid)).nextNormal(0, SELECTION_RULES.noiseSd);
    const score = Math.round((production * (0.85 + 0.3 * (t.gp ? t.w / t.gp : 0.5)) + noise) * 1000) / 1000;
    const first = (pos.get(pid) ?? [])[0];
    rows.push({ playerId: pid, teamId, conference: c, group: first === 'PG' || first === 'SG' ? 'G' : 'FC', gp: a.gp, mpg: Math.round(a.sec / 600 / a.gp * 10) / 10,
      ppg: Math.round(per(a.pts) * 10) / 10, rpg: Math.round(per(a.reb) * 10) / 10, apg: Math.round(per(a.ast) * 10) / 10, score });
  }
  return rows;
}

function honor(save: SaveHandle, season: number, s: Selected | { playerId: string; role: 'REPLACEMENT' }, teamId: string | null) {
  save.db.insert(award).values({ id: `all-star-${season}-${s.playerId}`, season, type: 'ALL_STAR', rank: null, personId: s.playerId, teamId, votePoints: null, firstPlaceVotes: null, shareOfMax: null }).onConflictDoNothing().run();
  if (s.role === 'STARTER') save.db.insert(award).values({ id: `all-star-starter-${season}-${s.playerId}`, season, type: 'ALL_STAR_STARTER', rank: null, personId: s.playerId, teamId, votePoints: null, firstPlaceVotes: null, shareOfMax: null }).onConflictDoNothing().run();
}
const unavailableAt = (save: SaveHandle, playerId: string, date: IsoDate, game: IsoDate) =>
  save.db.select().from(injury).where(and(eq(injury.playerId, playerId), lte(injury.dateOccurred, date))).all()
    .find((i) => (i.actualReturn === null || i.actualReturn > date) && (i.expectedReturn === null || i.expectedReturn > game)) ?? null;

/** At the lock a replacement must still hold a STANDARD slot on a team in the conference being filled (snapshot only ranks). */
function standardTeamIn(save: SaveHandle, playerId: string, conf: 'EAST' | 'WEST'): string | null {
  const r = save.db.select({ t: rosterSlot.teamId, c: team.conference }).from(rosterSlot).innerJoin(team, eq(team.id, rosterSlot.teamId))
    .where(and(eq(rosterSlot.playerId, playerId), eq(rosterSlot.slotType, 'STANDARD'))).get();
  return r && r.c === conf ? r.t : null;
}

/** Daily (inside the day's transaction): selection on selection day, availability + replacements at the lock. Idempotent. */
export function processAllStar(save: SaveHandle, date: IsoDate): void {
  const events = Object.values(((readNamespace(save, 'allStar') as Ns | undefined)?.events) ?? {});
  const ev = events.find((e) => date >= selectionDate(e) && date <= e.game);
  if (!ev) return;
  const season = ev.season;
  const rec = seasonAllStar(save, season) ?? emptySeasonAllStar(season);
  const userTeam = savedMetaColumns(save).userTeamId;
  if (!rec.selection) {
    if (ev.createdOn > selectionDate(ev)) {
      putSeasonAllStar(save, { ...rec, selection: { status: 'SKIPPED_NO_EVIDENCE', date, reason: `This save's All-Star event was first saved on ${ev.createdOn}, after selection day ${selectionDate(ev)}; no selection snapshot exists, so no honors are granted.` } });
      return;
    }
    const snap = snapshot(save, season, addDays(date, -1));
    const selected = pickRosters(snap);
    const teamOf = new Map(snap.map((r) => [r.playerId, r.teamId]));
    for (const s of selected) honor(save, season, s, teamOf.get(s.playerId) ?? null);
    putSeasonAllStar(save, { ...rec, selection: { status: 'SELECTED', date, snapshot: snap, selected } });
    const names = personNames(save, selected.map((s) => s.playerId));
    const line = (conf: 'EAST' | 'WEST', role: Selected['role']) => selected.filter((s) => s.conference === conf && s.role === role).map((s) => `${names.get(s.playerId) ?? s.playerId} (${teamOf.get(s.playerId)})`).join(', ');
    const mine = selected.filter((s) => teamOf.get(s.playerId) === userTeam).map((s) => names.get(s.playerId) ?? s.playerId);
    save.db.insert(inboxMessage).values({ id: `all-star-selections-${season}`, date, category: 'LEAGUE', from: 'League office', fromPersonId: null,
      subject: `All-Star selections announced${mine.length ? `: ${mine.join(', ')}` : ''}`,
      body: `CourtVision format (${SELECTION_RULES.version}).\nEast starters: ${line('EAST', 'STARTER')}.\nEast reserves: ${line('EAST', 'RESERVE')}.\nWest starters: ${line('WEST', 'STARTER')}.\nWest reserves: ${line('WEST', 'RESERVE')}.`,
      actions: [], read: false, resolved: false }).onConflictDoNothing().run();
    return;
  }
  if (rec.selection.status !== 'SELECTED' || rec.availability || date < lockDate(ev)) return;
  const sel = rec.selection;
  const players = sel.selected.map((s) => { const i = unavailableAt(save, s.playerId, date, ev.game); return { playerId: s.playerId, available: !i, reason: i ? `Injured (${i.bodyPart}), expected back ${i.expectedReturn}.` : null }; });
  const out: NonNullable<SeasonAllStar['replacements']> = [];
  const chosen = new Set(sel.selected.map((s) => s.playerId));
  for (const p of players.filter((x) => !x.available)) {
    const conf = sel.selected.find((s) => s.playerId === p.playerId)!.conference;
    const next = sel.snapshot.filter((r) => r.conference === conf && !chosen.has(r.playerId)).sort((a, b) => b.score - a.score || a.playerId.localeCompare(b.playerId))
      .find((r) => standardTeamIn(save, r.playerId, conf) !== null && !unavailableAt(save, r.playerId, date, ev.game));
    if (!next) continue;
    chosen.add(next.playerId);
    out.push({ date, replacedPlayerId: p.playerId, replacementPlayerId: next.playerId, conference: conf, reason: p.reason! });
    honor(save, season, { playerId: next.playerId, role: 'REPLACEMENT' }, standardTeamIn(save, next.playerId, conf));
  }
  putSeasonAllStar(save, { ...rec, availability: { date, players }, replacements: out });
  if (out.length) {
    const names = personNames(save, out.flatMap((r) => [r.replacedPlayerId, r.replacementPlayerId]));
    save.db.insert(inboxMessage).values({ id: `all-star-replacements-${season}`, date, category: 'LEAGUE', from: 'League office', fromPersonId: null,
      subject: `All-Star replacements named (${out.length})`,
      body: out.map((r) => `${names.get(r.replacementPlayerId) ?? r.replacementPlayerId} replaces ${names.get(r.replacedPlayerId) ?? r.replacedPlayerId} (${r.conference === 'EAST' ? 'East' : 'West'}): ${r.reason}`).join('\n') + `\n${SELECTION_RULES.replacementPolicy}`,
      actions: [], read: false, resolved: false }).onConflictDoNothing().run();
  }
}

/** Read model for /api/all-star: the dated event plus whatever selection evidence the season has saved. */
export function allStarPage(save: SaveHandle, season: number, today: IsoDate) {
  const rec = seasonAllStar(save, season);
  const base = allStarPageBase(save, season, today, rec);
  return { ...base, showcase: showcaseView(save, rec, today), season, history: allStarHistory(save),
    weekend: { canSim: base.available && weekendSimOpen(base.event, today), results: rec?.weekend ?? {}, risingStarsTeams: RISING_STARS_TEAMS } };
}

function showcaseView(save: SaveHandle, rec: SeasonAllStar | null, today: IsoDate) {
  const ev = rec && allStarView(save, rec.season, today);
  if (!rec?.eventRosters || !ev?.available) return null;
  const r = rec.eventRosters;
  const roster = (c: 'EAST' | 'WEST') => r.rosters[c].map((p) => ({ playerId: p.playerId, name: p.name, teamId: p.teamId, starter: p.starter }));
  return { rulesVersion: r.rulesVersion, frozenOn: r.frozenOn, home: r.home, rosters: { EAST: roster('EAST'), WEST: roster('WEST') }, game: rec.game ?? null,
    participation: rec.participation, canSim: !rec.game && today <= ev.event.game,
    // Live: which side the user coaches (saved progress wins), and whether a game is in progress to resume.
    coach: rec.liveProgress?.coach ?? userConference(save), liveInProgress: !!rec.liveProgress && !rec.game };
}

function allStarPageBase(save: SaveHandle, season: number, today: IsoDate, rec: SeasonAllStar | null) {
  const view = allStarView(save, season, today);
  if (view.available && !rec?.selection && today > selectionDate(view.event)) {
    // Read only: a save first opened after selection day (even after the whole window) never had a snapshot to select from.
    return { ...view, rules: SELECTION_RULES, selections: { status: 'SKIPPED_NO_EVIDENCE' as const, date: selectionDate(view.event), players: [], replacements: [],
      reason: `No All-Star selection evidence was saved for this season (selection day ${selectionDate(view.event)} passed before this save recorded it), so no selections or honors are shown.` } };
  }
  if (!view.available || !rec?.selection) return { ...view, selections: null, rules: SELECTION_RULES };
  if (rec.selection.status !== 'SELECTED') return { ...view, selections: { status: rec.selection.status, date: rec.selection.date, reason: rec.selection.reason, players: [], replacements: [] }, rules: SELECTION_RULES };
  const snap = new Map(rec.selection.snapshot.map((r) => [r.playerId, r]));
  const reps = rec.replacements ?? [];
  const names = personNames(save, [...rec.selection.selected.map((s) => s.playerId), ...reps.map((r) => r.replacementPlayerId)]);
  const row = (id: string) => { const r = snap.get(id); return { playerId: id, name: names.get(id) ?? id, teamId: r?.teamId ?? null, ppg: r?.ppg ?? null, rpg: r?.rpg ?? null, apg: r?.apg ?? null }; };
  return { ...view, rules: SELECTION_RULES, selections: {
    status: 'SELECTED' as const, date: rec.selection.date, reason: null, lockedOn: rec.availability?.date ?? null,
    players: rec.selection.selected.map((s) => { const a = rec.availability?.players.find((p) => p.playerId === s.playerId);
      return { ...row(s.playerId), conference: s.conference, role: s.role, slot: s.slot, available: a ? a.available : null, unavailableReason: a?.reason ?? null,
        replacedBy: reps.find((r) => r.replacedPlayerId === s.playerId)?.replacementPlayerId ?? null }; }),
    replacements: reps.map((r) => ({ ...row(r.replacementPlayerId), conference: r.conference, replaces: r.replacedPlayerId, reason: r.reason })),
  } };
}

/** Every saved season, newest first: the dated event plus its saved result/MVP (kept across rollover). */
export function allStarHistory(save: SaveHandle) {
  const ns = (readNamespace(save, 'allStar') as Ns | undefined) ?? {};
  return Object.values(ns.events ?? {}).sort((a, b) => b.season - a.season).map((e) => {
    const rec = ns.seasons?.[String(e.season)];
    const g = rec?.game ?? null;
    const mvp = g?.mvp ? { playerId: g.mvp.playerId, name: g.mvp.name, conference: g.mvp.conference } : null;
    const rising = rec?.weekend?.['rising-stars']?.game;
    return { season: e.season, game: e.game, host: e.host, result: g ? { winner: g.winner, score: g.score, mvp } : null,
      weekendWinners: { risingStars: rising ? RISING_STARS_TEAMS[rising.winner] : null,
        threePoint: rec?.weekend?.['three-point-contest']?.winner ?? null, dunk: rec?.weekend?.['dunk-contest']?.winner ?? null } };
  });
}

function userConference(save: SaveHandle): 'EAST' | 'WEST' {
  const id = savedMetaColumns(save).userTeamId;
  const c = id ? save.db.select({ c: team.conference }).from(team).where(eq(team.id, id)).get()?.c : undefined;
  return c === 'EAST' ? 'EAST' : 'WEST';
}
