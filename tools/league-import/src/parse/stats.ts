import { bbrefIdFromHref, cell, parseBbref } from './html.js';
import { teamByBbref } from '../teams.js';

/**
 * Generic parser for BBRef league stat tables (`NBA_YYYY_{per_game,totals,advanced}.html`).
 * Players who changed teams have a combined "2TM"/"3TM" row first, then one row per team:
 * the combined row is kept as the season line and the per-team rows only contribute `teams`.
 */

export interface StatLine {
  bbrefId: string;
  name: string;
  /** Final team listed (BBRef code), or the only team. */
  team: string;
  /** All teams played for, in table order. */
  teams: string[];
  pos?: string;
  age?: number;
  /** Numeric stats keyed by BBRef data-stat (percentages as fractions). */
  stats: Record<string, number>;
  awards?: string;
}

export interface HistoricalTeamStat {
  teamId: string;
  wins: number;
  losses: number;
  ppg: number;
  oppg: number;
}

/** Basketball Reference conference standings provide team identity, record and scoring averages. */
export function parseHistoricalTeamStats(html: string): HistoricalTeamStat[] {
  const doc = parseBbref(html);
  const rows: HistoricalTeamStat[] = [];
  for (const tr of doc.querySelectorAll('#confs_standings_E tbody tr, #confs_standings_W tbody tr')) {
    const name = cell(tr, 'team_name');
    const code = name?.querySelector('a')?.getAttribute('href')?.match(/^\/teams\/([A-Z]{3})\//)?.[1];
    const team = code ? teamByBbref(code) : undefined;
    if (!team) continue;
    const read = (...keys: string[]) => {
      const value = keys.map(key => cell(tr, key)?.text.trim()).find(Boolean);
      return value === undefined ? NaN : Number(value);
    };
    const wins = read('wins', 'w'), losses = read('losses', 'l');
    const ppg = read('pts_per_g'), oppg = read('opp_pts_per_g');
    if (!Number.isInteger(wins) || !Number.isInteger(losses) || wins < 0 || losses < 0 || wins + losses !== 82
      || !Number.isFinite(ppg) || !Number.isFinite(oppg) || ppg <= 0 || oppg <= 0) continue;
    rows.push({ teamId: team.id, wins, losses, ppg, oppg });
  }
  return rows;
}

const SKIP = new Set(['ranker', 'name_display', 'team_name_abbr', 'pos', 'awards', 'age']);

export function parseStatsTable(html: string, tableId?: string): Map<string, StatLine> {
  const doc = parseBbref(html);
  const table = tableId ? doc.querySelector(`table#${tableId}`) : doc.querySelector('table');
  if (!table) throw new Error(`Stats table ${tableId ?? '(first)'} not found`);
  const out = new Map<string, StatLine>();
  for (const tr of table.querySelectorAll('tbody tr')) {
    const nameCell = cell(tr, 'name_display');
    const bbrefId = nameCell?.getAttribute('data-append-csv') ?? bbrefIdFromHref(nameCell?.querySelector('a')?.getAttribute('href'));
    if (!nameCell || !bbrefId) continue; // header repeats, league average
    const team = cell(tr, 'team_name_abbr')?.text.trim() ?? '';
    const existing = out.get(bbrefId);
    if (existing) {
      if (!/TM$/.test(team)) {
        existing.teams.push(team);
        existing.team = team;
      }
      continue;
    }
    const stats: Record<string, number> = {};
    for (const c of tr.querySelectorAll('[data-stat]')) {
      const k = c.getAttribute('data-stat')!;
      if (SKIP.has(k)) continue;
      const v = c.text.trim();
      if (v === '') continue;
      const n = Number(v);
      if (Number.isFinite(n)) stats[k] = n;
    }
    const line: StatLine = {
      bbrefId,
      name: nameCell.text.trim(),
      team,
      teams: /TM$/.test(team) ? [] : [team],
      stats,
    };
    const pos = cell(tr, 'pos')?.text.trim();
    if (pos) line.pos = pos;
    const age = Number(cell(tr, 'age')?.text);
    if (age > 0) line.age = age;
    const awards = cell(tr, 'awards')?.text.trim();
    if (awards) line.awards = awards;
    out.set(bbrefId, line);
  }
  return out;
}
