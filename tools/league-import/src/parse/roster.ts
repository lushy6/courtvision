import { bbrefIdFromHref, cell, parseBbref } from './html.js';

/** Parser for the `#roster` and `#injuries` tables on a BBRef team-season page. */

export type BasicPosition = 'PG' | 'SG' | 'SF' | 'PF' | 'C';

export interface BbrefRosterEntry {
  bbrefId: string;
  name: string;
  jersey?: string;
  /** BBRef position label as shown (PG, SG, SF, PF, C, G, F, F-G, …). */
  posLabel: string;
  /** Expanded to basic positions: G → PG/SG, F → SF/PF, F-C → PF/C. */
  positions: BasicPosition[];
  heightIn?: number;
  weightLb?: number;
  birthDate?: string;
  country?: string;
  /** Years of League experience before this season ("R" = 0); used as YOS. */
  yearsExperience: number;
  college?: string;
}

export interface BbrefInjury {
  bbrefId: string;
  /** Raw update label, e.g. "Sun, Oct 18, 2026". */
  updated: string;
  /** "Out", "Day To Day", … (text before the parenthesis). */
  status: string;
  /** Body part / reason inside the parenthesis. */
  reason?: string;
  note: string;
}

const EXPAND: Record<string, BasicPosition[]> = {
  PG: ['PG'],
  SG: ['SG'],
  SF: ['SF'],
  PF: ['PF'],
  C: ['C'],
  G: ['PG', 'SG'],
  F: ['SF', 'PF'],
};

export function expandPositions(label: string): BasicPosition[] {
  const out: BasicPosition[] = [];
  for (const part of label.split('-')) for (const p of EXPAND[part.trim()] ?? []) if (!out.includes(p)) out.push(p);
  return out;
}

function csk(el: ReturnType<typeof cell>): string | undefined {
  return el?.getAttribute('csk') ?? undefined;
}

export function parseRoster(html: string): BbrefRosterEntry[] {
  const doc = parseBbref(html);
  const out: BbrefRosterEntry[] = [];
  for (const tr of doc.querySelectorAll('table#roster tbody tr')) {
    const a = cell(tr, 'player')?.querySelector('a');
    const bbrefId = bbrefIdFromHref(a?.getAttribute('href'));
    if (!a || !bbrefId) continue;
    const posLabel = cell(tr, 'pos')?.text.trim() ?? '';
    const expText = cell(tr, 'years_experience')?.text.trim() ?? '';
    const e: BbrefRosterEntry = {
      bbrefId,
      name: a.text.trim(),
      posLabel,
      positions: expandPositions(posLabel),
      yearsExperience: expText === 'R' ? 0 : Number(expText) || 0,
    };
    const jersey = cell(tr, 'number')?.text.trim();
    if (jersey) e.jersey = jersey;
    const h = Number(csk(cell(tr, 'height')));
    if (h > 0) e.heightIn = h;
    const w = Number(cell(tr, 'weight')?.text);
    if (w > 0) e.weightLb = w;
    const b = csk(cell(tr, 'birth_date'));
    if (b && /^\d{8}$/.test(b)) e.birthDate = `${b.slice(0, 4)}-${b.slice(4, 6)}-${b.slice(6, 8)}`;
    const flag = cell(tr, 'flag')?.text.trim().split(/\s+/).pop();
    if (flag) e.country = flag.toUpperCase();
    const college = cell(tr, 'college')?.text.trim();
    if (college) e.college = college;
    out.push(e);
  }
  return out;
}

export function parseInjuries(html: string): BbrefInjury[] {
  const doc = parseBbref(html);
  const out: BbrefInjury[] = [];
  for (const tr of doc.querySelectorAll('table#injuries tbody tr')) {
    const playerCell = cell(tr, 'player');
    const bbrefId = playerCell?.getAttribute('data-append-csv') ?? bbrefIdFromHref(playerCell?.querySelector('a')?.getAttribute('href'));
    if (!bbrefId) continue;
    const note = cell(tr, 'note')?.text.trim() ?? '';
    const m = /^([^(-]+?)\s*(?:\(([^)]*)\))?\s*-/.exec(note);
    const inj: BbrefInjury = { bbrefId, updated: cell(tr, 'date_update')?.text.trim() ?? '', status: m?.[1]?.trim() ?? '', note };
    if (m?.[2]) inj.reason = m[2].trim();
    out.push(inj);
  }
  return out;
}
