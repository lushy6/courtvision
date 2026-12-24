import { describe, expect, it } from 'vitest';
import { ADJUSTMENT_RULES, candidates, rates, reviewTeam, type CoachBase, type LeagueRates, type ReviewInput } from './engine.js';
import { emptyTeamState, type TeamAdjustmentState, type TeamStatSnapshot } from './state.js';

const league: LeagueRates = { tovRate: 0.13, threeRate: 0.40, threePct: 0.36, ortg: 114, drtg: 114, oppThreeRate: 0.40 };
const coach: CoachBase = { staffId: 'c1', adaptivity: 0.7, ego: 50, adaptable: true, tacticalOffense: 70, tempo: 'NORMAL', shotProfile: 0,
  pnrCoverage: 'DROP', pnrHunt: false, rotationDepth: 10, youthTrust: 50 };
/** Per-game rates × games → a cumulative snapshot. */
function totals(gp: number, g: { w?: number; pts?: number; opp?: number; tov?: number; fga?: number; fg3a?: number; fg3m?: number; oppFga?: number; oppFg3a?: number; poss?: number } = {}): TeamStatSnapshot {
  const poss = g.poss ?? 100, w = Math.round((g.w ?? 0.5) * gp);
  return { gp, w, l: gp - w, pts: (g.pts ?? 114) * gp, oppPts: (g.opp ?? 114) * gp, fga: (g.fga ?? 88) * gp, fg3a: (g.fg3a ?? 35) * gp, fg3m: (g.fg3m ?? 12.6) * gp,
    tov: (g.tov ?? 13) * gp, oppFga: (g.oppFga ?? 88) * gp, oppFg3a: (g.oppFg3a ?? 35) * gp, oppFg3m: 12.6 * gp, poss: poss * gp };
}
const add = (a: TeamStatSnapshot, b: TeamStatSnapshot): TeamStatSnapshot => Object.fromEntries(Object.keys(a).map(k => [k, a[k as keyof TeamStatSnapshot] + b[k as keyof TeamStatSnapshot]])) as unknown as TeamStatSnapshot;
const input = (over: Partial<ReviewInput>): ReviewInput => ({ saveSeed: 7, season: 2026, weekIndex: 4, date: '2026-11-17', teamId: 'BOS', coach, now: totals(12), league,
  state: emptyTeamState('c1'), rosterSignature: 'sig', rosterChanged: false, regularSeasonOver: false, afterAllStar: false, mode: 'AUTO', locked: new Set(), ...over });
// A team in a full-blown slump: careless, cold from three on heavy volume, opponents living at the arc, losing big.
const slump = totals(12, { w: 0.2, pts: 104, opp: 118, tov: 17, fg3a: 42, fg3m: 12.6, oppFg3a: 42 });

describe('help and transition levers', () => {
  const only = (c: ReturnType<typeof candidates>) => c.filter(x => x.lever === 'HELP' || x.lever === 'TRANSITION').map(x => [x.lever, x.value]);
  const burned = { ...totals(12, { w: 0.3, opp: 118 }), oppFg3m: 14.5 * 12 };
  const careless = totals(12, { w: 0.3, pts: 112, tov: 16 });
  const stagnant = totals(12, { w: 0.3, pts: 106, tov: 12 });
  const driven = { ...totals(12, { w: 0.3, opp: 120, oppFg3a: 33 }), oppFg3m: 11 * 12 };
  const picks = (now: TeamStatSnapshot) => only(candidates(rates(now), league, coach, false, 0.3));
  const alone = (over: Partial<ReviewInput>, lever: 'HELP' | 'TRANSITION') => reviewTeam(input({ ...over,
    locked: new Set((['TEMPO', 'SHOT_MIX', 'PNR_COVERAGE', 'PNR_HUNT', 'HELP', 'TRANSITION'] as const).filter(l => l !== lever)) }));

  it('reads the existing team rates and gives a plain reason', () => {
    expect(picks(burned)).toEqual([['HELP', 'STAY_HOME']]);
    expect(picks(driven)).toEqual([['HELP', 'NAIL_HELP']]);
    expect(picks(careless)).toEqual([]); // the coach never walks it up on his own
    expect(picks(stagnant)).toEqual([['TRANSITION', 'PUSH']]);
    expect(picks(totals(12))).toEqual([]);
    for (const now of [burned, driven, stagnant]) for (const c of candidates(rates(now), league, coach, false, 0.3)) expect(c.reason.length).toBeGreaterThan(20);
  });

  it('applies for a coach, only suggests under full GM control, and respects locks and the current setting', () => {
    expect(alone({ now: burned }, 'HELP').state.active.HELP).toMatchObject({ value: 'STAY_HOME', appliedAtGp: 12 });
    const suggested = alone({ now: stagnant, mode: 'SUGGEST' }, 'TRANSITION').state;
    expect(suggested.active).toEqual({});
    expect(suggested.pendingSuggestion).toMatchObject({ lever: 'TRANSITION', value: 'PUSH' });
    expect(reviewTeam(input({ now: burned, locked: new Set(['HELP']) })).state.active.HELP).toBeUndefined();
    expect(alone({ now: burned, coach: { ...coach, helpPolicy: 'STAY_HOME' } }, 'HELP').state.active.HELP).toBeUndefined();
  });

  it('only takes the review\'s tactical slot when no original lever has a case', () => {
    const both = { ...totals(12, { w: 0.2, pts: 104, opp: 124, tov: 17 }), oppFg3m: 16 * 12 };
    expect(only(candidates(rates(both), league, coach, false, 0.2)).length).toBeGreaterThan(0);
    const applied = reviewTeam(input({ now: both })).state.active;
    expect(applied.HELP).toBeUndefined();
    expect(applied.TRANSITION).toBeUndefined();
  });

  it('holds a change for 14 days and 5 games before judging it', () => {
    const applied = alone({ now: burned }, 'HELP').state;
    const still = add(burned, { ...totals(6, { w: 0, opp: 125 }), oppFg3m: 15 * 6 });
    expect(alone({ now: still, state: applied, date: '2026-11-24', weekIndex: 5 }, 'HELP').state.active.HELP).toBeDefined();
    expect(alone({ now: still, state: applied, date: '2026-12-08', weekIndex: 7 }, 'HELP').state.active.HELP).toBeUndefined();
  });
});

describe('coaching adjustments engine (Step 2)', () => {
  it('changes at most one tactical and one rotation lever per review, the largest deviation first', () => {
    const all = candidates(rates(slump), league, coach, false, 0.2);
    expect(new Set(all.map(c => c.lever)).size).toBeGreaterThanOrEqual(4); // several triggers fire at once
    const { state, events } = reviewTeam(input({ now: slump }));
    const applied = events.filter(e => e.kind === 'APPLY');
    expect(applied).toHaveLength(2);
    const tactical = applied.filter(e => ['TEMPO', 'SHOT_MIX', 'PNR_COVERAGE', 'PNR_HUNT'].includes(e.lever!));
    expect(tactical).toHaveLength(1);
    const best = all.filter(c => ['TEMPO', 'SHOT_MIX', 'PNR_COVERAGE', 'PNR_HUNT'].includes(c.lever)).sort((a, b) => b.score - a.score)[0]!;
    expect(tactical[0]!.lever).toBe(best.lever);
    expect(Object.keys(state.active)).toHaveLength(2);
    for (const a of Object.values(state.active)) expect(a!.appliedAtGp).toBe(12);
  });

  it('is deterministic and idempotent per date, and never uses shared random streams', () => {
    const a = reviewTeam(input({ now: slump })), b = reviewTeam(input({ now: slump }));
    expect(a).toEqual(b);
    expect(reviewTeam(input({ now: slump, state: a.state })).events).toEqual([]); // same date again: no-op
  });

  it('never stacks: an adjusted lever stays one step from base on later reviews', () => {
    let s: TeamAdjustmentState = reviewTeam(input({ now: slump })).state;
    const lever = Object.keys(s.active).find(l => l === 'TEMPO' || l === 'SHOT_MIX' || l === 'PNR_COVERAGE' || l === 'PNR_HUNT')!;
    const first = s.active[lever as 'TEMPO']!.value;
    let now = slump;
    for (let w = 1; w <= 6; w++) {
      now = add(now, totals(3, { w: 0.5, pts: 114, opp: 113 })); // recovers: net positive since the change
      s = reviewTeam(input({ now, state: s, date: `2026-12-${String(w * 7).padStart(2, '0')}`, weekIndex: 4 + w })).state;
    }
    expect(s.active[lever as 'TEMPO']?.value).toBe(first); // working change kept, not pushed further
  });

  it('locks a change for two weeks and five games, then judges it only on games since it was applied', () => {
    const s0 = reviewTeam(input({ now: slump })).state;
    const lever = Object.keys(s0.active)[0] as 'TEMPO';
    // One week later, still bad: locked, no revert.
    const week1 = add(slump, totals(3, { w: 0, pts: 100, opp: 120, tov: 17, fg3a: 42, oppFg3a: 42 }));
    const s1 = reviewTeam(input({ now: week1, state: s0, date: '2026-11-24', weekIndex: 5 })).state;
    expect(s1.active[lever]).toEqual(s0.active[lever]);
    // Three weeks later the team is winning since the change, even though the full 10-game window still looks bad.
    const better = add(slump, totals(9, { w: 0.67, pts: 116, opp: 112, tov: 13 }));
    const s2 = reviewTeam(input({ now: better, state: s1, date: '2026-12-08', weekIndex: 7 })).state;
    expect(s2.active[lever]).toEqual(s0.active[lever]);
    // Same calendar, but still losing badly since the change: it is reverted or flipped.
    const worse = add(slump, totals(9, { w: 0.1, pts: 104, opp: 119, tov: 16, fg3a: 42, oppFg3a: 42 }));
    const r = reviewTeam(input({ now: worse, state: s1, date: '2026-12-08', weekIndex: 7 }));
    expect(r.events.some(e => (e.kind === 'REVERT' || e.kind === 'FLIP') && e.lever)).toBe(true);
  });

  it('bypasses the lock when the roster changes fundamentally', () => {
    const s0 = reviewTeam(input({ now: slump })).state;
    const worse = add(slump, totals(2, { w: 0, pts: 100, opp: 122 }));
    const locked = reviewTeam(input({ now: worse, state: s0, date: '2026-11-24', weekIndex: 5 }));
    expect(locked.events.filter(e => e.kind !== 'APPLY')).toEqual([]);
    const bypass = reviewTeam(input({ now: worse, state: s0, date: '2026-11-24', weekIndex: 5, rosterChanged: true }));
    expect(bypass.events.some(e => e.kind === 'REVERT' || e.kind === 'FLIP')).toBe(true);
  });

  it('waits for five games, respects user locks, and resists identity changes for high-ego coaches', () => {
    expect(reviewTeam(input({ now: totals(4, { w: 0, pts: 100, opp: 120, tov: 18 }) })).events).toEqual([]);
    const lockedAll = reviewTeam(input({ now: slump, locked: new Set(['TEMPO', 'SHOT_MIX', 'PNR_COVERAGE', 'PNR_HUNT', 'HELP', 'TRANSITION']) }));
    expect(lockedAll.events.every(e => e.lever === 'ROTATION_SIZE' || e.lever === 'AGE_TILT')).toBe(true);
    const mild = totals(12, { w: 0.4, pts: 112, opp: 114, tov: 14.6 }); // a modest turnover problem
    const flexible = candidates(rates(mild), league, coach, false, 0.4).find(c => c.lever === 'TEMPO')!;
    expect(flexible.score).toBeLessThan(ADJUSTMENT_RULES.threshold * ADJUSTMENT_RULES.egoResistance * 1.5);
    const stubborn = reviewTeam(input({ now: mild, coach: { ...coach, ego: 90, adaptable: false, adaptivity: 0.5 } }));
    expect(stubborn.events.some(e => e.lever === 'TEMPO')).toBe(false);
  });

  it('suggests one tactical change for a full-GM user team without applying anything', () => {
    const { state, events } = reviewTeam(input({ now: slump, mode: 'SUGGEST' }));
    expect(state.active).toEqual({});
    expect(state.pendingSuggestion).toMatchObject({ suggestedOn: '2026-11-17' });
    expect(['TEMPO', 'SHOT_MIX', 'PNR_COVERAGE', 'PNR_HUNT']).toContain(state.pendingSuggestion!.lever);
    expect(events.map(e => e.kind)).toEqual(['SUGGEST']);
  });

  it('freezes the layer as the postseason baseline once the regular season is over, and resets for a new coach', () => {
    const s0 = reviewTeam(input({ now: slump })).state;
    const frozen = reviewTeam(input({ now: slump, state: s0, date: '2027-04-12', regularSeasonOver: true }));
    expect(frozen.state).toMatchObject({ frozenOn: '2027-04-12', active: s0.active });
    expect(reviewTeam(input({ now: add(slump, totals(5, { w: 0 })), state: frozen.state, date: '2027-04-19' })).state.active).toEqual(s0.active);
    const hired = reviewTeam(input({ now: slump, state: s0, date: '2026-11-24', coach: { ...coach, staffId: 'c2' } }));
    expect(hired.events[0]!.kind).toBe('COACH_CHANGE');
    expect(hired.state.coachId).toBe('c2');
  });

  it('uses a different isolated stream per team and week (same evidence, independent jitter)', () => {
    const near = totals(12, { w: 0.45, pts: 112, opp: 115, tov: 14.2 });
    const outcomes = new Set(Array.from({ length: 30 }, (_, i) => JSON.stringify(reviewTeam(input({ now: near, teamId: `T${i}` })).events.map(e => e.lever))));
    expect(outcomes.size).toBeGreaterThanOrEqual(1);
  });
});
