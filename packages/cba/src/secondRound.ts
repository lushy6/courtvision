/**
 * Second-round draft order (no lottery): inverse regular-season winning percentage.
 *
 * Tiebreak, per the League's official tiebreak releases: "Teams that finished the regular season with
 * identical records will select in the second round in inverse order of the order in which they
 * select in the first round", which is why it "cannot be determined until after the Draft Lottery".
 *   - https://www.nba.com/news/ties-broken-order-selection-nba-draft-2018 (retrieved 2026-11-02)
 *   - https://pr.nba.com/nba-draft-2017-ties-broken (retrieved 2026-11-02)
 * Team ids are never used as a tiebreak. Missing evidence returns `unavailable` with a reason.
 */
export interface SecondRoundRecord {
  teamId: string;
  wins: number;
  losses: number;
}

export type SecondRoundOrder = { order: string[] } | { unavailable: string };

export interface SecondRoundOptions {
  /** Originals whose first-round slot was moved by a penalty; a tie involving one is not documented. */
  penalizedTeamIds?: readonly string[];
}

/** `round1Order` lists ORIGINAL teams by first-round slot (index 0 = pick 1), after the lottery. */
export function secondRoundOrder(
  records: readonly SecondRoundRecord[],
  round1Order: readonly string[],
  options: SecondRoundOptions = {},
): SecondRoundOrder {
  if (new Set(round1Order).size !== round1Order.length) return { unavailable: 'The first-round order lists a team twice.' };
  const byTeam = new Map<string, SecondRoundRecord>();
  for (const id of round1Order) {
    const matches = records.filter((r) => r.teamId === id);
    const r = matches[0];
    if (matches.length !== 1 || !r) return { unavailable: `No unique regular-season record for ${id}.` };
    if (!Number.isInteger(r.wins) || !Number.isInteger(r.losses) || r.wins < 0 || r.losses < 0 || r.wins + r.losses === 0) {
      return { unavailable: `The regular-season record for ${id} is incomplete.` };
    }
    byTeam.set(id, r);
  }
  const extra = records.find((r) => !round1Order.includes(r.teamId));
  if (extra) return { unavailable: `${extra.teamId} has a record but no first-round slot.` };
  // Cross-multiplication compares winning percentages exactly, even with unequal games played.
  const pct = (a: string, b: string) => {
    const x = byTeam.get(a)!; const y = byTeam.get(b)!;
    return x.wins * (y.wins + y.losses) - y.wins * (x.wins + x.losses);
  };
  const penalized = new Set(options.penalizedTeamIds ?? []);
  for (const a of round1Order) {
    if (!penalized.has(a)) continue;
    const tied = round1Order.filter((b) => b !== a && pct(a, b) === 0);
    if (tied.length) return { unavailable: `${a}'s first-round slot was moved by a penalty and it is tied with ${tied.join(', ')}; no documented rule orders that tie.` };
  }
  const slot = new Map(round1Order.map((id, i) => [id, i]));
  const order = [...round1Order].sort((a, b) => pct(a, b) || slot.get(b)! - slot.get(a)!);
  return { order };
}
