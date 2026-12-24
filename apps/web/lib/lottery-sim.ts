/** Client-side "what if" draft lottery (Tankathon-style). Display only: never saved, never affects the real draw. */
export type LotteryTeam = { teamId: string; name: string; wins: number; losses: number; conference: string };

/** League lottery combinations (out of 1,000) by seed since 2019. */
export const COMBINATIONS = [140, 140, 140, 125, 105, 90, 75, 60, 45, 30, 20, 15, 10, 5] as const;

const pct = (t: LotteryTeam) => (t.wins + t.losses ? t.wins / (t.wins + t.losses) : 0);

/**
 * Projected lottery field from current standings: conference seeds 9–15 (rows arrive in standings
 * order), worst record first. Play-in results are not projected; ties keep standings order.
 */
export function projectField(conferences: { rows: LotteryTeam[] }[]): LotteryTeam[] {
  return conferences.flatMap((c) => c.rows.slice(8)).sort((a, b) => pct(a) - pct(b)).slice(0, 14);
}

/** Draw the top four by weighted combinations without replacement; everyone else keeps seed order. */
export function drawLottery(field: LotteryTeam[], rand: () => number = Math.random): LotteryTeam[] {
  const pool = field.map((t, i) => ({ t, w: COMBINATIONS[i] ?? 0 }));
  const top: LotteryTeam[] = [];
  for (let pick = 0; pick < 4 && pool.length; pick++) {
    const total = pool.reduce((s, p) => s + p.w, 0);
    let r = rand() * total, i = 0;
    while (i < pool.length - 1 && r >= pool[i]!.w) { r -= pool[i]!.w; i++; }
    top.push(pool.splice(i, 1)[0]!.t);
  }
  return [...top, ...pool.map((p) => p.t)];
}

/** Monte Carlo odds per team: chance of No. 1 and of a top-four pick. */
export function lotteryOdds(field: LotteryTeam[], runs = 20000, rand: () => number = Math.random) {
  const first = new Map<string, number>(), top4 = new Map<string, number>();
  for (let n = 0; n < runs; n++) {
    const order = drawLottery(field, rand);
    first.set(order[0]!.teamId, (first.get(order[0]!.teamId) ?? 0) + 1);
    for (const t of order.slice(0, 4)) top4.set(t.teamId, (top4.get(t.teamId) ?? 0) + 1);
  }
  return new Map(field.map((t) => [t.teamId, { first: (first.get(t.teamId) ?? 0) / runs, top4: (top4.get(t.teamId) ?? 0) / runs }]));
}
