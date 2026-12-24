import { createHash } from 'node:crypto';
import { cell, parseBbref } from './parse/html.js';
import { TEAMS } from './teams.js';

/**
 * P11-5 official regular-season schedule. Parsed from Basketball-Reference's monthly schedule pages
 * (`/leagues/NBA_<endYear>_games-<month>.html`), which mirror the League's published calendar: exact dates,
 * home/away, arena and League Cup group-stage nights. Games the League has not set yet (the two per team that
 * depend on the Cup knockout round) are absent; the server fills them, see `season/officialSchedule.ts`.
 */
export interface OfficialScheduleGame {
  date: string;
  homeTeamId: string;
  awayTeamId: string;
  /** League Cup group-stage game (counts toward the 82). */
  cup: boolean;
  arena: string;
}

export interface OfficialScheduleFile {
  version: 1;
  season: number;
  source: { provider: 'basketball-reference'; urls: string[]; retrievedAt: string };
  /** SHA-256 of `JSON.stringify(games)`; the server checks it before use. */
  gamesSha256: string;
  games: OfficialScheduleGame[];
}

export const SCHEDULE_MONTHS = ['october', 'november', 'december', 'january', 'february', 'march', 'april'] as const;

export const scheduleUrl = (endYear: number, month: string) =>
  `https://www.basketball-reference.com/leagues/NBA_${endYear}_games-${month}.html`;

const BY_BBREF = new Map(TEAMS.map((t) => [t.bbref, t.id]));

/** One month page → games. Unknown team codes throw (never guessed). */
export function parseSchedulePage(html: string): OfficialScheduleGame[] {
  const out: OfficialScheduleGame[] = [];
  for (const row of parseBbref(html).querySelectorAll('#schedule tbody tr')) {
    const csk = cell(row, 'date_game')?.getAttribute('csk');
    if (!csk || !/^\d{8}/.test(csk)) continue; // header separator rows
    const team = (stat: string) => {
      const href = cell(row, stat)?.querySelector('a')?.getAttribute('href') ?? '';
      const code = /\/teams\/([A-Z]{3})\//.exec(href)?.[1];
      const id = code ? BY_BBREF.get(code) : undefined;
      if (!id) throw new Error(`Unknown schedule team in ${stat}: ${href || '(none)'}`);
      return id;
    };
    out.push({
      date: `${csk.slice(0, 4)}-${csk.slice(4, 6)}-${csk.slice(6, 8)}`,
      homeTeamId: team('home_team_name'),
      awayTeamId: team('visitor_team_name'),
      cup: /League Cup/i.test(cell(row, 'game_remarks')?.text ?? ''),
      arena: (cell(row, 'arena_name')?.text ?? '').trim(),
    });
  }
  return out;
}

export function gamesSha256(games: readonly OfficialScheduleGame[]): string {
  return createHash('sha256').update(JSON.stringify(games)).digest('hex');
}

export function buildScheduleFile(season: number, pages: { url: string; html: string }[], retrievedAt: string): OfficialScheduleFile {
  const games = pages
    .flatMap((p) => parseSchedulePage(p.html))
    .sort((a, b) => a.date.localeCompare(b.date) || a.homeTeamId.localeCompare(b.homeTeamId));
  const seen = new Set<string>();
  for (const g of games) {
    const key = `${g.date}:${g.homeTeamId}:${g.awayTeamId}`;
    if (seen.has(key)) throw new Error(`Duplicate schedule row ${key}`);
    seen.add(key);
  }
  return {
    version: 1,
    season,
    source: { provider: 'basketball-reference', urls: pages.map((p) => p.url), retrievedAt },
    gamesSha256: gamesSha256(games),
    games,
  };
}
