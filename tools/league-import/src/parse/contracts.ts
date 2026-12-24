import type { HTMLElement } from 'node-html-parser';
import { bbrefIdFromHref, cell, parseBbref, parseMoney, parseSeasonLabel } from './html.js';

/**
 * Parser for Basketball-Reference team contract pages (`/contracts/XXX.html`):
 * the `#contracts` salary grid plus the commented `#payroll-notes` table.
 */

export type BbrefOption = 'NONE' | 'PLAYER' | 'TEAM' | 'ETO' | 'MUTUAL';
export type BbrefGuarantee = 'FULL' | 'PARTIAL' | 'NONE';

export interface BbrefSalaryYear {
  season: number;
  amount: number;
  option: BbrefOption;
  guarantee: BbrefGuarantee;
}

export type BbrefContractKind =
  | 'STANDARD'
  | 'TWO_WAY'
  | 'ROOKIE_SCALE'
  | 'MINIMUM'
  | 'REST_OF_SEASON'
  | 'TEN_DAY'
  | 'EXHIBIT_10'
  | 'WAIVED';

export interface BbrefContractRow {
  bbrefId: string;
  name: string;
  age?: number;
  kind: BbrefContractKind;
  years: BbrefSalaryYear[];
  remainingGuaranteed?: number;
  notes: string[];
  /** Most recent signing: date, years and total, when stated. */
  signed?: { date?: string; years?: number; total?: number; extension: boolean };
  /** "Traded from X to Y <date>" (BBRef team codes), most recent first. */
  trades: { from: string; to: string; date?: string }[];
  waivedDate?: string;
}

export interface BbrefContractsPage {
  seasons: number[];
  rows: BbrefContractRow[];
  /** "Team Totals" footer, per season. */
  totals: Record<number, number>;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** "July 6, 2026" → "2026-07-06". */
export function parseLongDate(text: string): string | undefined {
  const m = /([A-Z][a-z]+) (\d{1,2}), (\d{4})/.exec(text);
  if (!m) return undefined;
  const month = MONTHS.indexOf(m[1]!) + 1;
  if (month === 0) return undefined;
  return `${m[3]}-${String(month).padStart(2, '0')}-${m[2]!.padStart(2, '0')}`;
}

/** "$314M" → 314000000, "$7.6M" → 7600000, "$950K" → 950000. */
function parseShortMoney(text: string): number | undefined {
  const m = /\$([\d.]+)([MK])?/.exec(text);
  if (!m) return undefined;
  const mult = m[2] === 'M' ? 1_000_000 : m[2] === 'K' ? 1_000 : 1;
  return Math.round(Number(m[1]) * mult);
}

/** All "YYYY-YY" labels in a note, as season start years. */
function seasonsIn(note: string): number[] {
  return [...note.matchAll(/(\d{4})-\d{2}/g)].map((m) => Number(m[1]));
}

interface NoteFacts {
  options: Map<number, BbrefOption>;
  guarantees: Map<number, BbrefGuarantee>;
  kind?: BbrefContractKind;
  signed?: BbrefContractRow['signed'];
  trades: BbrefContractRow['trades'];
  waivedDate?: string;
  claimedDate?: string;
}

/** Notes are listed most recent first; the first signing note describes the current deal. */
export function interpretNotes(notes: readonly string[]): NoteFacts {
  const facts: NoteFacts = { options: new Map(), guarantees: new Map(), trades: [] };
  // A note can pack two statements: "Signed … July 6, 2024 /2025-26 and 2026-27 are partially guaranteed."
  const parts = notes.flatMap((n) => n.split(/\s\/(?=\d{4}-\d{2})/));
  for (const raw of parts) {
    const note = raw.trim();
    const optionKind: BbrefOption | undefined = /player options?/i.test(note)
      ? 'PLAYER'
      : /team options?/i.test(note) && !/exercised/i.test(note)
        ? 'TEAM'
        : /mutual options?/i.test(note)
          ? 'MUTUAL'
          : /early termination/i.test(note)
            ? 'ETO'
            : undefined;
    if (optionKind && / (is|are) (a |an )?/.test(note)) {
      for (const s of seasonsIn(note)) facts.options.set(s, optionKind);
      continue;
    }
    if (/not guaranteed/i.test(note)) {
      for (const s of seasonsIn(note)) facts.guarantees.set(s, 'NONE');
      continue;
    }
    if (/partially guaranteed/i.test(note)) {
      for (const s of seasonsIn(note)) facts.guarantees.set(s, 'PARTIAL');
      continue;
    }
    const trade = /Traded from ([A-Z]{3}) to ([A-Z]{3})/.exec(note);
    if (trade) {
      const t: BbrefContractRow['trades'][number] = { from: trade[1]!, to: trade[2]! };
      const d = parseLongDate(note);
      if (d) t.date = d;
      facts.trades.push(t);
      continue;
    }
    if (/^Claimed/i.test(note)) {
      // Claimed off waivers: on the claiming team's page this is a live contract.
      const d = parseLongDate(note);
      if (d && !facts.waivedDate) facts.claimedDate = d;
      continue;
    }
    if (/^Waived/i.test(note)) {
      const d = parseLongDate(note);
      if (d && !facts.waivedDate && !facts.claimedDate) facts.waivedDate = d;
      continue;
    }
    if (/^Si[gG]ned/.test(note)) {
      if (/two-way/i.test(note)) facts.kind ??= 'TWO_WAY';
      else if (/10-day/i.test(note)) facts.kind ??= 'TEN_DAY';
      else if (/Exhibit 10/i.test(note)) facts.kind ??= 'EXHIBIT_10';
      else if (/remainder of season/i.test(note)) facts.kind ??= 'REST_OF_SEASON';
      if (facts.signed) continue; // older signings
      const extension = /extension/i.test(note);
      const signed: NonNullable<BbrefContractRow['signed']> = { extension };
      const d = parseLongDate(note);
      if (d) signed.date = d;
      const yrs = /(\d+)-yr/.exec(note);
      if (yrs) signed.years = Number(yrs[1]);
      const total = parseShortMoney(note);
      if (total !== undefined) signed.total = total;
      facts.signed = signed;
      if (!facts.kind && !extension) {
        if (/rookie scale/i.test(note)) facts.kind = 'ROOKIE_SCALE';
        else if (/minimum/i.test(note)) facts.kind = 'MINIMUM';
      }
    }
  }
  return facts;
}

function optionFromClass(td: HTMLElement): BbrefOption {
  const cls = td.getAttribute('class') ?? '';
  if (cls.includes('salary-pl')) return 'PLAYER';
  if (cls.includes('salary-tm')) return 'TEAM';
  if (cls.includes('salary-et')) return 'ETO';
  return 'NONE';
}

export function parseContractsPage(html: string): BbrefContractsPage {
  const doc = parseBbref(html);
  const table = doc.querySelector('table#contracts');
  if (!table) throw new Error('No #contracts table');

  // Season columns y1..y6 from the header.
  const seasonByStat = new Map<string, number>();
  for (const th of table.querySelectorAll('thead th')) {
    const stat = th.getAttribute('data-stat');
    const season = parseSeasonLabel(th.text);
    if (stat && /^y\d$/.test(stat) && season !== undefined) seasonByStat.set(stat, season);
  }

  const notesByName = new Map<string, string[]>();
  for (const tr of doc.querySelectorAll('table#payroll-notes tbody tr, table#payroll-notes tr')) {
    const a = tr.querySelector('th a');
    const id = bbrefIdFromHref(a?.getAttribute('href'));
    const lis = tr.querySelectorAll('li').map((li) => li.text.trim());
    if (id && lis.length) notesByName.set(id, lis);
  }

  const rows: BbrefContractRow[] = [];
  for (const tr of table.querySelectorAll('tbody tr')) {
    if ((tr.getAttribute('class') ?? '').includes('thead')) continue;
    const playerCell = cell(tr, 'player');
    const a = playerCell?.querySelector('a');
    const bbrefId = bbrefIdFromHref(a?.getAttribute('href')) ?? playerCell?.getAttribute('csk');
    if (!playerCell || !bbrefId) continue;

    const notes = notesByName.get(bbrefId) ?? [];
    const facts = interpretNotes(notes);
    const years: BbrefSalaryYear[] = [];
    for (const [stat, season] of seasonByStat) {
      const td = cell(tr, stat);
      if (!td) continue;
      const amount = parseMoney(td.text);
      if (amount === undefined) continue;
      const option = facts.options.get(season) === 'MUTUAL' ? 'MUTUAL' : optionFromClass(td);
      const italic = td.querySelector('em') !== null;
      const guarantee: BbrefGuarantee = facts.guarantees.get(season) ?? (italic ? 'NONE' : 'FULL');
      years.push({ season, amount, option, guarantee });
    }
    years.sort((x, y) => x.season - y.season);

    let kind: BbrefContractKind = facts.kind ?? 'STANDARD';
    if (years.length === 0 && facts.kind === 'TWO_WAY') kind = 'TWO_WAY';
    if (facts.waivedDate) kind = 'WAIVED';

    const row: BbrefContractRow = { bbrefId, name: (a?.text ?? playerCell.text).trim(), kind, years, notes, trades: facts.trades };
    const age = Number(cell(tr, 'age_today')?.text);
    if (Number.isFinite(age) && age > 0) row.age = age;
    const gtd = parseMoney(cell(tr, 'remain_gtd')?.text ?? '');
    if (gtd !== undefined) row.remainingGuaranteed = gtd;
    if (facts.signed) row.signed = facts.signed;
    if (facts.waivedDate) row.waivedDate = facts.waivedDate;
    rows.push(row);
  }

  const totals: Record<number, number> = {};
  const foot = table.querySelector('tfoot tr');
  if (foot) {
    for (const [stat, season] of seasonByStat) {
      const v = parseMoney(cell(foot, stat)?.text ?? '');
      if (v !== undefined) totals[season] = v;
    }
  }
  return { seasons: [...seasonByStat.values()].sort(), rows, totals };
}
