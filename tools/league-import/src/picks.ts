import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DraftPick, PickFallback, PickProtection } from '@nba/cba';
import { TEAMS } from './teams.js';

/**
 * Curated 2027–2033 draft-pick ownership (data/picks-2026-27.json).
 *
 * Only encumbered picks are listed: a pick with no record belongs, unprotected, to its
 * original team. Conditions the cba `DraftPick` types cannot express (swap rights,
 * "most/least favorable of" pools, fallbacks onto another team's pick, timing that depends
 * on another pick) are kept verbatim in `unmodelled` for later modelling.
 */

// Bundled CommonJS builds (the desktop backend) have no import.meta.dirname; they only use the parsers/validators
// here, so the default source path stays empty there and loadPicks() without a path fails loudly instead of crashing on load.
export const PICKS_PATH = import.meta.dirname ? join(import.meta.dirname, '..', 'data', 'picks-2026-27.json') : '';
export const FIRST_DRAFT = 2027;
export const LAST_DRAFT = 2033;
const ROUND_SIZE = 30;

export interface DraftPickRecord extends DraftPick {
  /** Verbatim pick line(s) and footnotes from the source, oldest trade first. */
  conditionText: string;
  /** Source URL(s), space separated. */
  source: string;
}

export type UnmodelledKind = 'SWAP' | 'POOL' | 'FALLBACK' | 'CONDITION';

export interface UnmodelledPick {
  kind: UnmodelledKind;
  draftYear: number;
  round: 1 | 2;
  /** The team whose pick (or right) this is; for pools, the team that conveyed the right. */
  originalOwnerId: string;
  currentOwnerId?: string;
  /** Every team whose pick can be affected. */
  involvedTeamIds: string[];
  /** Set when this note qualifies a modelled record (its fuller real-world condition). */
  modelledPickId?: string;
  conditionText: string;
  source: string;
}

export interface PicksFile {
  asOf: string;
  picks: DraftPickRecord[];
  unmodelled: UnmodelledPick[];
}

export interface LoadedPicks {
  asOf: string;
  picks: DraftPick[];
  records: DraftPickRecord[];
  unmodelled: UnmodelledPick[];
}

const TEAM_IDS = new Set(TEAMS.map((t) => t.id));

export function pickId(draftYear: number, round: 1 | 2, originalOwnerId: string): string {
  return `${draftYear}-R${round}-${originalOwnerId}`;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

export interface PickSourceDiagnostic {
  code: 'UNKNOWN_FIELD' | 'INVALID_VALUE';
  /** Location in the original input; retain that input/file for exact source evidence. */
  path: string;
  message: string;
}

/** Refusal never returns a simplified set of rights or copies arbitrary raw input into the error. */
export class PickSourceValidationError extends Error {
  readonly code = 'PICK_SOURCE_NOT_READY';
  constructor(readonly diagnostics: readonly PickSourceDiagnostic[]) {
    super(`picks file invalid (${diagnostics.length} problems):\n  ${diagnostics.map(d => `${d.path}: ${d.message}`).join('\n  ')}`);
    this.name = 'PickSourceValidationError';
  }
}

class Errors {
  readonly list: PickSourceDiagnostic[] = [];
  add(where: string, msg: string): void {
    this.list.push({ code: 'INVALID_VALUE', path: where, message: msg });
  }
}

const RECORD_FIELDS = ['id', 'draftYear', 'round', 'originalOwnerId', 'currentOwnerId', 'protection', 'ifProtected', 'frozen', 'conditionText', 'source'];
const NOTE_FIELDS = ['kind', 'draftYear', 'round', 'originalOwnerId', 'currentOwnerId', 'involvedTeamIds', 'modelledPickId', 'conditionText', 'source'];

function allowedFields(v: Obj, fields: readonly string[], where: string, e: Errors): void {
  for (const key of Object.keys(v)) if (!fields.includes(key)) e.list.push({ code: 'UNKNOWN_FIELD', path: `${where ? `${where}.` : ''}${key}`,
    message: 'Unsupported source field; review the original evidence and add explicit supported terms before importing. Do not remove a condition to make this source ready.' });
}

type PrimitiveKind = 'string' | 'number' | 'boolean';
function primitive(v: unknown, kind: PrimitiveKind, where: string, e: Errors): void {
  if (typeof v !== kind || (kind === 'number' && !Number.isFinite(v))) e.add(where,
    `Expected ${kind} source value; review the original evidence before importing or resolving rights.`);
}
function scalarFields(v: Obj, fields: Record<string, PrimitiveKind>, where: string, e: Errors): void {
  for (const [key, kind] of Object.entries(fields)) if (v[key] !== undefined) primitive(v[key], kind, `${where}.${key}`, e);
}
const safeInteger = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
function requiredText(v: unknown, where: string, e: Errors): void {
  if (typeof v !== 'string' || v.trim() === '') e.add(where, 'Expected nonempty source text; review the original evidence.');
}
function requiredYear(v: unknown, where: string, e: Errors): void {
  if (!safeInteger(v)) e.add(where, 'Expected a safe-integer source year; review the original evidence.');
}
function requiredRound(v: unknown, where: string, e: Errors): void {
  if (v !== 1 && v !== 2) e.add(where, `round ${JSON.stringify(v)} is not 1 or 2`);
}
function civilDate(v: unknown, where: string, e: Errors): void {
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
    const [year, month, day] = v.split('-').map(Number) as [number, number, number];
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1]!) return;
  }
  e.add(where, 'Expected a real YYYY-MM-DD civil date; review the original evidence.');
}

/**
 * Shared semantic authority for rights values; provenance is required only on evidence records.
 * Portable evidence does not imply the curated fixture's teams, year window or league size.
 */
function validatePickSourceFields(records: readonly unknown[], notes: readonly unknown[], recordPath: string, notePath: string, evidenceRequired: boolean): void {
  const e = new Errors();
  const nested = (v: unknown, where: string, fallbackTerm: boolean, fromYear: unknown, depth = 0): void => {
    if (depth > 32) { e.add(where, 'Source nesting exceeds the supported limit of 32; review the original terms before importing.'); return; }
    if (!isObj(v)) { e.add(where, `${fallbackTerm ? 'fallback' : 'protection'} is not an object`); return; }
    const fields: Record<string, string[]> = fallbackTerm
      ? { EXTINGUISH: ['kind'], CONVERT_TO_SECONDS: ['kind', 'draftYears'], ROLLOVER: ['kind', 'protection', 'then'] }
      : { TOP_N: ['kind', 'n'], LOTTERY: ['kind'], RANGE: ['kind', 'min', 'max'] };
    const allowed = typeof v.kind === 'string' && Object.hasOwn(fields, v.kind) ? fields[v.kind] : undefined;
    if (!allowed) { e.add(where, `unknown ${fallbackTerm ? 'fallback' : 'protection'} kind ${JSON.stringify(v.kind)}`); return; }
    allowedFields(v, allowed, where, e);
    if (!fallbackTerm) {
      const positive = (value: unknown, field: string): void => {
        if (!safeInteger(value) || value <= 0) e.add(`${where}.${field}`, `${v.kind} ${field} must be a positive safe integer; review the original protection.`);
      };
      if (v.kind === 'TOP_N') positive(v.n, 'n');
      if (v.kind === 'RANGE') {
        positive(v.min, 'min'); positive(v.max, 'max');
        if (safeInteger(v.min) && safeInteger(v.max) && v.min > v.max) e.add(`${where}.max`, 'RANGE max must be at least min; review the original protection.');
      }
    } else if (v.kind === 'CONVERT_TO_SECONDS') {
      if (!Array.isArray(v.draftYears) || v.draftYears.length === 0) e.add(`${where}.draftYears`, 'CONVERT_TO_SECONDS needs a nonempty list of distinct safe-integer years.');
      else {
        const years = new Set<number>();
        v.draftYears.forEach((year, i) => {
          if (!safeInteger(year) || (typeof fromYear === 'number' && year < fromYear) || years.has(year)) e.add(`${where}.draftYears[${i}]`, 'Conversion year must be a distinct safe integer no earlier than the evaluated fallback year.');
          if (safeInteger(year)) years.add(year);
        });
      }
    } else if (v.kind === 'ROLLOVER') {
      const nextYear = typeof fromYear === 'number' ? fromYear + 1 : undefined;
      if (v.protection !== undefined) nested(v.protection, `${where}.protection`, false, nextYear, depth + 1);
      if (v.then !== undefined) {
        if (v.protection === undefined) e.add(`${where}.then`, 'Unprotected rollover cannot have a further fallback; review the original terms.');
        nested(v.then, `${where}.then`, true, nextYear, depth + 1);
      }
    }
  };
  const ids = new Set<string>(), tuples = new Set<string>();
  records.forEach((r, i) => {
    const where = `${recordPath}[${i}]`;
    if (!isObj(r)) { e.add(where, 'not an object'); return; }
    allowedFields(r, RECORD_FIELDS, where, e);
    for (const field of ['id', 'originalOwnerId', 'currentOwnerId']) requiredText(r[field], `${where}.${field}`, e);
    requiredYear(r.draftYear, `${where}.draftYear`, e); requiredRound(r.round, `${where}.round`, e);
    for (const field of ['conditionText', 'source']) if (evidenceRequired || r[field] !== undefined) requiredText(r[field], `${where}.${field}`, e);
    scalarFields(r, { frozen: 'boolean' }, where, e);
    if (typeof r.id === 'string') {
      if (ids.has(r.id)) e.add(`${where}.id`, 'duplicate record id; review the original claims.');
      ids.add(r.id);
    }
    if (safeInteger(r.draftYear) && (r.round === 1 || r.round === 2) && typeof r.originalOwnerId === 'string') {
      const tuple = JSON.stringify([r.draftYear, r.round, r.originalOwnerId]);
      if (tuples.has(tuple)) e.add(`${where}.originalOwnerId`, 'duplicate (draftYear, round, originalOwnerId) claim; review the original claims.');
      tuples.add(tuple);
    }
    if (r.protection !== undefined) nested(r.protection, `${where}.protection`, false, r.draftYear);
    if (r.ifProtected !== undefined) {
      if (r.protection === undefined) e.add(`${where}.ifProtected`, 'ifProtected without protection; review the original terms.');
      nested(r.ifProtected, `${where}.ifProtected`, true, r.draftYear);
    }
  });
  notes.forEach((n, i) => {
    const where = `${notePath}[${i}]`;
    if (!isObj(n)) { e.add(where, 'not an object'); return; }
    allowedFields(n, NOTE_FIELDS, where, e);
    requiredYear(n.draftYear, `${where}.draftYear`, e); requiredRound(n.round, `${where}.round`, e);
    for (const field of ['originalOwnerId', 'conditionText', 'source']) requiredText(n[field], `${where}.${field}`, e);
    for (const field of ['currentOwnerId', 'modelledPickId']) if (n[field] !== undefined) requiredText(n[field], `${where}.${field}`, e);
    if (!Array.isArray(n.involvedTeamIds)) e.add(`${where}.involvedTeamIds`, 'Expected affected-team array; review the original evidence.');
    else n.involvedTeamIds.forEach((team, j) => requiredText(team, `${where}.involvedTeamIds[${j}]`, e));
    if (!['SWAP', 'POOL', 'FALLBACK', 'CONDITION'].includes(String(n.kind))) e.add(`${where}.kind`, `unknown kind ${JSON.stringify(n.kind)}`);
  });
  if (e.list.length) throw new PickSourceValidationError(e.list);
}

export function assertPickSourceFields(records: readonly unknown[], notes: readonly unknown[], recordPath = 'records', notePath = 'unmodelled'): void {
  validatePickSourceFields(records, notes, recordPath, notePath, true);
}

/** Shared shape authority for generated source manifests and their portable saved envelope. */
export function assertPickSourceManifest(raw: unknown, format: 'generated' | 'saved' = 'generated'): void {
  const e = new Errors();
  const where = format === 'saved' ? 'pickSource' : 'picks';
  const notes = format === 'saved' ? 'conditions' : 'unmodelled';
  if (!isObj(raw)) throw new PickSourceValidationError([{ code: 'INVALID_VALUE', path: where, message: 'not an object' }]);
  allowedFields(raw, format === 'saved' ? ['version', 'season', 'asOf', 'records', 'conditions', 'swapPriorities', 'swapProtections'] : ['asOf', 'records', 'unmodelled'], where, e);
  civilDate(raw.asOf, `${where}.asOf`, e);
  if (format === 'saved') {
    if (raw.version !== 1) e.add(`${where}.version`, 'Expected saved pick-source version 1.');
    requiredYear(raw.season, `${where}.season`, e);
  }
  if (raw.swapPriorities !== undefined) {
    if (!isObj(raw.swapPriorities)) e.add(`${where}.swapPriorities`, 'Expected a map of numeric source priorities; review the original evidence.');
    else for (const [key, value] of Object.entries(raw.swapPriorities)) primitive(value, 'number', `${where}.swapPriorities.${key}`, e);
  }
  if (raw.swapProtections !== undefined) {
    // Ruling U15: the only accepted form is "protected -> no exchange" with explicit, cited terms.
    if (!isObj(raw.swapProtections)) e.add(`${where}.swapProtections`, 'Expected a map of sourced protected-exchange terms; review the original evidence.');
    else for (const [key, value] of Object.entries(raw.swapProtections)) {
      const at = `${where}.swapProtections.${key}`;
      if (!isObj(value)) { e.add(at, 'not an object'); continue; }
      allowedFields(value, ['pickId', 'protection', 'outcome', 'sourceRef'], at, e);
      requiredText(value.pickId, `${at}.pickId`, e);
      requiredText(value.sourceRef, `${at}.sourceRef`, e);
      if (value.outcome !== 'NO_EXCHANGE') e.add(`${at}.outcome`, 'Only "NO_EXCHANGE" (protected -> no exchange) is supported; other returned-asset forms need sourced rules.');
      const p = value.protection;
      const ok = isObj(p) && ((p.kind === 'LOTTERY' && Object.keys(p).length === 1) ||
        (p.kind === 'TOP_N' && Object.keys(p).length === 2 && Number.isInteger(p.n) && Number(p.n) >= 1 && Number(p.n) <= 30) ||
        (p.kind === 'RANGE' && Object.keys(p).length === 3 && Number.isInteger(p.min) && Number.isInteger(p.max) && Number(p.min) >= 1 && Number(p.max) <= 30 && Number(p.min) <= Number(p.max)));
      if (!ok) e.add(`${at}.protection`, 'Expected TOP_N 1-30, LOTTERY or RANGE within 1-30 with no extra fields.');
    }
  }
  if (!Array.isArray(raw.records)) e.add(`${where}.records`, 'expected array');
  if (!Array.isArray(raw[notes])) e.add(`${where}.${notes}`, 'expected array');
  if (e.list.length) throw new PickSourceValidationError(e.list);
  assertPickSourceFields(raw.records as unknown[], raw[notes] as unknown[], `${where}.records`, `${where}.${notes}`);
}

function team(v: unknown, where: string, e: Errors): string {
  if (typeof v !== 'string' || !TEAM_IDS.has(v)) e.add(where, `unknown team id ${JSON.stringify(v)}`);
  return String(v);
}

function year(v: unknown, where: string, e: Errors): number {
  if (!isInt(v) || v < FIRST_DRAFT || v > LAST_DRAFT) e.add(where, `draft year ${JSON.stringify(v)} outside ${FIRST_DRAFT}–${LAST_DRAFT}`);
  return Number(v);
}

function round(v: unknown, where: string, e: Errors): 1 | 2 {
  if (v !== 1 && v !== 2) e.add(where, `round ${JSON.stringify(v)} is not 1 or 2`);
  return v === 2 ? 2 : 1;
}

function text(v: unknown, where: string, e: Errors): string {
  if (typeof v !== 'string' || v.trim() === '') e.add(where, 'missing text');
  return String(v);
}

const slot = (v: unknown): v is number => isInt(v) && v >= 1 && v <= ROUND_SIZE;

function protection(v: unknown, where: string, e: Errors): PickProtection | undefined {
  if (!isObj(v)) {
    e.add(where, 'protection is not an object');
    return undefined;
  }
  switch (v.kind) {
    case 'TOP_N':
      // TOP_N 30 would make the pick unconveyable.
      if (!slot(v.n) || v.n >= ROUND_SIZE) e.add(where, `TOP_N n=${JSON.stringify(v.n)} not in 1–29`);
      return { kind: 'TOP_N', n: Number(v.n) };
    case 'LOTTERY':
      return { kind: 'LOTTERY' };
    case 'RANGE':
      if (!slot(v.min) || !slot(v.max) || v.min > v.max) e.add(where, `RANGE ${JSON.stringify(v.min)}–${JSON.stringify(v.max)} not within 1–30`);
      else if (v.min === 1 && v.max === ROUND_SIZE) e.add(where, 'RANGE 1–30 protects every slot');
      return { kind: 'RANGE', min: Number(v.min), max: Number(v.max) };
    default:
      e.add(where, `unknown protection kind ${JSON.stringify(v.kind)}`);
      return undefined;
  }
}

function fallback(v: unknown, fromYear: number, where: string, e: Errors): PickFallback | undefined {
  if (!isObj(v)) {
    e.add(where, 'fallback is not an object');
    return undefined;
  }
  switch (v.kind) {
    case 'EXTINGUISH':
      return { kind: 'EXTINGUISH' };
    case 'CONVERT_TO_SECONDS': {
      const ys = v.draftYears;
      if (!Array.isArray(ys) || ys.length === 0) {
        e.add(where, 'CONVERT_TO_SECONDS needs draftYears');
        return undefined;
      }
      // Conversion happens when the pick fails to convey in `fromYear`, so seconds cannot predate it.
      ys.forEach((y, i) => {
        if (!isInt(y) || y < fromYear || y > LAST_DRAFT + 1) e.add(`${where}.draftYears[${i}]`, `year ${JSON.stringify(y)} invalid`);
      });
      return { kind: 'CONVERT_TO_SECONDS', draftYears: ys.map(Number) };
    }
    case 'ROLLOVER': {
      const out: PickFallback = { kind: 'ROLLOVER' };
      if (v.protection !== undefined) {
        const p = protection(v.protection, `${where}.protection`, e);
        if (p) out.protection = p;
      }
      if (v.then !== undefined) {
        if (v.protection === undefined) e.add(where, 'unprotected rollover cannot have a further fallback');
        const t = fallback(v.then, fromYear + 1, `${where}.then`, e);
        if (t) out.then = t;
      }
      return out;
    }
    default:
      e.add(where, `unknown fallback kind ${JSON.stringify(v.kind)}`);
      return undefined;
  }
}

/** A caller-supplied LoadedPicks must not bypass the parser by hiding terms in either view. */
export function assertLoadedPickFields(raw: LoadedPicks): void {
  const e = new Errors();
  allowedFields(raw as unknown as Obj, ['asOf', 'picks', 'records', 'unmodelled'], 'loadedPicks', e);
  if (e.list.length) throw new PickSourceValidationError(e.list);
  assertPickSourceManifest({ asOf: raw.asOf, records: raw.records, unmodelled: raw.unmodelled });
  validatePickSourceFields(raw.picks, [], 'loadedPicks.picks', 'unmodelled', false);
}

/** Refuses unsupported structure first, then validates curated values with located diagnostics. */
export function parsePicksFile(raw: unknown): LoadedPicks {
  const e = new Errors();
  if (!isObj(raw)) throw new PickSourceValidationError([{ code: 'INVALID_VALUE', path: 'picks file', message: 'not an object' }]);
  allowedFields(raw, ['asOf', 'picks', 'unmodelled'], '', e);
  assertPickSourceFields(Array.isArray(raw.picks) ? raw.picks : [], Array.isArray(raw.unmodelled) ? raw.unmodelled : [], 'picks');
  if (typeof raw.asOf !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.asOf)) e.add('asOf', 'expected YYYY-MM-DD');
  if (!Array.isArray(raw.picks)) e.add('picks', 'expected array');
  if (!Array.isArray(raw.unmodelled)) e.add('unmodelled', 'expected array');

  const records: DraftPickRecord[] = [];
  const picks: DraftPick[] = [];
  const keys = new Set<string>();
  const ids = new Set<string>();
  for (const [i, r] of (Array.isArray(raw.picks) ? raw.picks : []).entries()) {
    const w = `picks[${i}]`;
    if (!isObj(r)) {
      e.add(w, 'not an object');
      continue;
    }
    const draftYear = year(r.draftYear, w, e);
    const rd = round(r.round, w, e);
    const originalOwnerId = team(r.originalOwnerId, `${w}.originalOwnerId`, e);
    const currentOwnerId = team(r.currentOwnerId, `${w}.currentOwnerId`, e);
    const id = pickId(draftYear, rd, originalOwnerId);
    const at = `${w} (${String(r.id)})`;
    if (r.id !== id) e.add(at, `id should be ${id}`);
    if (ids.has(String(r.id))) e.add(at, 'duplicate id');
    ids.add(String(r.id));
    const key = `${draftYear}|${rd}|${originalOwnerId}`;
    if (keys.has(key)) e.add(at, 'duplicate (draftYear, round, originalOwnerId)');
    keys.add(key);

    const pick: DraftPick = { id, draftYear, round: rd, originalOwnerId, currentOwnerId };
    if (r.protection !== undefined) {
      const p = protection(r.protection, `${at}.protection`, e);
      if (p) pick.protection = p;
    }
    if (r.ifProtected !== undefined) {
      if (r.protection === undefined) e.add(at, 'ifProtected without protection');
      const f = fallback(r.ifProtected, draftYear, `${at}.ifProtected`, e);
      if (f) pick.ifProtected = f;
    }
    if (r.frozen !== undefined) {
      if (typeof r.frozen !== 'boolean') e.add(at, 'frozen must be boolean');
      else pick.frozen = r.frozen;
    }
    if (currentOwnerId === originalOwnerId && pick.protection === undefined) {
      e.add(at, 'owned unprotected by its original team; omit it (untraded picks are implicit)');
    }
    const conditionText = text(r.conditionText, `${at}.conditionText`, e);
    const source = text(r.source, `${at}.source`, e);
    if (!/^https?:\/\//.test(source)) e.add(`${at}.source`, 'expected URL');
    picks.push(pick);
    records.push({ ...pick, conditionText, source });
  }

  const unmodelled: UnmodelledPick[] = [];
  const kinds = new Set<string>(['SWAP', 'POOL', 'FALLBACK', 'CONDITION']);
  for (const [i, u] of (Array.isArray(raw.unmodelled) ? raw.unmodelled : []).entries()) {
    const w = `unmodelled[${i}]`;
    if (!isObj(u)) {
      e.add(w, 'not an object');
      continue;
    }
    if (typeof u.kind !== 'string' || !kinds.has(u.kind)) e.add(w, `unknown kind ${JSON.stringify(u.kind)}`);
    const entry: UnmodelledPick = {
      kind: u.kind as UnmodelledKind,
      draftYear: year(u.draftYear, w, e),
      round: round(u.round, w, e),
      originalOwnerId: team(u.originalOwnerId, `${w}.originalOwnerId`, e),
      involvedTeamIds: [],
      conditionText: text(u.conditionText, `${w}.conditionText`, e),
      source: text(u.source, `${w}.source`, e),
    };
    if (u.currentOwnerId !== undefined) entry.currentOwnerId = team(u.currentOwnerId, `${w}.currentOwnerId`, e);
    if (!Array.isArray(u.involvedTeamIds)) e.add(w, 'involvedTeamIds must be an array');
    else entry.involvedTeamIds = u.involvedTeamIds.map((t, j) => team(t, `${w}.involvedTeamIds[${j}]`, e));
    if (u.modelledPickId !== undefined) {
      if (typeof u.modelledPickId !== 'string' || !ids.has(u.modelledPickId)) e.add(w, `modelledPickId ${JSON.stringify(u.modelledPickId)} not in picks`);
      else entry.modelledPickId = u.modelledPickId;
    }
    unmodelled.push(entry);
  }

  if (e.list.length > 0) throw new PickSourceValidationError(e.list);
  return { asOf: String(raw.asOf), picks, records, unmodelled };
}

export function loadPicks(path: string = PICKS_PATH): LoadedPicks {
  return parsePicksFile(JSON.parse(readFileSync(path, 'utf8')) as unknown);
}

/**
 * Teams that owe away their first-rounder unconditionally (no protection) in two consecutive
 * drafts — what the Stepien rule forbids. Real data should yield none.
 */
export function stepienBackToBack(picks: readonly DraftPick[]): { teamId: string; years: [number, number] }[] {
  const owed = new Set(
    picks
      .filter((p) => p.round === 1 && p.currentOwnerId !== p.originalOwnerId && p.protection === undefined)
      .map((p) => `${p.originalOwnerId}|${p.draftYear}`),
  );
  const out: { teamId: string; years: [number, number] }[] = [];
  for (const t of TEAMS) {
    for (let y = FIRST_DRAFT; y < LAST_DRAFT; y++) {
      if (owed.has(`${t.id}|${y}`) && owed.has(`${t.id}|${y + 1}`)) out.push({ teamId: t.id, years: [y, y + 1] });
    }
  }
  return out;
}
