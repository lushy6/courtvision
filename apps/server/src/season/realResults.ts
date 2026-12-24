import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { game, saveMeta, season, type SaveHandle } from '@nba/schema';
import type { RealResult, ResultsFile } from '../../../../tools/league-import/src/results.js';
import { readNamespace, writeNamespace } from '../save/namespaceStore.js';

const boxFields = ['pts', 'fgm', 'fga', 'fg3m', 'fg3a', 'ftm', 'fta', 'orb', 'drb', 'ast', 'stl', 'blk', 'tov', 'pf', 'plusMinus'] as const;
const matchupKey = (g: { date: string; homeTeamId: string; awayTeamId: string }) => `${g.date}:${g.homeTeamId}:${g.awayTeamId}`;

function validPublishedDetails(result: RealResult): boolean {
  for (const side of ['home', 'away'] as const) {
    const score = side === 'home' ? result.homeScore : result.awayScore;
    if (result.lineScore) {
      const line = result.lineScore[side];
      if (!Array.isArray(line) || line.length !== result.periods || line.some(n => !Number.isInteger(n) || n < 0) || line.reduce((a, b) => a + b, 0) !== score) return false;
    }
    if (result.boxScore) {
      const players = result.boxScore[side];
      if (!Array.isArray(players) || !players.length || players.some(p => !p || !/^nba:\d+$/.test(p.playerId) || typeof p.name !== 'string' || !p.name.trim()
        || typeof p.started !== 'boolean' || (p.dnp !== null && typeof p.dnp !== 'string') || !Number.isFinite(p.minutes) || p.minutes < 0
        || boxFields.some(key => !Number.isInteger(p[key]) || (key !== 'plusMinus' && p[key] < 0)))
        || new Set(players.map(p => p.playerId)).size !== players.length || players.reduce((total, p) => total + p.pts, 0) !== score) return false;
    }
  }
  return true;
}

export function readRealGameBox(save: SaveHandle, gameId: string): { url: string; boxScore?: RealResult['boxScore'] } | undefined {
  return readNamespace(save, `realGameBox:${gameId}`) as { url: string; boxScore?: RealResult['boxScore'] } | undefined;
}

/** Results are opt-in at franchise creation only; never overwrite an ongoing save. */
export function readRealResults(path: string): ResultsFile | undefined {
  try {
    const f = JSON.parse(readFileSync(path, 'utf8')) as ResultsFile;
    if (f.version !== 1 || !Number.isInteger(f.season) || !Array.isArray(f.games) || !/^\d{4}-\d{2}-\d{2}$/.test(f.through)
      || !['basketball-reference', 'nba.com'].includes(f.source?.provider) || !f.source.retrievedAt
      || createHash('sha256').update(JSON.stringify(f.games)).digest('hex') !== f.gamesSha256) return undefined;
    for (const g of f.games) if (g.date > f.through || g.date < `${f.season}-10-01` || g.date > `${f.season + 1}-06-30`
      || !Number.isInteger(g.homeScore) || !Number.isInteger(g.awayScore) || g.homeScore <= 0 || g.awayScore <= 0 || g.homeScore === g.awayScore
      || !Number.isInteger(g.periods) || g.periods < 4 || g.periods > 20
      || !(f.source.provider === 'nba.com' ? /^https:\/\/www\.nba\.com\/game\/\d{10}\/box-score$/ : /^https:\/\/www\.basketball-reference\.com\/boxscores\/\d{8}0[A-Z]{3}\.html$/).test(g.boxScoreUrl)
      || !validPublishedDetails(g)) return undefined;
    return f;
  } catch { return undefined; }
}

type ScheduleGame = typeof game.$inferSelect;

/** The preseason schedule omits 30 regular-season Cup-dependent games. Use the published finals
 * to fill those slots and reconcile earlier dated entries before validating season coverage. */
function reconcileNbaSchedule(scheduled: ScheduleGame[], finals: RealResult[], date: string, seasonYear: number) {
  const games = new Map(scheduled.map(row => [matchupKey(row), row]));
  const moves = new Map<string, string>();
  const added: (typeof game.$inferInsert)[] = [];
  const published = new Set(finals.map(matchupKey));
  const unmatched = finals.filter(row => !games.has(matchupKey(row)));
  if (!unmatched.length) return { games, moves, added };

  for (const old of scheduled.filter(row => row.date < date && !published.has(matchupKey(row)))) {
    const candidates = unmatched.filter(row => row.homeTeamId === old.homeTeamId && row.awayTeamId === old.awayTeamId
      && Math.abs(Date.parse(row.date) - Date.parse(old.date)) <= 7 * 86400000);
    if (old.status !== 'SCHEDULED' || candidates.length !== 1) throw new Error(`Missing published League result for ${matchupKey(old)}`);
    const replacement = candidates[0]!;
    if (games.has(matchupKey(replacement))) throw new Error(`Ambiguous League date change for ${matchupKey(replacement)}`);
    games.delete(matchupKey(old));
    games.set(matchupKey(replacement), { ...old, date: replacement.date });
    moves.set(old.id, replacement.date);
  }

  const extra = unmatched.filter(row => !games.has(matchupKey(row)));
  if (extra.length && (scheduled.length !== 1200 || extra.length !== 30)) throw new Error(`Expected the full 30-game League schedule supplement; found ${extra.length}`);
  for (const row of extra) {
    const saved: ScheduleGame = { id: `${seasonYear}-League-${row.boxScoreUrl.split('/')[4]}`, season: seasonYear, seasonType: 'REGULAR_SEASON',
      date: row.date, homeTeamId: row.homeTeamId, awayTeamId: row.awayTeamId, neutralSite: row.neutralSite ?? false, status: 'SCHEDULED',
      isPlayoffs: false, seriesId: null, gameNumberInSeries: null, isCupGame: false, homeScore: null, awayScore: null,
      periods: null, lineScore: null, engineVersion: null, userInvolved: false, attendance: null, refereeCrewStrictness: null };
    games.set(matchupKey(saved), saved);
    added.push(saved);
  }
  const teamGames = new Map<string, number>();
  const days = new Set<string>();
  for (const row of games.values()) for (const team of [row.homeTeamId, row.awayTeamId]) {
    const key = `${row.date}:${team}`;
    if (days.has(key)) throw new Error(`League schedule has two games for ${team} on ${row.date}`);
    days.add(key);
    teamGames.set(team, (teamGames.get(team) ?? 0) + 1);
  }
  if (added.length && (teamGames.size !== 30 || [...teamGames.values()].some(count => count !== 82))) {
    throw new Error('League schedule supplement does not reconcile to 82 games for each team');
  }
  return { games, moves, added };
}

export function applyRealResults(save: SaveHandle, file: ResultsFile): number {
  const meta = save.db.select().from(saveMeta).get()!;
  const s = save.db.select().from(season).get()!.season;
  if (file.season !== s) throw new Error('Real results season mismatch');
  const scheduled = save.db.select().from(game).all().filter(g => g.season === s && g.seasonType === 'REGULAR_SEASON');
  const eligible = file.games.filter(r => r.date <= meta.currentDate);
  const scheduleSource = meta.settings.scheduleSource as { kind?: string } | undefined;
  const { games: matches, moves, added } = file.source.provider === 'nba.com' && scheduleSource?.kind === 'OFFICIAL'
    ? reconcileNbaSchedule(scheduled, eligible, meta.currentDate, s)
    : { games: new Map(scheduled.map(g => [matchupKey(g), g])), moves: new Map<string, string>(), added: [] };
  const seen = new Set<string>();
  // Validate the entire batch before writing anything, including schedule coverage before the start.
  for (const r of eligible) {
    const key = matchupKey(r);
    const g = matches.get(key);
    if (!g || seen.has(key)) throw new Error(`Missing or duplicate real-results schedule match: ${key}`);
    seen.add(key);
    if (g.status !== 'SCHEDULED' && (g.engineVersion !== 'REAL_RESULTS_V1' || g.homeScore !== r.homeScore || g.awayScore !== r.awayScore || g.periods !== r.periods)) throw new Error(`Refusing to overwrite existing result ${key}`);
  }
  if ([...matches.values()].some(g => g.date < meta.currentDate && g.status === 'SCHEDULED' && !seen.has(matchupKey(g)))) throw new Error('Real results missing a scheduled game before franchise start; refusing simulated catch-up');
  return save.sqlite.transaction(() => {
    for (const [id, date] of moves) save.db.update(game).set({ date }).where(eq(game.id, id)).run();
    if (added.length) save.db.insert(game).values(added).run();
    let count = 0;
    for (const r of eligible) {
      const g = matches.get(matchupKey(r))!;
      if (g.status === 'FINAL') continue;
      save.db.update(game).set({ status: 'FINAL', homeScore: r.homeScore, awayScore: r.awayScore, periods: r.periods,
        lineScore: r.lineScore ?? null, engineVersion: 'REAL_RESULTS_V1' }).where(eq(game.id, g.id)).run();
      if (file.source.provider === 'nba.com') writeNamespace(save, `realGameBox:${g.id}`, { url: r.boxScoreUrl, boxScore: r.boxScore });
      count++;
    }
    const playerBoxScores = eligible.filter(g => g.boxScore).length;
    save.db.update(saveMeta).set({ settings: { ...meta.settings,
      ...(added.length ? { scheduleSource: { ...scheduleSource, cupKnockout: 'DONE' } } : {}), realResults: {
      version: 1, through: file.through, retrievedAt: file.source.retrievedAt, gamesSha256: file.gamesSha256,
      provider: file.source.provider, importedGames: eligible.length, playerBoxScores, coverage: playerBoxScores ? 'FINAL_SCORES_AND_BOX_SCORES' : 'FINAL_SCORES_ONLY',
    } } }).run();
    return count;
  })();
}
