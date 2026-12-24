import { createHash } from 'node:crypto';
import { cell, parseBbref } from './parse/html.js';
import { parseSchedulePage } from './schedule.js';

export interface RealResult {
  date: string; homeTeamId: string; awayTeamId: string;
  homeScore: number; awayScore: number; periods: number; boxScoreUrl: string;
  neutralSite?: boolean;
  lineScore?: { home: number[]; away: number[] };
  boxScore?: { home: RealBoxPlayer[]; away: RealBoxPlayer[] };
}
export interface RealBoxPlayer {
  playerId: string; name: string; started: boolean; minutes: number; dnp: string | null;
  pts: number; fgm: number; fga: number; fg3m: number; fg3a: number; ftm: number; fta: number;
  orb: number; drb: number; ast: number; stl: number; blk: number; tov: number; pf: number; plusMinus: number;
}
export interface ResultsFile {
  version: 1; season: number; through: string;
  source: { provider: 'basketball-reference' | 'nba.com'; urls: string[]; retrievedAt: string };
  gamesSha256: string; games: RealResult[];
}
export const resultHash = (games: readonly RealResult[]) => createHash('sha256').update(JSON.stringify(games)).digest('hex');
export function buildResultsFile(season: number, through: string, pages: { url: string; html: string }[], retrievedAt: string): ResultsFile {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(through) || !Number.isFinite(Date.parse(through)) || new Date(through).toISOString().slice(0, 10) !== through) throw new Error('Invalid results cutoff date');
  const games: RealResult[] = [];
  const seen = new Set<string>();
  for (const page of pages) for (const row of parseBbref(page.html).querySelectorAll('#schedule tbody tr')) {
    const csk = cell(row, 'date_game')?.getAttribute('csk');
    if (!csk || !/^\d{8}/.test(csk)) continue;
    const date = `${csk.slice(0, 4)}-${csk.slice(4, 6)}-${csk.slice(6, 8)}`;
    if (date > through) continue;
    const a = (cell(row, 'visitor_pts')?.text ?? '').trim(), h = (cell(row, 'home_pts')?.text ?? '').trim();
    if (!a && !h) continue;
    if (!/^\d+$/.test(a) || !/^\d+$/.test(h) || +a === +h || +a <= 0 || +h <= 0) throw new Error(`Invalid final score on ${date}`);
    const matchup = parseSchedulePage(`<table id="schedule"><tbody>${row.outerHTML}</tbody></table>`)[0]!;
    if (date < `${season}-10-01` || date > `${season + 1}-06-30` || matchup.homeTeamId === matchup.awayTeamId) throw new Error(`Invalid results matchup/date ${date}`);
    const key = `${date}:${matchup.homeTeamId}:${matchup.awayTeamId}`;
    if (seen.has(key)) throw new Error(`Duplicate result ${key}`);
    seen.add(key);
    const ot = (cell(row, 'overtimes')?.text ?? '').trim();
    if (ot && !/^(\d+)?OT$/.test(ot)) throw new Error(`Unknown overtime label ${ot}`);
    const href = cell(row, 'box_score_text')?.querySelector('a')?.getAttribute('href');
    if (!href || !/^\/boxscores\/\d{8}0[A-Z]{3}\.html$/.test(href)) throw new Error(`Missing box-score evidence ${key}`);
    games.push({ date, homeTeamId: matchup.homeTeamId, awayTeamId: matchup.awayTeamId, awayScore: +a, homeScore: +h, periods: 4 + (ot ? Number(ot.replace('OT', '') || 1) : 0), boxScoreUrl: `https://www.basketball-reference.com${href}` });
  }
  games.sort((a, b) => a.date.localeCompare(b.date) || a.homeTeamId.localeCompare(b.homeTeamId));
  return { version: 1, season, through, source: { provider: 'basketball-reference', urls: pages.map(p => p.url), retrievedAt }, gamesSha256: resultHash(games), games };
}
