import type { BbrefContractRow } from './parse/contracts.js';
import { parseDraftPage, type BbrefDraftEntry } from './parse/draft.js';
import { teamByBbref } from './teams.js';

/**
 * P10-6: draft evidence and rookie-scale-extension classification for imported contracts.
 *
 * Proof, not labels: a contract is a Rookie Scale Extension only when every fact below is sourced.
 *   1. The player was a first-round pick (BBRef draft page).
 *   2. The deal was signed between July 1 and October 31 of draft year + 3, i.e. during the
 *      window before the fourth rookie-scale season (BBRef contract note date).
 *   3. The deal's first season is the season after signing (BBRef: total years in the note vs.
 *      the last listed season). A deal that starts in its signing season is a new contract,
 *      e.g. after a declined fourth-year option, and is never reclassified.
 * Duration, a name list or an existing label never establishes any of these. Draft-and-stash
 * players (rookie deal starting after draft year + 1) fall outside the window and stay as they are.
 */

export const DRAFT_EVIDENCE_MODEL = 'BBREF_DRAFT_PAGES_V1';
export const ROOKIE_EXTENSION_MODEL = 'P10_6_ROOKIE_SCALE_EXTENSION_V1';

export type DraftEvidence =
  | { status: 'DRAFTED'; year: number; round: number; pick: number; bbrefTeam: string; teamId: string | null; source: string }
  | { status: 'UNDRAFTED'; checkedYears: [number, number]; source: string };

export interface RookieScaleExtensionEvidence {
  model: typeof ROOKIE_EXTENSION_MODEL;
  /** IN_EFFECT: the extension years are the contract's current years. PENDING_START: signed this
   * offseason, so the current season is still rookie year 4 inside the same imported row. */
  status: 'IN_EFFECT' | 'PENDING_START';
  draftYear: number;
  draftPick: number;
  draftTeamId: string | null;
  signedDate: string;
  extensionFirstSeason: number;
  extensionYears: number;
  /** Continuous-tenure evidence for Q6/U14: only a matching draft team counts as sourced. */
  tenure: 'DRAFT_TEAM' | 'DIFFERENT_TEAM_UNSOURCED';
  note: string;
}

/** Historical BBRef franchise codes on draft pages → current franchise. */
const HISTORICAL_BBREF: Record<string, string> = {
  NJN: 'BRK', SEA: 'OKC', NOH: 'NOP', NOK: 'NOP', CHA: 'CHO', CHH: 'CHO', VAN: 'MEM', WSB: 'WAS',
};

export function draftTeamId(bbrefTeam: string): string | null {
  return teamByBbref(HISTORICAL_BBREF[bbrefTeam] ?? bbrefTeam)?.id ?? null;
}

export function draftEvidenceById(entries: readonly BbrefDraftEntry[], sourceFor: (year: number) => string): Map<string, DraftEvidence> {
  const out = new Map<string, DraftEvidence>();
  for (const e of entries) {
    if (out.has(e.playerId)) throw new Error(`Player ${e.playerId} appears in two drafts`);
    out.set(e.playerId, { status: 'DRAFTED', year: e.year, round: e.round, pick: e.pick, bbrefTeam: e.bbrefTeam, teamId: draftTeamId(e.bbrefTeam), source: sourceFor(e.year) });
  }
  return out;
}

export interface ClassifiableContract {
  contract: { playerId: string; teamId: string; type: string; mechanism: string; years: readonly { season: number }[] };
  signedDate?: string;
  quality: Partial<Record<string, string>>;
  rookieScaleExtension?: RookieScaleExtensionEvidence;
}

export interface ClassificationOutcome {
  playerId: string;
  teamId: string;
  before: string;
  after: string;
  result: 'RECLASSIFIED' | 'ALREADY_TRUE' | 'PENDING_START_UNSPLIT' | 'UNKNOWN';
  reason: string;
  evidence?: RookieScaleExtensionEvidence;
}

const inOffseasonWindow = (date: string, year: number) => date >= `${year}-07-01` && date <= `${year}-10-31`;

/**
 * Pure classifier. Mutates only contracts proven IN_EFFECT (type → VETERAN_EXTENSION, mechanism →
 * ROOKIE_EXCEPTION, evidence attached). PENDING_START rows get evidence but keep their merged
 * shape: splitting them needs the extension-commitment importer (a later slice).
 */
export function classifyRookieScaleExtensions(
  season: number,
  contracts: ClassifiableContract[],
  draft: ReadonlyMap<string, DraftEvidence>,
  sourceRows: ReadonlyMap<string, BbrefContractRow>,
): ClassificationOutcome[] {
  const out: ClassificationOutcome[] = [];
  for (const c of contracts) {
    const k = c.contract;
    if (k.type !== 'VETERAN_EXTENSION' && k.type !== 'STANDARD') continue;
    const d = draft.get(k.playerId);
    if (!c.signedDate || d?.status !== 'DRAFTED' || d.round !== 1) continue;
    const window = d.year + 3;
    if (!inOffseasonWindow(c.signedDate, window)) continue;
    const before = `${k.type}/${k.mechanism}`;
    const base = { playerId: k.playerId, teamId: k.teamId, before };
    const row = sourceRows.get(`${k.teamId}:${k.playerId}`);
    const lastSeason = row?.years.at(-1)?.season;
    const signedYear = Number(c.signedDate.slice(0, 4));
    if (!row?.signed || lastSeason === undefined || row.signed.date !== c.signedDate) {
      out.push({ ...base, after: before, result: 'UNKNOWN', reason: 'No BBRef contract note with the same signing date on the current team page' });
      continue;
    }
    // "Signed extension <date>" without a term: provable only while the sourced rookie-scale deal is
    // still running (its four seasons end at signedYear), so the extension starts the next season.
    const rookieNote = row.notes.find(n => /rookie scale contract/i.test(n));
    const rookieStart = rookieNote ? /(\d{4})\.?$/.exec(rookieNote.trim())?.[1] : undefined;
    const first = row.signed.years ? lastSeason - row.signed.years + 1
      : row.signed.extension && rookieStart !== undefined && Number(rookieStart) + 3 === signedYear && lastSeason > signedYear ? signedYear + 1 : undefined;
    if (first === undefined) {
      out.push({ ...base, after: before, result: 'UNKNOWN', reason: 'Note gives no term and no sourced rookie-scale deal ending this season' });
      continue;
    }
    if (first !== signedYear + 1) {
      out.push({ ...base, after: before, result: 'UNKNOWN', reason: first === signedYear
        ? `Deal starts in its signing season (${first}): a new contract, not an extension`
        : `Listed seasons (to ${lastSeason}) do not match this note's ${row.signed.years}-year term: a later deal is on the books` });
      continue;
    }
    const evidence: RookieScaleExtensionEvidence = {
      model: ROOKIE_EXTENSION_MODEL, status: first <= season ? 'IN_EFFECT' : 'PENDING_START',
      draftYear: d.year, draftPick: d.pick, draftTeamId: d.teamId, signedDate: c.signedDate,
      extensionFirstSeason: first, extensionYears: row.signed.years ?? lastSeason - first + 1,
      tenure: d.teamId !== null && d.teamId === k.teamId ? 'DRAFT_TEAM' : 'DIFFERENT_TEAM_UNSOURCED',
      note: row.notes.find(n => n.includes(c.signedDate!.slice(0, 4))) ?? row.notes[0] ?? '',
    };
    c.rookieScaleExtension = evidence;
    if (evidence.status === 'PENDING_START') {
      out.push({ ...base, after: before, result: 'PENDING_START_UNSPLIT', reason: `Signed ${c.signedDate}; rookie year 4 (${season}) and the ${first}–${lastSeason} extension share one imported row`, evidence });
      continue;
    }
    const already = k.type === 'VETERAN_EXTENSION' && k.mechanism === 'ROOKIE_EXCEPTION';
    k.type = 'VETERAN_EXTENSION';
    k.mechanism = 'ROOKIE_EXCEPTION';
    c.quality.mechanism = 'DERIVED';
    out.push({ ...base, after: 'VETERAN_EXTENSION/ROOKIE_EXCEPTION', result: already ? 'ALREADY_TRUE' : 'RECLASSIFIED', reason: `Round 1 pick ${d.pick} (${d.year}); signed ${c.signedDate}; extension ${first}–${lastSeason}`, evidence });
  }
  return out.sort((a, b) => a.playerId.localeCompare(b.playerId));
}

export const FIRST_DRAFT = 2003;
export const draftUrl = (y: number) => `https://www.basketball-reference.com/draft/NBA_${y}.html`;

/**
 * Importer step (cli + audit runner): fetch BBRef drafts FIRST_DRAFT..season, attach draft evidence
 * to every player, then classify rookie scale extensions against the team contract rows.
 */
export async function applyDraftAndRookieExtensions(
  league: { meta: { season: number }; players: { id: string; draft?: DraftEvidence }[]; contracts: ClassifiableContract[] },
  get: (url: string) => Promise<string>,
  rows: ReadonlyMap<string, BbrefContractRow>,
) {
  const entries: BbrefDraftEntry[] = [];
  for (let y = FIRST_DRAFT; y <= league.meta.season; y++) entries.push(...parseDraftPage(await get(draftUrl(y)), y));
  const draft = draftEvidenceById(entries, draftUrl);
  let drafted = 0;
  for (const p of league.players) {
    p.draft = draft.get(p.id) ?? { status: 'UNDRAFTED', checkedYears: [FIRST_DRAFT, league.meta.season], source: `${DRAFT_EVIDENCE_MODEL}: not selected in ${FIRST_DRAFT}–${league.meta.season}` };
    if (p.draft.status === 'DRAFTED') drafted++;
  }
  const outcomes = classifyRookieScaleExtensions(league.meta.season, league.contracts, draft, rows);
  return { selections: entries.length, drafted, undrafted: league.players.length - drafted, outcomes };
}
