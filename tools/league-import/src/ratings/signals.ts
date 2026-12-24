/**
 * Box-score signals for ratings v1 (MASTER_SPEC §9.1). Each signal is pooled across seasons with
 * recency weights and shrunk toward the league value by sample size, so 30 three-point attempts
 * say little and 600 say a lot.
 */

/** Raw BBRef tables for one player-season (numeric maps keyed by data-stat). */
export interface SeasonTables {
  perGame?: Record<string, number>;
  totals?: Record<string, number>;
  advanced?: Record<string, number>;
  shooting?: Record<string, number>;
  pbp?: Record<string, number>;
}

export interface PlayerInput {
  id: string;
  age?: number;
  heightIn?: number;
  weightLb?: number;
  yos: number;
  /** Season start year → tables. */
  seasons: Record<number, SeasonTables>;
}

/**
 * Recency weight by seasons back from the baseline. The baseline is a COMPLETED season (spec §4): the
 * previous behaviour weighted an in-progress season 1.0, which at the snapshot date meant at most
 * 7 games carried the strongest weight.
 */
export const RECENCY = [1.0, 0.6, 0.3] as const;

/** One pooled observation: numerator/denominator sums (already recency-weighted). */
export interface Pooled {
  num: number;
  den: number;
}

export type SignalKey =
  | 'rimPct'
  | 'shortPct'
  | 'midPct'
  | 'fg3Pct'
  | 'ftPct'
  | 'tsPct'
  | 'ftRate'
  | 'rimFga36'
  | 'shortFga36'
  | 'midFga36'
  | 'dunks36'
  | 'ast3m36'
  | 'unast3m36'
  | 'and1s36'
  | 'drawnShooting36'
  | 'pf36'
  | 'shootingFouls36'
  | 'astPct'
  | 'orbPct'
  | 'drbPct'
  | 'stlPct'
  | 'blkPct'
  | 'tovPct'
  | 'usgPct'
  | 'obpm'
  | 'dbpm'
  | 'bpm'
  | 'astTov'
  | 'selfCreated2'
  | 'assisted2'
  | 'rimShare'
  | 'midShare'
  | 'threeShare'
  | 'mpg'
  | 'gamesShare'
  | 'stl36'
  | 'blk36'
  | 'rebPct';

/**
 * Prior strength for rate-only signals, in MINUTES (spec §6.1). These columns arrive pre-divided with
 * no denominator in the file, so they shrink on minutes rather than on a count. 400 minutes is roughly
 * 13 games at starter minutes, a modest fraction of a full season's load. `k` is only meaningful in its
 * denominator's own units, so this value is NOT comparable to the count-based priors in `SHRINK`; that is
 * why it lives in its own constant rather than being folded in as a plain number.
 */
export const RATE_ONLY_SHRINK: Record<'usgPct' | 'astPct' | 'rebPct', number> = {
  usgPct: 400,
  astPct: 400,
  rebPct: 400,
};

/** Prior strength per signal, in the signal's denominator units. */
export const SHRINK: Record<SignalKey, number> = {
  rimPct: 60,
  shortPct: 60,
  midPct: 80,
  fg3Pct: 200,
  ftPct: 60,
  tsPct: 150,
  ftRate: 150,
  rimFga36: 400,
  shortFga36: 400,
  midFga36: 400,
  dunks36: 400,
  ast3m36: 400,
  unast3m36: 400,
  and1s36: 400,
  drawnShooting36: 400,
  pf36: 400,
  shootingFouls36: 400,
  orbPct: 400,
  drbPct: 400,
  stlPct: 400,
  blkPct: 400,
  tovPct: 400,
  stl36: 400,
  blk36: 400,
  usgPct: RATE_ONLY_SHRINK.usgPct,
  astPct: RATE_ONLY_SHRINK.astPct,
  rebPct: RATE_ONLY_SHRINK.rebPct,
  obpm: 500,
  dbpm: 500,
  bpm: 500,
  astTov: 80,
  selfCreated2: 80,
  assisted2: 80,
  rimShare: 150,
  midShare: 150,
  threeShare: 150,
  mpg: 10,
  gamesShare: 20,
};

const g = (t: Record<string, number> | undefined, k: string) => t?.[k] ?? 0;

/** Per-season numerator/denominator for each signal (unweighted). */
function seasonParts(t: SeasonTables, teamGames: number): Partial<Record<SignalKey, Pooled>> {
  const tot = t.totals;
  const sh = t.shooting;
  const adv = t.advanced;
  const pbp = t.pbp;
  const mp = g(tot, 'mp') || g(adv, 'mp');
  if (mp <= 0) return {};
  const fga = g(tot, 'fga');
  const zone = (z: string) => g(sh, `pct_fga_${z}`) * fga;
  const made = (z: string) => g(sh, `fg_pct_${z}`) * zone(z);
  const fg3 = g(tot, 'fg3');
  const fg2 = g(tot, 'fg2');
  const per36 = (x: number): Pooled => ({ num: (x * 36) / 1, den: mp });
  const advPct = (k: string): Pooled => ({ num: g(adv, k) * mp, den: mp });
  const out: Partial<Record<SignalKey, Pooled>> = {
    tsPct: { num: g(tot, 'pts'), den: 2 * (fga + 0.44 * g(tot, 'fta')) },
    fg3Pct: { num: fg3, den: g(tot, 'fg3a') },
    ftPct: { num: g(tot, 'ft'), den: g(tot, 'fta') },
    ftRate: { num: g(tot, 'fta'), den: fga },
    pf36: per36(g(tot, 'pf')),
    astPct: advPct('ast_pct'),
    orbPct: advPct('orb_pct'),
    drbPct: advPct('drb_pct'),
    stlPct: advPct('stl_pct'),
    blkPct: advPct('blk_pct'),
    tovPct: advPct('tov_pct'),
    usgPct: advPct('usg_pct'),
    obpm: advPct('obpm'),
    dbpm: advPct('dbpm'),
    bpm: advPct('bpm'),
    astTov: { num: g(tot, 'ast'), den: g(tot, 'ast') + g(tot, 'tov') },
    mpg: { num: mp, den: g(tot, 'games') },
    gamesShare: { num: g(tot, 'games'), den: teamGames },
  };
  if (sh) {
    Object.assign(out, {
      rimPct: { num: made('00_03'), den: zone('00_03') },
      shortPct: { num: made('03_10'), den: zone('03_10') },
      midPct: { num: made('10_16') + made('16_xx'), den: zone('10_16') + zone('16_xx') },
      rimFga36: per36(zone('00_03')),
      shortFga36: per36(zone('03_10')),
      midFga36: per36(zone('10_16') + zone('16_xx')),
      dunks36: per36(g(sh, 'fg_dunk')),
      ast3m36: per36(g(sh, 'pct_ast_fg3') * fg3),
      unast3m36: per36((1 - g(sh, 'pct_ast_fg3')) * fg3),
      selfCreated2: { num: (1 - g(sh, 'pct_ast_fg2')) * fg2, den: fg2 },
      assisted2: { num: g(sh, 'pct_ast_fg2') * fg2, den: fg2 },
      rimShare: { num: zone('00_03'), den: fga },
      midShare: { num: zone('10_16') + zone('16_xx'), den: fga },
      threeShare: { num: g(tot, 'fg3a'), den: fga },
    } satisfies Partial<Record<SignalKey, Pooled>>);
  }
  if (pbp) {
    Object.assign(out, {
      and1s36: per36(g(pbp, 'and1s')),
      drawnShooting36: per36(g(pbp, 'drawn_shooting')),
      shootingFouls36: per36(g(pbp, 'fouls_shooting')),
    } satisfies Partial<Record<SignalKey, Pooled>>);
  }
  return out;
}

export interface PlayerSignals {
  id: string;
  /** Recency-weighted minutes (sample size for the final shrink). */
  minutes: number;
  pooled: Partial<Record<SignalKey, Pooled>>;
}

/**
 * Pool a player's seasons. `teamGamesBySeason` = games played so far by teams that season
 * (82 for completed seasons) for the durability signal.
 */
export function poolSignals(p: PlayerInput, currentSeason: number, teamGamesBySeason: Record<number, number>): PlayerSignals {
  const pooled: Partial<Record<SignalKey, Pooled>> = {};
  let minutes = 0;
  for (let back = 0; back < RECENCY.length; back++) {
    const season = currentSeason - back;
    const t = p.seasons[season];
    if (!t) continue;
    const w = RECENCY[back]!;
    const parts = seasonParts(t, teamGamesBySeason[season] ?? 82);
    minutes += w * (g(t.totals, 'mp') || g(t.advanced, 'mp'));
    for (const [k, v] of Object.entries(parts) as [SignalKey, Pooled][]) {
      if (!(v.den > 0) || !Number.isFinite(v.num)) continue;
      const acc = (pooled[k] ??= { num: 0, den: 0 });
      acc.num += w * v.num;
      acc.den += w * v.den;
    }
  }
  return { id: p.id, minutes, pooled };
}

/** League value of each signal: ratio of sums over all players (minutes-weighted naturally). */
export function leagueMeans(all: readonly PlayerSignals[]): Record<SignalKey, number> {
  const sums = {} as Record<SignalKey, Pooled>;
  for (const p of all) {
    for (const [k, v] of Object.entries(p.pooled) as [SignalKey, Pooled][]) {
      const acc = (sums[k] ??= { num: 0, den: 0 });
      acc.num += v.num;
      acc.den += v.den;
    }
  }
  const out = {} as Record<SignalKey, number>;
  for (const k of Object.keys(SHRINK) as SignalKey[]) out[k] = sums[k] && sums[k].den > 0 ? sums[k].num / sums[k].den : 0;
  return out;
}

/** Shrunk signal value: (num + k·μ) / (den + k). */
export function shrunk(p: PlayerSignals, k: SignalKey, means: Record<SignalKey, number>): number {
  const v = p.pooled[k];
  const prior = SHRINK[k];
  return ((v?.num ?? 0) + prior * means[k]) / ((v?.den ?? 0) + prior);
}
