import type { Rng } from '@nba/core';

/**
 * League Draft Lottery, 2019+ format (docs/research/02 §5.2).
 * 14 balls, 4 drawn without regard to order: C(14,4) = 1001 combinations.
 * 1000 are assigned to teams by seed; 11-12-13-14 is unassigned and forces a redraw.
 */

/** Combinations per pre-lottery seed (seed 1 = worst record). */
export const LOTTERY_COMBOS: readonly number[] = [140, 140, 140, 125, 105, 90, 75, 60, 45, 30, 20, 15, 10, 5];
export const LOTTERY_PICKS_DRAWN = 4;
const BALLS = 14;
const ASSIGNED_COMBOS = 1000;

export interface StandingsEntry {
  teamId: string;
  wins: number;
  losses: number;
}

export interface LotterySeed {
  teamId: string;
  /** 1-based pre-lottery seed. */
  seed: number;
  combos: number;
  /** True when the seed was decided by a tiebreak drawing. */
  tiebreakDrawn: boolean;
}

export type LotteryDrawOutcome = 'WIN' | 'UNASSIGNED' | 'ALREADY_WON';

export interface LotteryDraw {
  balls: [number, number, number, number];
  teamId: string | null;
  outcome: LotteryDrawOutcome;
}

export interface LotteryResult {
  seeds: LotterySeed[];
  draws: LotteryDraw[];
  /** Team ids for picks 1–14. */
  order: string[];
}

/** Lexicographic rank (0…1000) of a 4-ball combination over balls 1–14. */
export function comboIndex(balls: readonly number[]): number {
  const s = [...balls].sort((a, b) => a - b);
  if (s.length !== 4 || new Set(s).size !== 4 || s.some((b) => b < 1 || b > BALLS)) {
    throw new RangeError(`Invalid lottery combination: ${balls.join('-')}`);
  }
  return COMBO_RANK.get(key(s))!;
}

function key(sorted: readonly number[]): number {
  return sorted.reduce((acc, b) => acc * 16 + b, 0);
}

const COMBO_RANK: ReadonlyMap<number, number> = (() => {
  const m = new Map<number, number>();
  let i = 0;
  for (let a = 1; a <= BALLS; a++)
    for (let b = a + 1; b <= BALLS; b++)
      for (let c = b + 1; c <= BALLS; c++) for (let d = c + 1; d <= BALLS; d++) m.set(key([a, b, c, d]), i++);
  return m;
})();

/** <0 when `a` has the worse record. Exact: compares wins·games cross-multiplied. */
function compareRecords(a: StandingsEntry, b: StandingsEntry): number {
  return a.wins * (b.wins + b.losses) - b.wins * (a.wins + a.losses);
}

function shuffle<T>(items: readonly T[], rng: Rng): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = rng.nextInt(0, i);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Groups of tied records, worst first; order inside each group decided by drawing. */
function tieGroups(entries: readonly StandingsEntry[], rng: Rng): StandingsEntry[][] {
  // Stable sort by record, then by teamId so input order cannot leak into the result.
  const sorted = [...entries].sort((a, b) => compareRecords(a, b) || (a.teamId < b.teamId ? -1 : 1));
  const groups: StandingsEntry[][] = [];
  for (const e of sorted) {
    const last = groups[groups.length - 1];
    if (last && compareRecords(last[0]!, e) === 0) last.push(e);
    else groups.push([e]);
  }
  return groups.map((g) => (g.length > 1 ? shuffle(g, rng) : g));
}

/**
 * Pre-lottery seeds. Tied teams split their combined combinations evenly; a drawing orders
 * them and its winners take any odd leftover combinations.
 */
export function seedLottery(entries: readonly StandingsEntry[], rng: Rng): LotterySeed[] {
  if (entries.length !== LOTTERY_COMBOS.length) {
    throw new RangeError(`The lottery needs ${LOTTERY_COMBOS.length} teams, got ${entries.length}`);
  }
  const seeds: LotterySeed[] = [];
  for (const group of tieGroups(entries, rng)) {
    const first = seeds.length;
    const total = LOTTERY_COMBOS.slice(first, first + group.length).reduce((a, b) => a + b, 0);
    const base = Math.floor(total / group.length);
    const extra = total % group.length;
    group.forEach((e, i) =>
      seeds.push({
        teamId: e.teamId,
        seed: first + i + 1,
        combos: base + (i < extra ? 1 : 0),
        tiebreakDrawn: group.length > 1,
      }),
    );
  }
  return seeds;
}

function drawBalls(rng: Rng): [number, number, number, number] {
  const pool = Array.from({ length: BALLS }, (_, i) => i + 1);
  const picked: number[] = [];
  for (let k = 0; k < 4; k++) {
    const j = rng.nextInt(0, pool.length - 1);
    picked.push(pool[j]!);
    pool.splice(j, 1);
  }
  picked.sort((a, b) => a - b);
  return picked as [number, number, number, number];
}

export function runDraftLottery(entries: readonly StandingsEntry[], rng: Rng): LotteryResult {
  const seeds = seedLottery(entries, rng);
  // Combination ranks [0, 1000) are dealt to seeds in order; rank 1000 is unassigned.
  const ownerOf = (rank: number): string | null => {
    let acc = 0;
    for (const s of seeds) {
      acc += s.combos;
      if (rank < acc) return s.teamId;
    }
    return null;
  };

  const draws: LotteryDraw[] = [];
  const winners: string[] = [];
  while (winners.length < LOTTERY_PICKS_DRAWN) {
    const balls = drawBalls(rng);
    const rank = comboIndex(balls);
    const owner = rank < ASSIGNED_COMBOS ? ownerOf(rank) : null;
    if (owner === null) {
      draws.push({ balls, teamId: null, outcome: 'UNASSIGNED' });
    } else if (winners.includes(owner)) {
      draws.push({ balls, teamId: owner, outcome: 'ALREADY_WON' });
    } else {
      draws.push({ balls, teamId: owner, outcome: 'WIN' });
      winners.push(owner);
    }
  }
  const rest = seeds.filter((s) => !winners.includes(s.teamId)).map((s) => s.teamId);
  return { seeds, draws, order: [...winners, ...rest] };
}

/**
 * Exact probability table `P[seed][pick]` (0-based) by enumerating every ordered sequence of
 * draw winners as weighted draws without replacement. Used to verify the draw and for UI odds.
 */
export function lotteryOddsTable(combos: readonly number[], picksDrawn = LOTTERY_PICKS_DRAWN): number[][] {
  const n = combos.length;
  const P = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const total = combos.reduce((a, b) => a + b, 0);
  const taken = new Array<boolean>(n).fill(false);
  const seq: number[] = [];

  const recurse = (prob: number, remaining: number): void => {
    if (seq.length === picksDrawn) {
      seq.forEach((seed, pick) => (P[seed]![pick]! += prob));
      let pick = picksDrawn;
      for (let seed = 0; seed < n; seed++) if (!taken[seed]) P[seed]![pick++]! += prob;
      return;
    }
    for (let seed = 0; seed < n; seed++) {
      const w = combos[seed]!;
      if (taken[seed] || w === 0) continue;
      taken[seed] = true;
      seq.push(seed);
      recurse((prob * w) / remaining, remaining - w);
      seq.pop();
      taken[seed] = false;
    }
  };
  recurse(1, total);
  return P;
}

/** Worst-to-best order with random drawings between tied records (picks 15–30, 2nd round). */
export function nonLotteryOrder(entries: readonly StandingsEntry[], rng: Rng): string[] {
  return tieGroups(entries, rng).flatMap((g) => g.map((e) => e.teamId));
}

/** First-round order: lottery picks 1–14, then playoff teams worst to best. */
export function firstRoundOrder(lottery: LotteryResult, playoffTeams: readonly StandingsEntry[], rng: Rng): string[] {
  return [...lottery.order, ...nonLotteryOrder(playoffTeams, rng)];
}
