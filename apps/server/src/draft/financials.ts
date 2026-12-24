import { secondaryRookieScaleFor, type LeagueFinancials } from '@nba/cba';
import type { SaveHandle } from '@nba/schema';
import { isDeepStrictEqual } from 'node:util';
import { rookieScaleLabel, seasonFinancials } from '../save/financials.js';

/**
 * Financials lookup for rookie-scale signings (read-only). Resolution order, per the coordinator:
 *  1. the persisted `league_financials` row for the season;
 *  2. lane D's persisted projection at `save_meta.settings.offseason.financials[<season>]` (always projected);
 *  3. otherwise blocked with an exact reason. Nothing is ever estimated here.
 *
 * The rookie scale (100% amounts, `rookieScale[pick-1][year-1]`) comes from the resolved financials when
 * non-empty, otherwise from an injectable provider (lane B's sourced @nba/cba helper once lane A wires it).
 *
 * Both draft and offseason consume the validated lookup in save/financials.ts.
 */

/** Returns 100% rookie-scale amounts (`[pick-1][year-1]`) for a contract season, or null when unknown. */
export type RookieScaleProvider = (season: number, lf: LeagueFinancials) => number[][] | null;

/** Default: no sourced helper is integrated in this branch, so the scale is unknown. */
export const noRookieScaleProvider: RookieScaleProvider = () => null;

export type FinancialsSource = 'LEAGUE_FINANCIALS' | 'OFFSEASON_PROJECTION';

/** Where the rookie-scale salaries came from; shown to the player and never upgraded to "official". */
export interface RookieScaleSourceDto {
  kind: 'PROJECTED_GAME_SCALE' | 'SECONDARY_USER_APPROVED' | 'LEAGUE_TABLE' | 'PROVIDER';
  /** The table a GAME projection is anchored on. */
  anchor: 'SECONDARY_USER_APPROVED' | 'NBA2024_OFFICIAL' | null;
  algorithm: string | null;
  label: string | null;
}

export const SECONDARY_2026_LABEL = 'Secondary-sourced, user-approved 2026-27 rookie scale (Hoops Rumors calculation; not an official League/NBPA table)';

export type ResolvedFinancials =
  | { ok: true; lf: LeagueFinancials; source: FinancialsSource; projected: boolean; avgSalary: number; rookieScale: number[][]; gameScale: boolean;
      scaleSource: RookieScaleSourceDto }
  | { ok: false; reason: string };

export const seasonLabel = (s: number) => `${s}-${String((s + 1) % 100).padStart(2, '0')}`;

function validScale(scale: unknown): scale is number[][] {
  return Array.isArray(scale) && scale.length > 0
    && scale.every((row) => Array.isArray(row) && row.length >= 4 && row.slice(0, 4).every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0));
}

export function resolveFinancials(save: SaveHandle, s: number, provider: RookieScaleProvider = noRookieScaleProvider): ResolvedFinancials {
  const fin = seasonFinancials(save, s);
  if (!fin.ok) {
    return { ok: false, reason: fin.reason === 'MALFORMED'
      ? `The projected ${seasonLabel(s)} financials in this save are malformed, so rookie-scale salaries cannot be set.`
      : `The ${seasonLabel(s)} salary cap figures are not in this save yet, so rookie-scale salaries cannot be set. They will not be estimated.` };
  }
  const fromSave = validScale(fin.rookieScale);
  const scale = fromSave ? fin.rookieScale as number[][] : provider(s, fin.lf);
  if (!validScale(scale)) {
    return { ok: false, reason: `The ${seasonLabel(s)} rookie scale is not loaded in this save, so first-round contracts cannot be built.` };
  }
  const projection = fin.rookieScaleProjection;
  const secondary = !projection && s === 2026 ? secondaryRookieScaleFor(s, fin.lf) : null;
  const scaleSource: RookieScaleSourceDto = projection
    ? { kind: 'PROJECTED_GAME_SCALE', algorithm: projection.provenance.algorithm, label: rookieScaleLabel(projection),
        anchor: projection.provenance.algorithm === 'SECONDARY2026_ANNUAL_CENTS_V1' ? 'SECONDARY_USER_APPROVED' : 'NBA2024_OFFICIAL' }
    : secondary && isDeepStrictEqual(scale, secondary.scale)
      ? { kind: 'SECONDARY_USER_APPROVED', anchor: null, algorithm: null, label: SECONDARY_2026_LABEL }
      : { kind: fromSave ? 'LEAGUE_TABLE' : 'PROVIDER', anchor: null, algorithm: null, label: null };
  return {
    ok: true, lf: fin.lf, source: fin.source, projected: fin.projected,
    avgSalary: fin.avgSalary, rookieScale: scale, gameScale: projection?.kind === 'PROJECTED_GAME_SCALE', scaleSource,
  };
}
