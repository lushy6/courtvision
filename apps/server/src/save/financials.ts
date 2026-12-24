import {
  projectedRookieScaleFor, projectedRookieScaleFromSecondary2026For, type GameScaleAlgorithm, type LeagueFinancials, type ProjectedGameRookieScale,
} from '@nba/cba';
import { savedSettingsIfAny } from './settingsMemo.js';
import { preparedRead } from './preparedRead.js';
import { inboxMessage, leagueFinancials, saveMeta, season as seasonTable, type SaveHandle } from '@nba/schema';
import { asc, eq } from 'drizzle-orm';
import { isDeepStrictEqual } from 'node:util';
import { financialsFromRow } from './readModel.js';

/** D's persisted projection. Rollover must copy these figures without drawing again. */
export interface CapProjection {
  version: 1;
  season: number;
  growth: number;
  priorCap: number;
  date: string;
  lf: LeagueFinancials;
  /** Compatibility with D's explicit source-import envelope. Never discarded on promotion. */
  gameScale?: ProjectedGameRookieScale;
}

type FinRow = typeof leagueFinancials.$inferSelect;
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const amounts = (v: unknown, length: number): v is number[] => Array.isArray(v) && v.length >= length && v.every(finite);
const LF_NUMBERS = ['cap', 'floor', 'tax', 'apron1', 'apron2', 'ntMLE', 'tpMLE', 'roomMLE', 'bae', 'taxBracketSize',
  'tradeBufferLow', 'tradeBreakHigh', 'tradeCushion', 'roomCushion', 'cashLimit', 'stretchCap', 'twoWaySalary'] as const;

function validFinancials(v: unknown, season: number): v is LeagueFinancials {
  const maxSalary = record(v) ? v.maxSalary : undefined;
  return record(v) && v.season === season && LF_NUMBERS.every((key) => finite(v[key])) && Number(v.cap) > 0
    && amounts(v.taxRatesStandard, 4) && amounts(v.taxRatesRepeater, 4) && amounts(v.minSalaryByYOS, 11)
    && record(maxSalary) && ['yos0to6', 'yos7to9', 'yos10plus'].every((key) => finite(maxSalary[key]))
    && typeof v.isProjection === 'boolean';
}

/** Accept the earlier C3 flat projection as well as D's canonical versioned envelope; never rewrite either. */
function legacyFinancials(v: Record<string, unknown>, season: number): LeagueFinancials | null {
  const numbers = ['cap', 'floor', 'tax', 'apron1', 'apron2', 'ntMle', 'tpMle', 'roomMle', 'bae', 'taxBracketSize',
    'tradeBufferLow', 'tradeBreakHigh', 'tradeCushion', 'roomCushion', 'cashLimit', 'stretchCapPct', 'twoWaySalary'];
  if ((v.season !== undefined && v.season !== season) || !numbers.every((key) => finite(v[key]))
    || !record(v.taxRates) || !amounts(v.taxRates.standard, 4) || !amounts(v.taxRates.repeater, 4)
    || !amounts(v.minSalaryByYos, 11)) return null;
  const lf = financialsFromRow({ ...v, season, maxPct: v.maxPct ?? {}, isProjection: true } as FinRow);
  return validFinancials(lf, season) ? lf : null;
}

export type SeasonFinancials =
  | { ok: true; lf: LeagueFinancials; source: 'LEAGUE_FINANCIALS' | 'OFFSEASON_PROJECTION'; projected: boolean;
      projection: CapProjection | null; avgSalary: number; rookieScale: unknown; rookieScaleProjection?: PersistedRookieScale }
  | { ok: false; reason: 'MISSING' | 'MALFORMED' };

/** Read-only common authority: persisted league row first, then a validated saved projection, otherwise blocked. */
function baseFinancials(save: SaveHandle, season: number): SeasonFinancials {
  const row = preparedRead(save, leagueFinancials, 'WHERE season=?').get(season);
  if (row) {
    let lf: LeagueFinancials;
    try { lf = financialsFromRow(row); } catch { return { ok: false, reason: 'MALFORMED' }; }
    if (!validFinancials(lf, season)) return { ok: false, reason: 'MALFORMED' };
    return { ok: true, lf, source: 'LEAGUE_FINANCIALS', projected: row.isProjection,
      projection: null, avgSalary: row.avgSalary ?? row.estimatedAvgSalary ?? 0, rookieScale: row.rookieScale };
  }
  const off = savedSettingsIfAny(save)?.offseason;
  const raw = record(off) && record(off.financials) ? off.financials[String(season)] : undefined;
  if (raw === undefined) return { ok: false, reason: 'MISSING' };
  if (!record(raw)) return { ok: false, reason: 'MALFORMED' };
  if ('lf' in raw) {
    if (raw.version !== 1 || raw.season !== season || !finite(raw.growth) || raw.growth > 0.1 || !finite(raw.priorCap)
      || raw.priorCap <= 0 || typeof raw.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.date)
      || !validFinancials(raw.lf, season) || !raw.lf.isProjection) return { ok: false, reason: 'MALFORMED' };
    return { ok: true, lf: raw.lf, source: 'OFFSEASON_PROJECTION', projected: true,
      projection: raw as unknown as CapProjection, avgSalary: 0, rookieScale: [] };
  }
  const lf = legacyFinancials(raw, season);
  return lf ? { ok: true, lf, source: 'OFFSEASON_PROJECTION', projected: true, projection: null,
    avgSalary: finite(raw.avgSalary) ? raw.avgSalary : finite(raw.estimatedAvgSalary) ? raw.estimatedAvgSalary : 0,
    rookieScale: raw.rookieScale } : { ok: false, reason: 'MALFORMED' };
}

export type PersistedRookieScale = ProjectedGameRookieScale & {
  provenance: ProjectedGameRookieScale['provenance'] & {
    franchiseStartSeason: number;
    capSources: { season: number; cap: number; projected: boolean; source: string }[];
  };
};

// Explicit published inputs, never inferred by dividing an unrelated threshold.
const PUBLISHED_CAPS = [
  { season: 2024, cap: 140_588_000, source: 'https://pr.nba.com/2024-25-nba-season-salary-cap/' },
  { season: 2025, cap: 154_647_000, source: 'https://pr.nba.com/nba-salary-cap-2025-26-season/' },
  { season: 2026, cap: 164_961_000, source: 'https://pr.nba.com/2026-27-salary-cap/' },
] as const;

const ALGORITHMS: readonly GameScaleAlgorithm[] = ['NBA2024_ANNUAL_CENTS_V1', 'SECONDARY2026_ANNUAL_CENTS_V1'];
const ANCHOR_SEASON: Record<GameScaleAlgorithm, number> = { NBA2024_ANNUAL_CENTS_V1: 2024, SECONDARY2026_ANNUAL_CENTS_V1: 2026 };
function algorithmOf(entry: unknown): GameScaleAlgorithm | null {
  const algorithm = record(entry) && record(entry.provenance) ? entry.provenance.algorithm : undefined;
  return ALGORITHMS.find((a) => a === algorithm) ?? null;
}

/**
 * Recomputes a GAME scale from its complete saved inputs under ONE named algorithm.
 * A persisted scale is always re-validated under the algorithm id it was saved with,
 * so NBA2024_ANNUAL_CENTS_V1 saves stay readable unchanged after the re-anchor.
 */
function expectedRookieScale(save: SaveHandle, year: number, algorithm: GameScaleAlgorithm): PersistedRookieScale | null {
  const start = save.db.select().from(seasonTable).orderBy(asc(seasonTable.season)).get()?.season;
  const anchor = ANCHOR_SEASON[algorithm];
  if (!Number.isInteger(year) || start === undefined || year <= start || year <= anchor || year > 2123) return null;
  const fin = baseFinancials(save, year);
  if (!fin.ok || !fin.projected) return null;
  const capSources: PersistedRookieScale['provenance']['capSources'] = [];
  for (let s = anchor; s <= year; s++) {
    const published = PUBLISHED_CAPS.find((p) => p.season === s);
    const saved = baseFinancials(save, s);
    if (!saved.ok && saved.reason === 'MALFORMED') throw new Error(`Malformed ${s} cap input for GAME rookie scale projection.`);
    if (published) {
      if (saved.ok && (saved.lf.cap !== published.cap || saved.projected)) throw new Error(`Conflicting ${s} published cap input for GAME rookie scale projection.`);
      capSources.push({ ...published, projected: false });
    } else {
      if (!saved.ok) return null;
      const off = savedSettingsIfAny(save)?.offseason;
      const original = record(off) && record(off.financials) ? off.financials[String(s)] : undefined;
      // Rollover copies to league_financials while retaining the original saved envelope.
      if (record(original) && record(original.lf) && original.lf.cap !== saved.lf.cap) {
        throw new Error(`Conflicting ${s} saved cap projection and league row.`);
      }
      capSources.push({ season: s, cap: saved.lf.cap, projected: saved.projected,
        source: original !== undefined || saved.source === 'OFFSEASON_PROJECTION'
          ? `save:settings.offseason.financials/${s}` : `save:league_financials/${s}` });
    }
  }
  const opts = { franchiseStartSeason: start, capChain: capSources.map(({ season, cap }) => ({ season, cap })) };
  const result = algorithm === 'NBA2024_ANNUAL_CENTS_V1' ? projectedRookieScaleFor(year, fin.lf, opts)
    : projectedRookieScaleFromSecondary2026For(year, fin.lf, opts);
  return result ? { ...result, provenance: { ...result.provenance, franchiseStartSeason: start, capSources } } : null;
}

function scaleSettings(save: SaveHandle, year: number) {
  const off = savedSettingsIfAny(save)?.offseason;
  if (off !== undefined && !record(off)) throw new Error('Malformed offseason projection settings.');
  const all = record(off) ? off.rookieScaleProjections : undefined;
  if (all !== undefined && !record(all)) throw new Error('Malformed GAME rookie scale projection namespace.');
  const canonical = record(all) ? all[String(year)] : undefined;
  const financials = record(off) && record(off.financials) ? off.financials[String(year)] : undefined;
  const legacy = record(financials) ? financials.gameScale : undefined;
  return { canonical, legacy };
}

/**
 * Algorithm for a season that has no saved GAME scale yet. A save that already persisted any
 * NBA2024_ANNUAL_CENTS_V1 scale keeps that policy for continuity; every other save (including
 * every new save) uses the user-approved re-anchor (2026-11-07) for 2027 onward.
 */
function newScaleAlgorithm(save: SaveHandle, year: number): GameScaleAlgorithm {
  const off = savedSettingsIfAny(save)?.offseason;
  const saved = [
    ...(record(off) && record(off.rookieScaleProjections) ? Object.values(off.rookieScaleProjections) : []),
    ...(record(off) && record(off.financials) ? Object.values(off.financials).map((f) => (record(f) ? f.gameScale : undefined)) : []),
  ];
  if (saved.some((entry) => algorithmOf(entry) === 'NBA2024_ANNUAL_CENTS_V1')) return 'NBA2024_ANNUAL_CENTS_V1';
  return year > ANCHOR_SEASON.SECONDARY2026_ANNUAL_CENTS_V1 ? 'SECONDARY2026_ANNUAL_CENTS_V1' : 'NBA2024_ANNUAL_CENTS_V1';
}

function expectedFor(save: SaveHandle, year: number, entry: unknown): PersistedRookieScale {
  const algorithm = algorithmOf(entry);
  if (!algorithm) throw new Error(`Malformed or conflicting ${year} GAME rookie scale projection/provenance: unknown algorithm.`);
  const expected = expectedRookieScale(save, year, algorithm);
  if (!expected) throw new Error(`Missing or conflicting inputs for saved ${year} GAME rookie scale projection.`);
  return expected;
}

/** Validates saved bytes against their complete inputs; never persists or supplies an unsaved scale. */
export function readProjectedRookieScale(save: SaveHandle, year: number): PersistedRookieScale | null {
  const { canonical, legacy } = scaleSettings(save, year);
  if (canonical === undefined && legacy === undefined) return null;
  // Two envelopes for one season must describe the same scale; differing algorithms are a conflict, never a choice.
  if (canonical !== undefined && legacy !== undefined && algorithmOf(canonical) !== algorithmOf(legacy)) {
    throw new Error(`Conflicting ${year} GAME rookie scale projection/provenance: canonical and legacy algorithms differ.`);
  }
  if (canonical !== undefined && !isDeepStrictEqual(canonical, expectedFor(save, year, canonical))) {
    throw new Error(`Malformed or conflicting ${year} GAME rookie scale projection/provenance.`);
  }
  let expected: PersistedRookieScale | null = null;
  if (legacy !== undefined) {
    expected = expectedFor(save, year, legacy);
    const { franchiseStartSeason: _start, capSources: _sources, ...provenance } = expected.provenance;
    if (!isDeepStrictEqual(legacy, { ...expected, provenance }) && !isDeepStrictEqual(legacy, expected)) {
      throw new Error(`Conflicting legacy ${year} GAME rookie scale projection/provenance.`);
    }
  }
  // A legacy source-import scale stays readable without rewriting it on GET/open.
  return canonical !== undefined ? canonical as PersistedRookieScale : { ...legacy as ProjectedGameRookieScale,
    provenance: { ...(legacy as ProjectedGameRookieScale).provenance, franchiseStartSeason: expected!.provenance.franchiseStartSeason,
      capSources: expected!.provenance.capSources } };
}

/** Called only after cap persistence inside the immediate offseason day transaction. */
export function ensureProjectedRookieScale(save: SaveHandle, year: number): { created: boolean; projection: PersistedRookieScale | null } {
  if (!save.sqlite.inTransaction) throw new Error('GAME rookie scale persistence requires an existing write transaction.');
  const existing = readProjectedRookieScale(save, year);
  const { canonical } = scaleSettings(save, year);
  if (existing && canonical !== undefined) return { created: false, projection: existing };
  const fin = baseFinancials(save, year);
  // Imported/sourced salary tables are already authority; never replace them with a GAME scale.
  if (!existing && fin.ok && Array.isArray(fin.rookieScale) && fin.rookieScale.length) return { created: false, projection: null };
  const projection = existing ?? expectedRookieScale(save, year, newScaleAlgorithm(save, year));
  if (!projection) return { created: false, projection: null };
  const meta = save.db.select().from(saveMeta).get()!;
  const off = record(meta.settings.offseason) ? meta.settings.offseason : {};
  const all = record(off.rookieScaleProjections) ? off.rookieScaleProjections : {};
  save.db.update(saveMeta).set({ settings: { ...meta.settings, offseason: { ...off, rookieScaleProjections: { ...all, [year]: projection } } } }).run();
  save.db.insert(inboxMessage).values({ id: `rookie-scale-projection-${year}`, date: meta.currentDate,
    category: 'LEAGUE', from: 'League office', subject: `${year} projected rookie scale available`,
    body: `${rookieScaleLabel(projection)}. This scale sets rookie salaries in your franchise.`,
    actions: [], read: false, resolved: false }).run();
  return { created: true, projection };
}

/** Read-only common financial and persisted rookie-scale authority. */
export function seasonFinancials(save: SaveHandle, year: number): SeasonFinancials {
  const fin = baseFinancials(save, year);
  if (!fin.ok) return fin;
  try {
    const projection = readProjectedRookieScale(save, year);
    if (!projection) return fin;
    // Rollover may copy the saved scale into the league row, but cannot replace its provenance.
    if (Array.isArray(fin.rookieScale) && fin.rookieScale.length && !isDeepStrictEqual(fin.rookieScale, projection.scale)) {
      return { ok: false, reason: 'MALFORMED' };
    }
    return { ...fin, rookieScale: projection.scale, rookieScaleProjection: projection, projected: true };
  } catch {
    return { ok: false, reason: 'MALFORMED' };
  }
}

/** Player-facing label; never calls a GAME projection or the secondary table official. */
export function rookieScaleLabel(projection: Pick<ProjectedGameRookieScale, 'provenance'>): string {
  return projection.provenance.algorithm === 'SECONDARY2026_ANNUAL_CENTS_V1'
    ? 'In-game projection from the secondary-sourced, user-approved 2026-27 rookie scale (not an official League/NBPA table)'
    : 'In-game rookie scale projected from published League salary figures';
}
