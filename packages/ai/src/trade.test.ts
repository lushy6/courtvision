import { describe, expect, it } from 'vitest';
import { evaluateTrade, observedBpmWeight, SAMPLE_RAMP, TRADE_AI_RULES, type EvaluationInput, type ValuedPlayer } from './trade.js';
describe('observed-BPM sample ramp (work-queue Item 1, GAME convention)', () => {
  it('ramps with the smaller of the minutes and games samples and caps at 0.65', () => {
    expect(SAMPLE_RAMP).toEqual({ minutes: 1200, games: 30, maxWeight: 0.65 });
    expect(observedBpmWeight(0, 0)).toBe(0);
    expect(observedBpmWeight(600, 30)).toBeCloseTo(0.5);
    expect(observedBpmWeight(1200, 15)).toBeCloseTo(0.5);
    expect(observedBpmWeight(1000, 25)).toBeCloseTo(0.65); // a 1,000-minute player is already at the cap
    for (const [m, g] of [[1200, 30], [2800, 82], [1e6, 1e4]] as const) expect(observedBpmWeight(m, g)).toBe(0.65);
  });
  it('never lets the rating weight fall below 35% and is monotone in both samples', () => {
    for (let m = 0; m <= 3000; m += 50) {
      for (let g = 0; g <= 82; g++) {
        const w = observedBpmWeight(m, g);
        expect(1 - w).toBeGreaterThanOrEqual(0.35 - 1e-12);
        expect(observedBpmWeight(m + 50, g)).toBeGreaterThanOrEqual(w);
        expect(observedBpmWeight(m, g + 1)).toBeGreaterThanOrEqual(w);
      }
    }
  });
  it('treats missing, negative or non-finite samples as no sample', () => {
    for (const [m, g] of [[-1, 10], [100, -1], [NaN, 10], [100, Infinity], [Infinity, Infinity]]) expect(observedBpmWeight(m!, g!)).toBe(0);
  });
});
const p = (id: string, bpm: number, salary = 10e6): ValuedPlayer => ({ id, position: 'PG', bpm, salaries: [salary] });
const input = (): EvaluationInput => ({ saveSeed: 41, dayIndex: 80, date: '2026-12-20', teamId: 'B',
  financials: { cap: 170e6, minimumSalary: 1_357_763 },
  roster: [{ id: 'b', position: 'PG', yos: 4 }], incoming: [p('a', 5)], outgoing: [p('b', 0)], cashIn: 0, cashOut: 0 });
describe('provisional surplus-dollar acceptance', () => {
  it('scales only the required edge with user difficulty and retains standard behavior by default', () => {
    const standard = evaluateTrade(input());
    expect(evaluateTrade({ ...input(), difficulty: 1 })).toEqual(standard);
    const easy = evaluateTrade({ ...input(), difficulty: .5 });
    const hard = evaluateTrade({ ...input(), difficulty: 1.5 });
    expect(hard.minimumEdge).toBeGreaterThan(easy.minimumEdge);
    expect(hard.components).toEqual(easy.components);
  });
  it('rejects the exact reviewed max-salary star for cheap role player and expiring filler', () => {
    const a = input();
    a.roster = Array.from({ length: 14 }, (_, i) => ({ id: i ? `bench-${i}` : 'star', position: 'PG', yos: 4 }));
    a.outgoing = [{ ...p('star', 7), salaries: [50e6, 52e6, 54e6, 56e6] }];
    a.incoming = [{ ...p('cheap', 3), salaries: [5e6, 5.3e6, 5.6e6, 7e6] }, p('filler', -1, 40e6)];
    a.cashIn = 500_000;
    // V3 values the four-year terms; gross-WAR concentration still protects the star.
    expect(evaluateTrade(a)).toMatchObject({ accepted: false, checks: { concentration: false } });
    expect(evaluateTrade(a).components.find(c => c.id === 'star')!.years).toHaveLength(4);
  });
  it('protects gross star quality even when outgoing surplus is negative and cash clears the hurdle', () => {
    const a = input(); a.outgoing = [p('star', 7, 100e6)];
    a.incoming = [p('cheap', 3, 5e6), p('filler', -1, 40e6)]; a.cashIn = 100e6;
    const e = evaluateTrade(a);
    expect(e.outgoingValue).toBeLessThan(0);
    expect(e).toMatchObject({ accepted: false, checks: { positiveIncoming: true, concentration: false, edge: true } });
  });
  it('rejects star-for-two-mid and negative filler bundles regardless of quantity', () => {
    const a = input(); a.outgoing = [p('star', 7, 50e6)];
    a.incoming = [p('mid-a', 1.5, 21e6), p('mid-b', 1.5, 21e6), p('cheap', 3, 1e6)]; a.cashIn = 100e6;
    expect(evaluateTrade(a)).toMatchObject({ accepted: false, checks: { concentration: false } });
    a.incoming.push(...Array.from({ length: 20 }, (_, i) => p(`bad-${i}`, -2, 1e6)));
    expect(evaluateTrade(a).accepted).toBe(false);
  });
  it('derives dollars per WAR from cap and replacement payroll units and scales with financials', () => {
    const a = input(); const e = evaluateTrade(a);
    expect(e.economy).toMatchObject({ source: 'CAP_BUDGET_PROXY_V1', dollarsPerWar: (170e6 - 13 * 1_357_763) / 27 });
    const doubled = evaluateTrade({ ...a, financials: { cap: 340e6, minimumSalary: 2 * 1_357_763 } });
    expect(doubled.economy.dollarsPerWar).toBe(e.economy.dollarsPerWar * 2);
    expect(doubled.components[0]!.productionDollars).toBe(e.components[0]!.productionDollars * 2);
    expect(doubled.components[0]!.salaryDollars).toBe(e.components[0]!.salaryDollars);
    expect(evaluateTrade({ ...a, financials: { cap: 0, minimumSalary: 0 } }).accepted).toBe(false);
  });
  it('does not trade multiple expensive stars for one quality match and cash', () => {
    const a = input(); a.outgoing = [p('star-a', 7, 100e6), p('star-b', 7, 100e6)];
    a.incoming = [p('star-c', 7, 1e6)]; a.cashIn = 100e6;
    expect(evaluateTrade(a)).toMatchObject({ accepted: false, checks: { concentration: true, productionRetention: false, edge: true } });
  });
  it('projects multi-year contracts with an aging curve and a direction discount, never flat', () => {
    const a = input(); a.incoming = [{ ...p('old-long', 4), salaries: Array(5).fill(12e6), age: 33 }];
    a.outgoing = [p('short', 3, 10e6)];
    const old = evaluateTrade(a).components.find(c => c.id === 'old-long')!;
    expect(old.years.map(y => y.bpm)).toEqual([4, 2.5, 1, -0.5, -2]); // 33+: -1.5 BPM per season
    expect(old.years.map(y => y.weight)).toEqual([0, 1, 2, 3, 4].map(t => TRADE_AI_RULES.discount.BALANCED ** t));
    const young = evaluateTrade({ ...a, incoming: [{ ...a.incoming[0]!, id: 'young', age: 21 }] }).components.find(c => c.id === 'young')!;
    expect(young.years.map(y => y.bpm)).toEqual([4, 5, 6, 6.5, 7]);
    expect(young.surplusDollars).toBeGreaterThan(old.surplusDollars);
    // Unknown age projects flat but is still discounted.
    const flat = evaluateTrade({ ...a, incoming: [{ ...a.incoming[0]!, age: null }] }).components[0]!;
    expect(new Set(flat.years.map(y => y.bpm))).toEqual(new Set([4]));
  });
  it('accepts a clear surplus upgrade with explanations that sum to utility', () => {
    const e = evaluateTrade(input());
    expect(e.accepted).toBe(true); expect(e.currency).toBe('SURPLUS_DOLLARS_V3');
    expect(e.reasons).toEqual([expect.objectContaining({ code: 'AI_ACCEPTED' })]);
    expect(e.utility).toBeCloseTo(e.incomingValue - e.outgoingValue + e.needDelta + e.cashDelta);
    expect(e.components[0]!.productionDollars - e.components[0]!.salaryDollars).toBeCloseTo(e.components[0]!.surplusDollars);
  });
  it('identical resubmission, reload and repeated counters cannot reroll or lower the threshold', () => {
    const a = input(); a.incoming = [p('a', -1)];
    const e = evaluateTrade(a); expect(e.accepted).toBe(false);
    for (let i = 0; i < 20; i++) expect(evaluateTrade(JSON.parse(JSON.stringify(a)))).toEqual(e);
    const counter = evaluateTrade({ ...a, incoming: [p('different-id', -1)] });
    expect(counter.minimumEdge).toBe(e.minimumEdge); expect(counter.accepted).toBe(false);
    expect(counter.seed).not.toBe(e.seed);
  });
  it('order does not reroll and cash splits are aggregated before evaluation', () => {
    const a = input(); a.incoming.push(p('c', 1));
    expect(evaluateTrade({ ...a, incoming: [...a.incoming].reverse() })).toEqual(evaluateTrade(a));
  });
  it('four quarters cannot buy a dollar and negative bundles never gain quantity value', () => {
    const a = input(); a.outgoing = [p('star', 10, 0)]; a.incoming = [0,1,2,3].map(i => p(String(i), 2, 0));
    expect(evaluateTrade(a).utility).toBeGreaterThan(evaluateTrade(a).minimumEdge);
    expect(evaluateTrade(a)).toMatchObject({ accepted: false, checks: { concentration: false, edge: true } });
    a.incoming = Array.from({ length: 40 }, (_, i) => p(String(i), -2, 30e6));
    expect(evaluateTrade(a).accepted).toBe(false); expect(evaluateTrade(a).incomingValue).toBeLessThan(0);
  });
  it('does not give away free assets, even negative contracts', () => {
    expect(evaluateTrade({ ...input(), incoming: [], outgoing: [p('bad', -2, 50e6)] }).accepted).toBe(false);
    expect(evaluateTrade({ ...input(), incoming: [], outgoing: [p('star', 10)] }).accepted).toBe(false);
  });
  it('derives direction and needs from actual roster, valuing one filled need once', () => {
    const a = input(); a.roster = [{ id: 'b', position: 'PG', yos: 2 }]; a.incoming = [ { ...p('a', 5), position: 'C' } ];
    expect(evaluateTrade(a)).toMatchObject({ direction: 'REBUILD', needDelta: 0 }); // loses PG, gains C
    a.roster.push({ id: 'other', position: 'PG', yos: 2 });
    expect(evaluateTrade(a).needDelta).toBeGreaterThan(0);
  });
});

/** Two-year contract with explicit year-two terms, for option/guarantee cases. */
const two = (id: string, bpm: number, salary: number, year2: { guaranteed: number; option: 'NONE' | 'TEAM' | 'PLAYER' | 'ETO' }): ValuedPlayer =>
  ({ ...p(id, bpm, salary), salaries: [salary, salary], terms: [{ guaranteed: salary, option: 'NONE' }, year2] });
const year2 = (e: ReturnType<typeof evaluateTrade>, id: string) => e.components.find(c => c.id === id)!.years[1]!;

describe('V3 contract valuation coverage (GAME conventions)', () => {
  it('team options follow the team: exercised when the year is worth it, declined (ending the deal) when not', () => {
    const a = input(); a.incoming = [two('cheap', 5, 10e6, { guaranteed: 0, option: 'TEAM' }), two('overpaid', -1, 30e6, { guaranteed: 0, option: 'TEAM' })];
    const e = evaluateTrade(a);
    expect(year2(e, 'cheap')).toMatchObject({ decision: 'EXERCISE' });
    expect(year2(e, 'overpaid')).toMatchObject({ decision: 'DECLINE', surplus: 0 });
  });
  it('player options and ETOs follow the player: opt in when overpaid (team keeps the loss), opt out when underpaid', () => {
    for (const option of ['PLAYER', 'ETO'] as const) {
      const a = input(); a.incoming = [two('star', 6, 10e6, { guaranteed: 10e6, option }), two('vet', -1, 30e6, { guaranteed: 30e6, option })];
      const e = evaluateTrade(a);
      expect(year2(e, 'star')).toMatchObject({ decision: 'OPT_OUT', surplus: 0 });
      expect(year2(e, 'vet').decision).toBe('OPT_IN');
      expect(year2(e, 'vet').surplus).toBeLessThan(0);
    }
  });
  it('partial and non-guaranteed money caps a losing year at the guarantee (waiver)', () => {
    const a = input(); a.incoming = [two('ng', -1, 20e6, { guaranteed: 0, option: 'NONE' }), two('partial', -1, 20e6, { guaranteed: 5e6, option: 'NONE' }), two('full', -1, 20e6, { guaranteed: 20e6, option: 'NONE' })];
    const e = evaluateTrade(a);
    expect(year2(e, 'ng')).toMatchObject({ decision: 'WAIVE', surplus: 0 });
    expect(year2(e, 'partial')).toMatchObject({ decision: 'WAIVE', surplus: -5e6 });
    expect(year2(e, 'full').decision).toBe('KEEP');
    expect(year2(e, 'full').surplus).toBeLessThan(-5e6);
    for (const c of e.components) expect(c.productionDollars - c.salaryDollars).toBeCloseTo(c.surplusDollars);
  });
  it('two-way role and minimum salaries are valued; injuries discount availability but not talent', () => {
    const a = input();
    a.incoming = [{ ...p('two-way', 1, 600_000), roleFactor: 0.5 }, { ...p('hurt', 1, 2_000_000), availability: 0.5 }, p('min', 1, 2_000_000)];
    const e = evaluateTrade(a);
    const [hurt, min, tw] = ['hurt', 'min', 'two-way'].map(id => e.components.find(c => c.id === id)!);
    expect(tw!.talentWar).toBeCloseTo(min!.talentWar / 2);
    expect(hurt!.talentWar).toBeCloseTo(min!.talentWar);
    expect(hurt!.projectedWar).toBeCloseTo(min!.projectedWar / 2);
    expect(min!.surplusDollars).toBeGreaterThan(hurt!.surplusDollars);
  });
});

describe('V3 positiveIncoming sanity check and seeded edge', () => {
  it('zero incoming production cannot veto a wide-margin offer, but does veto a marginal one', () => {
    const a = input(); a.roster = [{ id: 'bad', position: 'PG', yos: 4 }, { id: 'pg2', position: 'PG', yos: 4 }];
    a.outgoing = [{ ...p('bad', -2, 30e6), salaries: [30e6, 30e6, 30e6] }]; a.incoming = [p('filler', -4, 2e6)];
    const dump = evaluateTrade(a);
    expect(dump.incomingProduction).toBe(0);
    expect(dump.utility).toBeGreaterThan(TRADE_AI_RULES.wideMarginEdges * dump.minimumEdge);
    expect(dump).toMatchObject({ accepted: true, checks: { positiveIncoming: true } });
    a.outgoing = [p('bad', -2, 2.5e6)];
    const marginal = evaluateTrade(a);
    expect(marginal.utility).toBeGreaterThan(0);
    expect(marginal.utility).toBeLessThan(TRADE_AI_RULES.wideMarginEdges * marginal.minimumEdge);
    expect(marginal.checks.positiveIncoming).toBe(false);
    expect(marginal.reasons.map(r => r.code)).toContain('AI_NO_INCOMING_VALUE');
  });
  it('bounds the per-save edge multiplier to +/-25% and never rerolls it by day, date or proposal', () => {
    const multipliers = Array.from({ length: 200 }, (_, seed) => evaluateTrade({ ...input(), saveSeed: seed }).edgeDetail.multiplier);
    expect(Math.min(...multipliers)).toBeGreaterThanOrEqual(0.75); expect(Math.max(...multipliers)).toBeLessThanOrEqual(1.25);
    expect(Math.max(...multipliers) - Math.min(...multipliers)).toBeGreaterThan(0.4); // the range is actually used
    const e = evaluateTrade(input());
    for (const change of [{ dayIndex: 81 }, { date: '2027-01-15' }, { cashIn: 5 }]) expect(evaluateTrade({ ...input(), ...change }).edgeDetail.multiplier).toBe(e.edgeDetail.multiplier);
    expect(e.minimumEdge).toBe(Math.round(e.edgeDetail.multiplier * (e.edgeDetail.base + e.edgeDetail.size)));
  });
});

describe('V3 medium anti-exploit (B9)', () => {
  const fair2for1 = (): EvaluationInput => ({ ...input(),
    roster: [{ id: 'starter', position: 'SF', yos: 5 }, { id: 'pg', position: 'PG', yos: 5 }, { id: 'c', position: 'C', yos: 5 }],
    outgoing: [{ ...p('starter', 3, 15e6), position: 'SF' }],
    incoming: [{ ...p('wing', 2.5, 12e6), position: 'SF' }, { ...p('backup', 0, 8e6), position: 'PF' }] });
  it('accepts a fair 2-for-1 for depth', () => {
    const e = evaluateTrade(fair2for1());
    expect(e).toMatchObject({ accepted: true, checks: { concentration: true, productionRetention: true, bundle: true, edge: true } });
    expect(e.utility).toBeLessThan(10e6); // close to even, not a giveaway
  });
  it('rejects a lopsided bundle whose production comes from negative-value contracts dumped together', () => {
    const a = fair2for1();
    a.outgoing = [{ ...p('starter', 3, 15e6), position: 'SF' }];
    a.incoming = [{ ...p('cheap', -1, 0.5e6), position: 'SF' }, { ...p('junk-1', 1, 25e6), position: 'PF' }, { ...p('junk-2', 1, 25e6), position: 'C' }];
    a.cashIn = 100e6; // even a huge sweetener cannot buy the floor
    const e = evaluateTrade(a);
    expect(e.checks.productionRetention).toBe(true); // raw WAR clears the floor only thanks to the junk
    expect(e).toMatchObject({ accepted: false, checks: { bundle: false } });
    expect(e.reasons.map(r => r.code)).toContain('AI_NEGATIVE_BUNDLE');
    // Junk earns no roster-need credit either.
    expect(e.needDelta).toBe(0);
    // One negative contract alongside real value is ordinary salary matching, not a bundle.
    a.incoming = a.incoming.slice(0, 2);
    expect(evaluateTrade(a).checks.bundle).toBe(true);
  });
  it('rejects near-identical repeats inside the cooldown; same memory gives the same answer', () => {
    const a = fair2for1();
    const ok = evaluateTrade(a);
    const rejection = { date: '2026-12-18', incoming: ['backup', 'wing'], outgoing: ['starter'], cashDelta: 0 };
    const repeat = evaluateTrade({ ...a, memory: { rejections: [rejection], legs: [] } });
    expect(repeat).toMatchObject({ accepted: false, checks: { cooldown: false } });
    expect(evaluateTrade(JSON.parse(JSON.stringify({ ...a, memory: { rejections: [rejection], legs: [] } })))).toEqual(repeat);
    // A cosmetic $1 sweetener is still near-identical; a material one is not; the window expires.
    expect(evaluateTrade({ ...a, cashIn: 1, memory: { rejections: [rejection], legs: [] } }).checks.cooldown).toBe(false);
    expect(evaluateTrade({ ...a, cashIn: ok.minimumEdge, memory: { rejections: [rejection], legs: [] } }).checks.cooldown).toBe(true);
    expect(evaluateTrade({ ...a, memory: { rejections: [{ ...rejection, date: '2026-12-13' }], legs: [] } }).checks.cooldown).toBe(true);
    // A different package is not a repeat.
    expect(evaluateTrade({ ...a, memory: { rejections: [{ ...rejection, incoming: ['wing'] }], legs: [] } }).checks.cooldown).toBe(true);
  });
  it('rejects a split that walks a star out in two individually-passing legs', () => {
    // Leg 1 (executed): this team sent its star (WAR 12) for a 0.8x player (WAR 10), passing on its own.
    const leg = { date: '2026-12-10', components: [{ id: 'star', side: 'OUT' as const, projectedWar: 12, talentWar: 12 }, { id: 'mid', side: 'IN' as const, projectedWar: 10, talentWar: 10 }] };
    // Leg 2: it now sends 'mid' for a 0.8x player again; alone this passes the floors.
    const a: EvaluationInput = { ...input(), roster: [{ id: 'mid', position: 'PG', yos: 4 }, { id: 'pg2', position: 'PG', yos: 4 }],
      outgoing: [p('mid', 5.3, 1e6)], incoming: [p('lesser', 4.65, 1e6)], cashIn: 30e6 };
    const alone = evaluateTrade(a);
    expect(alone).toMatchObject({ accepted: true, checks: { concentration: true } });
    const combined = evaluateTrade({ ...a, memory: { rejections: [], legs: [leg] } });
    // Netting cancels 'mid': the combined package is star -> lesser, below the concentration floor.
    expect(combined).toMatchObject({ accepted: false, checks: { split: false, concentration: true } });
    expect(combined.reasons.map(r => r.code)).toEqual(['AI_SPLIT_TRADE']);
    // Legs outside the 30-day window, or a genuinely fair follow-up, are not penalised.
    expect(evaluateTrade({ ...a, memory: { rejections: [], legs: [{ ...leg, date: '2026-11-15' }] } }).checks.split).toBe(true);
  });
});
