import { readNamespace } from '../save/namespaceStore.js';
import { saveMeta, type SaveHandle } from '@nba/schema';
import { savedPublicStats } from '../save/publicStats.js';

/**
 * AWARD_MODEL_V2 (user-approved realism rework, 2026-11-18). ONE scoring model shared by the live award ladders
 * (`awardRace.ts`), the season-end vote (`seasonAwards.ts`), the extra awards (`extraAwards.ts`) and the team
 * honors (`teamHonors.ts`), so the ladder always previews the real vote minus voter noise and fatigue.
 *
 * Each award score is a weighted sum of components. Every component is a z-score over that award's
 * QUALIFIED pool × 10 × its weight, so parts add up to the score and are comparable across awards:
 *  - DPOY  40% defensive impact (team DRtg without him − with him, per 100, shrunk by on-court sample)
 *          35% defensive events ((STL + BLK + 0.25·DRB) per 36, scaled by min(1, MPG/30))
 *          25% defensive reputation (rim protection, interior D, lateral quickness, perimeter contest
 *              + a small bonus for DPOY / All-Defense honors in the previous three seasons)
 *  - MVP   55% production (Game Score per game), 30% team win %, 15% on/off net rating impact
 *  - ROY   70% production, 15% minutes per game, 15% team win %
 *  - SMOY  75% production, 25% team win % (more bench games than starts)
 *  - MIP   55% rise in Game Score per game, 20% rise in minutes, 25% current production (prior baseline
 *          40+ games); a prior All-League selection takes a reputation penalty (voters reward breakouts)
 *  - CLUTCH 70% clutch points, 30% team win %
 * Qualified pools (ladder and vote): ≥50% of team games played, and MPG ≥ 24 (MVP/DPOY/CLUTCH),
 * ≥ 15 (ROY/SMOY), ≥ 20 (MIP). The 65-game rule is applied by the callers (pace on the ladder, CBA
 * eligibility at the vote). Pure function of saved logs, attributes and prior honors: deterministic on replay.
 */
export const AWARD_MODEL = 'AWARD_MODEL_V2';
export type ModelAward = 'MVP' | 'DPOY' | 'ROY' | 'SMOY' | 'MIP' | 'CLUTCH';
export const MODEL_AWARDS: readonly ModelAward[] = ['MVP', 'DPOY', 'ROY', 'SMOY', 'MIP', 'CLUTCH'];

export const AWARD_MODEL_WEIGHTS = Object.freeze({
  DPOY: { impact: 0.40, events: 0.35, reputation: 0.25 },
  MVP: { production: 0.55, team: 0.30, impact: 0.15 },
  ROY: { production: 0.70, minutes: 0.15, team: 0.15 },
  SMOY: { production: 0.75, team: 0.25 },
  MIP: { rise: 0.55, minutes: 0.20, level: 0.25 },
  CLUTCH: { clutch: 0.70, team: 0.30 },
});
const MIN_MPG: Record<ModelAward, number> = { MVP: 24, DPOY: 24, CLUTCH: 24, ROY: 15, SMOY: 15, MIP: 20 };
const MIN_SHARE = 0.5;
/** On/off shrinkage: impact × onPoss / (onPoss + K). A full-time starter keeps ~70% of his raw on/off. */
const IMPACT_SHRINK_POSS = 2000;
const EVENTS_FULL_MPG = 30;
const DEF_ATTRS = ['rimProtection', 'interiorDefense', 'lateralQuickness', 'perimeterContest'] as const;
const PRIOR_DPOY_BONUS = 4, PRIOR_ALL_DEF_BONUS = 1.5, PRIOR_HONOR_CAP = 6, MIP_ALL_NBA_PENALTY = 10;
const FULL_DS = 12000, NEAR_DS = 9000;
/** On/off is the noisiest input in a single season: its z-score is capped so one lineup quirk cannot win DPOY alone. */
const IMPACT_Z_CAP = 1.5;

export interface AwardLog {
  player_id: string; team_id: string; game_id: string; date: string; seconds_played_ds: number; game_score: number | null;
  stl: number; blk: number; drb: number; on_court_opp_poss: number; on_court_pts_against: number;
  on_court_poss?: number | null; on_court_pts_for?: number | null;
  started: number; clutch: number | null; rookie: number;
}
export interface AwardGame { home_team_id: string; away_team_id: string; home_score: number; away_score: number; date: string }
export interface AwardContext {
  /** Defensive attribute average per player (0–100 scale). */
  defense: ReadonlyMap<string, number>;
  /** Prior-season Game Score baseline (MIP) and minutes per game when known. */
  prior: ReadonlyMap<string, number>;
  priorMpg?: ReadonlyMap<string, number>;
  /** Honors in the previous three seasons. */
  honors: ReadonlyMap<string, { dpoy: number; allDef: number; allNba: number }>;
}
export interface Component { label: string; value: number; detail: string }
export interface ScoredPlayer {
  playerId: string; teamId: string; score: number; components: Component[];
  played: number; counted: number; teamGames: number; mpg: number; qualified: boolean;
}

interface Agg {
  playerId: string; teamId: string; played: number; counted: number; ds: number; gs: number; starts: number; rookie: boolean;
  stl: number; blk: number; drb: number; onOppPoss: number; onPtsAgainst: number; onPoss: number; onPtsFor: number; clutch: number;
  teamGames: number; teamWins: number;
}

const r1 = (n: number) => n.toFixed(1);

function aggregate(logs: readonly AwardLog[], games: readonly AwardGame[], asOf: string) {
  const teams = new Map<string, { w: number; g: number }>();
  for (const g of games) if (g.date <= asOf) for (const [id, win] of [[g.home_team_id, g.home_score > g.away_score], [g.away_team_id, g.away_score > g.home_score]] as const) {
    const t = teams.get(id) ?? { w: 0, g: 0 }; t.g++; t.w += Number(win); teams.set(id, t);
  }
  // Team totals: every possession has five defenders (and five offensive players) on the floor.
  const teamDef = new Map<string, { poss: number; pts: number; offPoss: number; offPts: number }>();
  const byPlayer = new Map<string, AwardLog[]>();
  for (const l of logs) {
    if (l.date > asOf) continue;
    const t = teamDef.get(l.team_id) ?? { poss: 0, pts: 0, offPoss: 0, offPts: 0 };
    t.poss += l.on_court_opp_poss / 5; t.pts += l.on_court_pts_against / 5;
    t.offPoss += (l.on_court_poss ?? 0) / 5; t.offPts += (l.on_court_pts_for ?? 0) / 5;
    teamDef.set(l.team_id, t);
    (byPlayer.get(l.player_id) ?? byPlayer.set(l.player_id, []).get(l.player_id)!).push(l);
  }
  const out: Agg[] = [];
  for (const [playerId, rows] of byPlayer) {
    const played = rows.filter((l) => l.seconds_played_ds > 0);
    if (!played.length) continue;
    const minutes = new Map<string, number>();
    for (const l of rows) minutes.set(l.team_id, (minutes.get(l.team_id) ?? 0) + l.seconds_played_ds);
    const teamId = [...minutes].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];
    const own = rows.filter((l) => l.team_id === teamId);
    const sum = (xs: AwardLog[], f: (l: AwardLog) => number) => xs.reduce((n, l) => n + f(l), 0);
    const team = teams.get(teamId) ?? { w: 0, g: 0 };
    out.push({
      playerId, teamId, played: played.length, ds: sum(rows, (l) => l.seconds_played_ds), rookie: rows.some((l) => l.rookie),
      counted: rows.filter((l) => l.seconds_played_ds >= FULL_DS).length + Math.min(2, rows.filter((l) => l.seconds_played_ds >= NEAR_DS && l.seconds_played_ds < FULL_DS).length),
      gs: sum(played, (l) => l.game_score ?? 0) / played.length, starts: played.filter((l) => l.started).length,
      stl: sum(rows, (l) => l.stl), blk: sum(rows, (l) => l.blk), drb: sum(rows, (l) => l.drb),
      onOppPoss: sum(own, (l) => l.on_court_opp_poss), onPtsAgainst: sum(own, (l) => l.on_court_pts_against),
      onPoss: sum(own, (l) => l.on_court_poss ?? 0), onPtsFor: sum(own, (l) => l.on_court_pts_for ?? 0),
      clutch: sum(rows, (l) => l.clutch ?? 0), teamGames: team.g, teamWins: team.w,
    });
  }
  return { players: out, teamDef };
}

/** z-score helper over a pool; a degenerate pool scores 0. */
function zOf(values: readonly number[]) {
  const n = values.length, mean = n ? values.reduce((a, b) => a + b, 0) / n : 0;
  const sd = n > 1 ? Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  return (v: number) => (sd > 1e-9 ? (v - mean) / sd : 0);
}

/** `minMpg` is a calibration-only override (CLI experiments); live callers never pass it. */
export function scoreAwardModel(logs: readonly AwardLog[], games: readonly AwardGame[], asOf: string, ctx: AwardContext, minMpg: Partial<Record<ModelAward, number>> = {}): Record<ModelAward, ScoredPlayer[]> {
  const { players, teamDef } = aggregate(logs, games, asOf);
  const raw = players.map((a) => {
    const mpg = a.played ? a.ds / 600 / a.played : 0;
    const per36 = a.ds > 0 ? 21600 / a.ds : 0;
    const t = teamDef.get(a.teamId);
    // Defensive on/off: points allowed per 100 with him off the floor minus with him on it.
    const onD = a.onOppPoss > 0 ? (a.onPtsAgainst / a.onOppPoss) * 100 : null;
    const offPoss = t ? t.poss - a.onOppPoss : 0;
    const offD = t && offPoss > 50 ? ((t.pts - a.onPtsAgainst) / offPoss) * 100 : null;
    const shrink = a.onOppPoss / (a.onOppPoss + IMPACT_SHRINK_POSS);
    const defImpact = onD !== null && offD !== null ? (offD - onD) * shrink : 0;
    // Net on/off (offense + defense) for MVP, when offensive possessions are logged.
    const onO = a.onPoss > 0 ? (a.onPtsFor / a.onPoss) * 100 : null;
    const offOPoss = t ? t.offPoss - a.onPoss : 0;
    const offO = t && offOPoss > 50 ? ((t.offPts - a.onPtsFor) / offOPoss) * 100 : null;
    const netImpact = defImpact + (onO !== null && offO !== null ? (onO - offO) * (a.onPoss / (a.onPoss + IMPACT_SHRINK_POSS)) : 0);
    const events = (a.stl + a.blk + 0.25 * a.drb) * per36 * Math.min(1, mpg / EVENTS_FULL_MPG);
    const h = ctx.honors.get(a.playerId) ?? { dpoy: 0, allDef: 0, allNba: 0 };
    const honorBonus = Math.min(PRIOR_HONOR_CAP, h.dpoy * PRIOR_DPOY_BONUS + h.allDef * PRIOR_ALL_DEF_BONUS);
    const reputation = (ctx.defense.get(a.playerId) ?? 50) + honorBonus;
    const winPct = a.teamGames ? a.teamWins / a.teamGames : 0;
    const share = a.teamGames ? a.played / a.teamGames : 0;
    const prior = ctx.prior.get(a.playerId);
    const priorMpg = ctx.priorMpg?.get(a.playerId);
    return { a, mpg, onD, offD, defImpact, netImpact, events, reputation, honorBonus, winPct, share, prior, priorMpg, h, teamShare: 1 };
  });
  // Voters credit team success to a team's leading candidates: full credit for its best qualified player by Game
  // Score, half for the second, 15% for the rest, so a 60-win team does not lift its whole rotation.
  const byTeam = new Map<string, R[]>();
  for (const r of raw) if (r.share >= MIN_SHARE && r.mpg >= MIN_MPG.MVP) (byTeam.get(r.a.teamId) ?? byTeam.set(r.a.teamId, []).get(r.a.teamId)!).push(r);
  for (const r of raw) r.teamShare = 0.15;
  for (const xs of byTeam.values()) {
    // Rank by distinct Game Score: equal production shares the same credit (no id-order advantage).
    const levels = [...new Set(xs.map((r) => r.a.gs))].sort((x, y) => y - x);
    for (const r of xs) { const i = levels.indexOf(r.a.gs); r.teamShare = i === 0 ? 1 : i === 1 ? 0.5 : 0.15; }
  }
  type R = (typeof raw)[number];
  const build = (award: ModelAward, include: (r: R) => boolean, parts: { label: string; weight: number; value: (r: R) => number; detail: (r: R) => string; cap?: number; scale?: (r: R) => number }[]) => {
    const all = raw.filter(include);
    const qualified = (r: R) => r.share >= MIN_SHARE && r.mpg >= (minMpg[award] ?? MIN_MPG[award]);
    const pool = all.filter(qualified);
    const zs = parts.map((p) => zOf(pool.map(p.value)));
    return all.map((r): ScoredPlayer => {
      const components = parts.map((p, i) => {
        const z = zs[i]!(p.value(r)), capped = p.cap === undefined ? z : Math.max(-p.cap, Math.min(p.cap, z));
        return { label: p.label, value: 10 * p.weight * capped * (p.scale ? p.scale(r) : 1), detail: `${p.detail(r)} · ${Math.round(p.weight * 100)}%` };
      });
      return { playerId: r.a.playerId, teamId: r.a.teamId, score: components.reduce((n, c) => n + c.value, 0), components,
        played: r.a.played, counted: r.a.counted, teamGames: r.a.teamGames, mpg: r.mpg, qualified: qualified(r) };
    }).sort((x, y) => Number(y.qualified) - Number(x.qualified) || y.score - x.score || x.playerId.localeCompare(y.playerId));
  };
  const W = AWARD_MODEL_WEIGHTS;
  const rec = (r: R) => `${r.a.teamWins}–${r.a.teamGames - r.a.teamWins} (${(r.winPct * 100).toFixed(1)}%)`;
  const prod = (r: R) => `${r1(r.a.gs)} Game Score per game in ${r.a.played} games, ${r1(r.mpg)} MPG`;
  return {
    DPOY: build('DPOY', () => true, [
      { label: 'Defensive impact', weight: W.DPOY.impact, value: (r) => r.defImpact, cap: IMPACT_Z_CAP,
        detail: (r) => r.onD === null || r.offD === null ? 'No on/off sample' : `Team DRtg ${r1(r.offD)} without him, ${r1(r.onD)} with him (${r1(r.defImpact)} after sample shrink)` },
      { label: 'Defensive events', weight: W.DPOY.events, value: (r) => r.events, detail: (r) => `${r1(r.events)} (STL + BLK + 0.25·DRB) per 36, minutes-scaled` },
      { label: 'Defensive reputation', weight: W.DPOY.reputation, value: (r) => r.reputation,
        detail: (r) => `Defensive ratings ${r1(r.reputation - r.honorBonus)} (best of anchor / stopper profile)${r.honorBonus ? ` + ${r1(r.honorBonus)} for recent DPOY/All-Defense honors` : ''}` },
    ]),
    MVP: build('MVP', () => true, [
      { label: 'Production', weight: W.MVP.production, value: (r) => r.a.gs, detail: prod },
      { label: 'Team success', weight: W.MVP.team, value: (r) => r.winPct, scale: (r) => r.teamShare, detail: (r) => `${rec(r)}, ${Math.round(r.teamShare * 100)}% credit as a team leader` },
      { label: 'On/off impact', weight: W.MVP.impact, value: (r) => r.netImpact, cap: IMPACT_Z_CAP, detail: (r) => `${r1(r.netImpact)} net points per 100 with him on the floor (sample-shrunk)` },
    ]),
    ROY: build('ROY', (r) => r.a.rookie, [
      { label: 'Production', weight: W.ROY.production, value: (r) => r.a.gs, detail: prod },
      { label: 'Role', weight: W.ROY.minutes, value: (r) => r.mpg, detail: (r) => `${r1(r.mpg)} minutes per game` },
      { label: 'Team success', weight: W.ROY.team, value: (r) => r.winPct, detail: rec },
    ]),
    SMOY: build('SMOY', (r) => r.a.starts * 2 < r.a.played, [
      { label: 'Production', weight: W.SMOY.production, value: (r) => r.a.gs, detail: (r) => `${prod(r)}; ${r.a.starts} starts` },
      { label: 'Team success', weight: W.SMOY.team, value: (r) => r.winPct, detail: rec },
    ]),
    MIP: build('MIP', (r) => r.prior !== undefined, [
      { label: 'Improvement', weight: W.MIP.rise, value: (r) => r.a.gs - r.prior! - (r.h.allNba ? MIP_ALL_NBA_PENALTY : 0),
        detail: (r) => `${r1(r.a.gs)} Game Score per game, up from ${r1(r.prior!)}${r.h.allNba ? ' (established All-League player: voters discount)' : ''}` },
      { label: 'Bigger role', weight: W.MIP.minutes, value: (r) => r.priorMpg === undefined ? 0 : r.mpg - r.priorMpg,
        detail: (r) => r.priorMpg === undefined ? 'Prior minutes unknown' : `${r1(r.mpg)} MPG, from ${r1(r.priorMpg)}` },
      { label: 'Current level', weight: W.MIP.level, value: (r) => r.a.gs, detail: prod },
    ]),
    CLUTCH: build('CLUTCH', (r) => r.a.clutch > 0, [
      { label: 'Clutch points', weight: W.CLUTCH.clutch, value: (r) => r.a.clutch, detail: (r) => `${r.a.clutch} points in the last 5:00 of games within 5` },
      { label: 'Team success', weight: W.CLUTCH.team, value: (r) => r.winPct, detail: rec },
    ]),
  };
}

/** Saved inputs for the model: defensive ratings, prior-season baselines and recent honors. */
export function awardModelContext(save: SaveHandle, season: number, prior: ReadonlyMap<string, number>): AwardContext {
  const defense = new Map<string, number>();
  // Role-aware: the better of an anchor profile (rim protection + interior) and a stopper profile (perimeter + lateral).
  const attrs = new Map<string, Record<string, number>>();
  for (const r of save.sqlite.prepare(`SELECT player_id AS id, attr_key AS k, current AS v FROM player_attributes WHERE attr_key IN (${DEF_ATTRS.map(() => '?').join(',')})`).all(...DEF_ATTRS) as { id: string; k: string; v: number }[]) {
    (attrs.get(r.id) ?? attrs.set(r.id, {}).get(r.id)!)[r.k] = r.v;
  }
  for (const [id, a] of attrs) {
    const v = (k: string) => a[k] ?? 50;
    const anchor = 0.4 * v('rimProtection') + 0.4 * v('interiorDefense') + 0.1 * v('perimeterContest') + 0.1 * v('lateralQuickness');
    const stopper = 0.4 * v('perimeterContest') + 0.4 * v('lateralQuickness') + 0.1 * v('interiorDefense') + 0.1 * v('rimProtection');
    defense.set(id, Math.max(anchor, stopper));
  }
  const honors = new Map<string, { dpoy: number; allDef: number; allNba: number }>();
  const add = (id: string, type: string) => {
    const h = honors.get(id) ?? { dpoy: 0, allDef: 0, allNba: 0 };
    if (type === 'DPOY') h.dpoy++; else if (type.startsWith('ALL_DEF')) h.allDef++; else if (type.startsWith('ALL_NBA')) h.allNba++;
    honors.set(id, h);
  };
  const seen = new Set<string>();
  for (const r of save.sqlite.prepare(`SELECT person_id AS id, type, season FROM award WHERE season BETWEEN ? AND ? AND (type='DPOY' OR type LIKE 'ALL_DEF_%' OR type LIKE 'ALL_NBA_%')`).all(season - 3, season - 1) as { id: string; type: string; season: number }[]) {
    seen.add(`${r.id}:${r.season}:${r.type}`); add(r.id, r.type);
  }
  for (const r of save.sqlite.prepare(`SELECT player_id AS id, type, season FROM player_accolade WHERE season BETWEEN ? AND ? AND supersedes_id IS NULL AND (type='DPOY' OR type LIKE 'ALL_NBA_%')`).all(season - 3, season - 1) as { id: string; type: string; season: number }[]) {
    if (!seen.has(`${r.id}:${r.season}:${r.type}`)) add(r.id, r.type);
  }
  const priorMpg = new Map((save.sqlite.prepare(`SELECT l.player_id AS id, SUM(l.seconds_played_ds) / 600.0 / COUNT(*) AS mpg FROM player_game_log l JOIN game g ON g.id=l.game_id
    WHERE g.season=? AND l.season=? AND g.season_type='REGULAR_SEASON' AND g.status='FINAL' AND l.seconds_played_ds > 0 GROUP BY l.player_id`).all(season - 1, season - 1) as { id: string; mpg: number }[]).map((r) => [r.id, r.mpg]));
  // First in-save season: prior minutes from the provenance-checked imported totals (minutes / games).
  const source = savedPublicStats(readNamespace(save, 'publicStatsSource'), season, '9999-12-31');
  for (const [id, p] of Object.entries(source?.players ?? {})) {
    const t = p.totals;
    if (!priorMpg.has(id) && t && typeof t.mp === 'number' && typeof t.games === 'number' && t.games >= 40) priorMpg.set(id, t.mp / t.games);
  }
  return { defense, prior, priorMpg, honors };
}

/** Regular-season logs and games in the model's shape (one query each). */
export function awardModelRows(save: SaveHandle, season: number, asOf: string) {
  const logs = save.sqlite.prepare(`SELECT l.player_id, l.team_id, l.game_id, g.date, l.seconds_played_ds, l.game_score, l.stl, l.blk, l.drb, l.on_court_opp_poss, l.on_court_pts_against, l.on_court_team_poss AS on_court_poss, l.on_court_pts_for,
      l.started, json_extract(l.clutch_garbage, '$.clutchPts') AS clutch, (p.draft_year = ${Number(season)} OR p.yos = 0) AS rookie
    FROM player_game_log l JOIN game g ON g.id = l.game_id JOIN player p ON p.person_id = l.player_id
    WHERE g.season = ? AND l.season = ? AND g.season_type = 'REGULAR_SEASON' AND g.status = 'FINAL' AND g.date <= ?
    ORDER BY l.player_id, g.date, l.game_id, l.team_id`).all(season, season, asOf) as AwardLog[];
  const games = save.sqlite.prepare(`SELECT home_team_id, away_team_id, home_score, away_score, date FROM game
    WHERE season = ? AND season_type = 'REGULAR_SEASON' AND status = 'FINAL' AND date <= ? ORDER BY id`).all(season, asOf) as AwardGame[];
  return { logs, games };
}
