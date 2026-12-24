import { describe, expect, it } from 'vitest';
import { resolveDraft, type DraftResolution, type DraftSelection } from './picks.js';
import { resolveSwaps, type DraftSwapRule } from './pickSwaps.js';
import { projectStepien } from './stepien.js';
import type { DraftPick } from './trade.js';

// FICTIONAL-TEST-EVIDENCE: bounded 2F1 oracle fixtures, no imported transaction authority.
const firstYear = 2027;
const exchangeYear = 2028;
const originals = ['A', 'B', 'C', 'D', ...Array.from({ length: 26 }, (_, i) => `T${i}`)];
const rankings = [
  ['A', 'B', 'C'], ['A', 'C', 'B'], ['B', 'A', 'C'],
  ['B', 'C', 'A'], ['C', 'A', 'B'], ['C', 'B', 'A'],
];
const preferences: DraftSwapRule['preference'][] = ['MOST_FAVORABLE', 'LEAST_FAVORABLE'];
const directions = preferences.flatMap(first => preferences.map(second => ({ first, second })));
const pickId = (original: string, year = exchangeYear) => `${year}-R1-${original}`;

function inventory(): DraftPick[] {
  // Explicit complete 30-original, seven-draft inventory prevents resolveDraft's missing-pick synthesis
  // from making an incomplete projector fixture look supported. An unrelated 2029 first is traded away.
  return Array.from({ length: 7 }, (_, i) => originals.map(original => ({
    id: pickId(original, firstYear + i), draftYear: firstYear + i, round: 1 as const,
    originalOwnerId: original,
    currentOwnerId: original === 'A' && firstYear + i === 2029 ? 'D' : original,
  }))).flat();
}

function pair(first: DraftSwapRule['preference'], second: DraftSwapRule['preference'],
  laterHolder = 'C', laterPool = ['A', 'C']): DraftSwapRule[] {
  return [
    { id: 'z-first', holderTeamId: 'B', pickIds: ['A', 'B'].map(t => pickId(t)), preference: first, priority: 1 },
    { id: 'a-second', holderTeamId: laterHolder, pickIds: laterPool.map(t => pickId(t)), preference: second, priority: 2 },
  ];
}

const fullOrder = (ranking: readonly string[]) => [...ranking, ...originals.filter(t => !ranking.includes(t))];
const holders = (selections: readonly DraftSelection[]) => Object.fromEntries(originals.map(team =>
  [team, selections.filter(s => s.round === 1 && s.ownerId === team).length]));

function actualBranch(picks: readonly DraftPick[], swaps: readonly DraftSwapRule[], ranking: readonly string[]) {
  const order = fullOrder(ranking);
  const before = resolveDraft(exchangeYear, order, [], picks);
  expect(before.selections).toHaveLength(30);
  expect(before.selections.every(s => s.pickId !== undefined)).toBe(true);
  const direct = structuredClone(before);
  resolveSwaps(direct, swaps);
  const resolved = resolveDraft(exchangeYear, order, [], picks, { swaps });
  // Both public materialization and the actual in-memory evaluator are the oracle, never copied swap logic.
  expect(direct).toEqual(resolved);
  return { before, resolved };
}

function aggregateOracle(picks: readonly DraftPick[], swaps: readonly DraftSwapRule[]) {
  const violations: { teamId: string; years: [number, number] }[] = [];
  let evaluable = 0;
  let unresolved = 0;
  for (const ranking of rankings) {
    const years: DraftResolution[] = [];
    for (let year = firstYear; year <= firstYear + 6; year++) {
      const result = resolveDraft(year, fullOrder(ranking), [], picks, { swaps: year === exchangeYear ? swaps : [] });
      expect(result.warnings).toEqual([]);
      expect(result.selections.every(s => s.pickId !== undefined)).toBe(true);
      years.push(result);
    }
    if (years.some(r => r.unresolved.length > 0)) { unresolved++; continue; }
    evaluable++;
    for (let i = 1; i < years.length; i++) {
      for (const teamId of originals) {
        if (years[i - 1]!.selections.some(s => s.ownerId === teamId) || years[i]!.selections.some(s => s.ownerId === teamId)) continue;
        const precedingYear = firstYear + i - 1;
        if (!violations.some(v => v.teamId === teamId && v.years[0] === precedingYear)) {
          violations.push({ teamId, years: [precedingYear, precedingYear + 1] });
        }
      }
    }
  }
  return { violations, evaluable, unresolved };
}

describe('bounded correlated overlapping exchanges (2F1)', () => {
  it('proves an unprotected component alongside same-year outside protection', () => {
    const picks = inventory().map(p => p.id === pickId('D')
      ? { ...p, currentOwnerId: 'A', protection: { kind: 'TOP_N' as const, n: 15 }, ifProtected: { kind: 'EXTINGUISH' as const } }
      : p);
    const swaps = pair('MOST_FAVORABLE', 'LEAST_FAVORABLE');
    // D can occupy slot 1 or 30 independently of every ABC relative ranking.
    for (const ranking of rankings) {
      for (const dFirst of [false, true]) {
        const outside = originals.filter(t => t !== 'D' && !ranking.includes(t));
        const order = dFirst ? ['D', ...ranking, ...outside] : [...ranking, ...outside, 'D'];
        const resolved = resolveDraft(exchangeYear, order, [], picks, { swaps });
        expect(resolved.unresolved).toEqual([]);
        expect(resolved.resolutions.find(r => r.pickId === pickId('D'))?.outcome)
          .toBe(dFirst ? 'PROTECTED' : 'CONVEYED');
      }
    }
    expect(projectStepien(picks, firstYear, originals, swaps)).toEqual({ violations: [], unavailable: null });
  });

  it.each([false, true])('refuses ordinary protected overlapping members even without retention (self-owned=%s)', selfOwned => {
    const picks = inventory().map(p => p.id === pickId('A')
      ? { ...p, currentOwnerId: selfOwned ? 'A' : 'D', protection: { kind: 'TOP_N' as const, n: 0 } }
      : p);
    expect(projectStepien(picks, firstYear, originals, pair('MOST_FAVORABLE', 'LEAST_FAVORABLE')).unavailable)
      .toBeTruthy();
  });

  it.each(directions)('matches all six executable rankings for $first then $second without input mutation', ({ first, second }) => {
    const picks = inventory();
    const swaps = pair(first, second);
    const snapshot = JSON.stringify({ picks, swaps });
    expect(rankings).toHaveLength(6);
    const exercised = new Set<boolean>();
    for (const ranking of rankings) {
      const { before, resolved } = actualBranch(picks, swaps, ranking);
      expect(resolved.unresolved).toEqual([]);
      expect(resolved.swapResolutions).toHaveLength(2);
      expect(resolved.swapResolutions.map(e => e.ruleId)).toEqual(['z-first', 'a-second']);
      expect(holders(resolved.selections)).toEqual(holders(before.selections));
      exercised.add(resolved.swapResolutions[0]!.exercised);
      expect(actualBranch([...picks].reverse(), [...swaps].reverse(), ranking).resolved).toEqual(resolved);
    }
    expect([...exercised].sort()).toEqual([false, true]); // preferred-already-held and an exercised branch
    const oracle = aggregateOracle(picks, swaps);
    expect(oracle).toEqual({ violations: [], evaluable: 6, unresolved: 0 });
    expect(projectStepien(picks, firstYear, originals, swaps)).toEqual({ violations: oracle.violations, unavailable: null });
    expect(projectStepien([...picks].reverse(), firstYear, [...originals].reverse(), [...swaps].reverse()))
      .toEqual({ violations: [], unavailable: null });
    const renamed = swaps.map((r, i) => ({ ...r, id: i === 0 ? 'a-first' : 'z-second' }));
    expect(projectStepien(picks, firstYear, originals, renamed)).toEqual({ violations: [], unavailable: null });
    expect(JSON.stringify({ picks, swaps })).toBe(snapshot);
  });

  it.each(directions)('refuses any feasible later-holder failure after $first then $second and proves whole-component rollback', ({ first, second }) => {
    const picks = inventory();
    const swaps = pair(first, second, 'A');
    let valid = 0;
    let rolledBack = 0;
    for (const ranking of rankings) {
      const { before, resolved } = actualBranch(picks, swaps, ranking);
      if (!resolved.unresolved.length) {
        valid++;
        expect(resolved.swapResolutions).toHaveLength(2);
        expect(holders(resolved.selections)).toEqual(holders(before.selections));
      } else {
        rolledBack++;
        expect(resolved.unresolved).toHaveLength(2);
        expect(resolved.unresolved.every(u => /exactly one.*at its turn/i.test(u.reason))).toBe(true);
        expect(resolved.unresolved.every(u => u.pickIds.join(',') === ['A', 'B', 'C'].map(t => pickId(t)).join(','))).toBe(true);
        expect(resolved.selections).toEqual(before.selections);
        expect(resolved.swapResolutions).toEqual([]);
      }
    }
    expect({ valid, rolledBack }).toEqual({ valid: 3, rolledBack: 3 });
    expect(aggregateOracle(picks, swaps)).toMatchObject({ evaluable: 3, unresolved: 3 });
    const projected = projectStepien(picks, firstYear, originals, swaps);
    expect(projected.unavailable).toBeTruthy();
    expect(projectStepien([...picks].reverse(), firstYear, originals, [...swaps].reverse()).unavailable).toBeTruthy();
  });

  it.each(directions)('evaluates changed holders instead of pre-exchange ownership for $first then $second', ({ first, second }) => {
    const picks = inventory();
    // A initially owns NONE of B/C. When the first exchange returns B to A, A has exactly one
    // asset at its later turn. Other rankings leave no held asset and roll the whole component back.
    const swaps = pair(first, second, 'A', ['B', 'C']);
    let becameValid = 0;
    let remainedInvalid = 0;
    for (const ranking of rankings) {
      const { before, resolved } = actualBranch(picks, swaps, ranking);
      expect(before.selections.filter(s => swaps[1]!.pickIds.includes(s.pickId!) && s.ownerId === 'A')).toHaveLength(0);
      if (resolved.unresolved.length) {
        remainedInvalid++;
        expect(resolved.selections).toEqual(before.selections);
        expect(resolved.swapResolutions).toEqual([]);
      } else {
        becameValid++;
        expect(resolved.swapResolutions[0]!.exercised).toBe(true);
        expect(resolved.swapResolutions[1]!.returnedPickId).toBe(pickId('B'));
        expect(holders(resolved.selections)).toEqual(holders(before.selections));
      }
    }
    expect({ becameValid, remainedInvalid }).toEqual({ becameValid: 3, remainedInvalid: 3 });
    expect(projectStepien(picks, firstYear, originals, swaps).unavailable).toBeTruthy();
  });

  it('matches a real adjacent-year oracle gap and its acquired-first cure after proving the component', () => {
    const swaps = pair('MOST_FAVORABLE', 'LEAST_FAVORABLE');
    const picks = inventory().map(p => p.id === pickId('A', 2030) ? { ...p, currentOwnerId: 'D' } : p);
    const gap = { teamId: 'A', years: [2029, 2030] as [number, number] };
    const oracle = aggregateOracle(picks, swaps);
    expect(oracle).toEqual({ violations: [gap], evaluable: 6, unresolved: 0 });
    expect(projectStepien(picks, firstYear, originals, swaps)).toEqual({ violations: [gap], unavailable: null });
    const cured = picks.map(p => p.id === pickId('D', 2030) ? { ...p, currentOwnerId: 'A' } : p);
    expect(aggregateOracle(cured, swaps)).toEqual({ violations: [], evaluable: 6, unresolved: 0 });
    expect(projectStepien(cured, firstYear, originals, swaps)).toEqual({ violations: [], unavailable: null });
  });

  it('charges ranking evaluations to the existing shared work budget rather than only counting ordinary masks', () => {
    const picks = inventory();
    // Three disjoint, individually supported two-rule/three-asset components in 2028.
    const groups = [['A', 'B', 'C'], ['D', 'T0', 'T1'], ['T2', 'T3', 'T4']];
    const swaps: DraftSwapRule[] = groups.flatMap(([a, b, c], i) => [
      { id: `component-${i}-first`, holderTeamId: b!, pickIds: [pickId(a!), pickId(b!)], preference: 'MOST_FAVORABLE', priority: 1 },
      { id: `component-${i}-second`, holderTeamId: c!, pickIds: [pickId(a!), pickId(c!)], preference: 'LEAST_FAVORABLE', priority: 2 },
    ]);
    // Twelve OUTSIDE originals carry 2027 TOP_N15/EXTINGUISH claims. Every one of 4096 masks
    // is feasible: at most12 retained picks fit top15 and at most12 conveyed picks fit bottom15.
    // Each mask produces a distinct previous-has-first vector on entry to 2028, preventing the
    // existing visited-state memo from skipping those 4096 current-year component evaluations.
    const protectedOriginals = Array.from({ length: 12 }, (_, i) => `T${i + 5}`);
    const claims = picks.map(p => p.draftYear === firstYear && protectedOriginals.includes(p.originalOwnerId)
      ? { ...p, currentOwnerId: 'OUTSIDE-CREDITOR', protection: { kind: 'TOP_N' as const, n: 15 }, ifProtected: { kind: 'EXTINGUISH' as const } }
      : p);
    expect(new Set(groups.flat()).size).toBe(9);
    expect(groups.flat().every(t => !protectedOriginals.includes(t!))).toBe(true);
    expect(claims.filter(p => p.protection !== undefined)).toHaveLength(12);
    // No swaps:4096 masks +4096 next-year masks +5 shared later years =8197 work units.
    // Adding six ranking evaluations for each of3 components per next-year mask needs81925,
    // beyond the unchanged65536 shared limit. Omitting ranking charges would incorrectly pass.
    expect(projectStepien(claims, firstYear, originals)).toEqual({ violations: [], unavailable: null });
    expect(projectStepien(claims, firstYear, originals, swaps).unavailable).toMatch(/budget/i);
  });

  it('rechecks exchange-year holders after an actual preceding-year rollover changes the explicit target', () => {
    const swaps = pair('MOST_FAVORABLE', 'LEAST_FAVORABLE');
    const picks = inventory().map(p => p.id === pickId('B', firstYear)
      ? { ...p, currentOwnerId: 'D', protection: { kind: 'TOP_N' as const, n: 30 }, ifProtected: { kind: 'ROLLOVER' as const } }
      : p);
    // With initial saved 2028 holders the pair is executable in all six rankings.
    for (const ranking of rankings) expect(actualBranch(picks, swaps, ranking).resolved.unresolved).toEqual([]);
    const closing = resolveDraft(firstYear, originals, [], picks);
    expect(closing.warnings).toEqual([]);
    expect(closing.created).toHaveLength(1);
    expect(closing.created[0]).toMatchObject({ draftYear: exchangeYear, originalOwnerId: 'B', currentOwnerId: 'D' });
    // Apply the actual resolver's returned creditor to the explicit, stable-ID next-year target,
    // matching the established projection/runtime rollover replacement contract (no synthetic asset).
    const carried = picks.map(p => p.id === pickId('B') ? { ...p, currentOwnerId: closing.created[0]!.currentOwnerId } : p);
    for (const ranking of rankings) {
      const { before, resolved } = actualBranch(carried, swaps, ranking);
      expect(resolved.unresolved).toHaveLength(2);
      expect(resolved.unresolved.every(u => /exactly one.*at its turn/i.test(u.reason))).toBe(true);
      expect(resolved.selections).toEqual(before.selections);
      expect(resolved.swapResolutions).toEqual([]);
    }
    expect(projectStepien(picks, firstYear, originals, swaps).unavailable).toBeTruthy();
  });

  it('keeps an ordinary protected member retained in a feasible branch unavailable, separately from U15', () => {
    const swaps = pair('MOST_FAVORABLE', 'LEAST_FAVORABLE');
    expect(swaps.every(r => r.protection === undefined)).toBe(true);
    const picks = inventory().map(p => p.id === pickId('A')
      ? { ...p, currentOwnerId: 'D', protection: { kind: 'TOP_N' as const, n: 1 }, ifProtected: { kind: 'EXTINGUISH' as const } }
      : p);
    let protectedBranches = 0;
    let executableBranches = 0;
    for (const ranking of rankings) {
      const { before, resolved } = actualBranch(picks, swaps, ranking);
      if (resolved.unresolved.length) {
        protectedBranches++;
        expect(resolved.resolutions).toContainEqual(expect.objectContaining({ pickId: pickId('A'), outcome: 'PROTECTED', slot: 1 }));
        expect(resolved.unresolved).toHaveLength(2);
        expect(resolved.unresolved.every(u => /protected retention/i.test(u.reason))).toBe(true);
        expect(resolved.selections).toEqual(before.selections);
        expect(resolved.swapResolutions).toEqual([]);
      } else {
        executableBranches++;
        expect(resolved.swapResolutions).toHaveLength(2);
        expect(holders(resolved.selections)).toEqual(holders(before.selections));
      }
    }
    expect({ protectedBranches, executableBranches }).toEqual({ protectedBranches: 2, executableBranches: 4 });
    expect(projectStepien(picks, firstYear, originals, swaps).unavailable).toBeTruthy();
  });

  it.each(['frozen member', 'missing member', 'equal priorities', 'mixed year'] as const)
    ('keeps %s unavailable without mutating either input order', failure => {
      let picks = inventory();
      const swaps = pair('MOST_FAVORABLE', 'LEAST_FAVORABLE');
      if (failure === 'frozen member') picks = picks.map(p => p.id === pickId('B') ? { ...p, frozen: true } : p);
      if (failure === 'missing member') picks = picks.filter(p => p.id !== pickId('B'));
      if (failure === 'equal priorities') swaps[1]!.priority = swaps[0]!.priority;
      if (failure === 'mixed year') swaps[1] = { ...swaps[1]!, pickIds: [pickId('A'), pickId('C', 2029)] };
      // Each fixture changes just the named validity condition in an otherwise supported pair.
      const canonical = resolveDraft(exchangeYear, originals, [], picks, { swaps });
      const reason = failure === 'frozen member' ? /frozen/i : failure === 'equal priorities' ? /precedence/i : /missing/i;
      expect(canonical.unresolved).toHaveLength(2);
      expect(canonical.unresolved.every(u => reason.test(u.reason))).toBe(true);
      expect(canonical.swapResolutions).toEqual([]);
      const snapshot = JSON.stringify({ picks, swaps });
      expect(projectStepien(picks, firstYear, originals, swaps).unavailable).toBeTruthy();
      expect(projectStepien([...picks].reverse(), firstYear, originals, [...swaps].reverse()).unavailable).toBeTruthy();
      expect(JSON.stringify({ picks, swaps })).toBe(snapshot);
    });

  it.each([false, true])('preserves disjoint exchange compatibility with U15 guard=%s', protectedExchange => {
    const picks = inventory();
    const swaps: DraftSwapRule[] = [
      { id: 'disjoint-AB', holderTeamId: 'B', pickIds: [pickId('A'), pickId('B')], preference: 'MOST_FAVORABLE', priority: 1 },
      { id: 'disjoint-CD', holderTeamId: 'D', pickIds: [pickId('C'), pickId('D')], preference: 'LEAST_FAVORABLE', priority: 1 },
    ];
    if (protectedExchange) swaps[0]!.protection = { pickId: pickId('A'), protection: { kind: 'TOP_N', n: 4 },
      outcome: 'NO_EXCHANGE', sourceRef: 'FICTIONAL-TEST-EVIDENCE: disjoint protected -> no exchange' };
    for (const ranking of rankings) {
      const { before, resolved } = actualBranch(picks, swaps, ranking);
      expect(resolved.unresolved).toEqual([]);
      expect(resolved.swapResolutions).toHaveLength(2);
      expect(holders(resolved.selections)).toEqual(holders(before.selections));
      if (protectedExchange) expect(resolved.swapResolutions.find(r => r.ruleId === 'disjoint-AB')).toMatchObject({ outcome: 'PROTECTED_NO_EXCHANGE' });
    }
    expect(projectStepien(picks, firstYear, originals, swaps)).toEqual({ violations: [], unavailable: null });
  });

  it('refuses a larger class (six ABC orders with D fixed, not an exhaustive four-asset oracle)', () => {
    const picks = inventory();
    const swaps = pair('MOST_FAVORABLE', 'MOST_FAVORABLE');
    swaps.push({ id: 'third', holderTeamId: 'D', pickIds: ['A', 'D'].map(t => pickId(t)), preference: 'MOST_FAVORABLE', priority: 3 });
    for (const ranking of rankings) expect(actualBranch(picks, swaps, ranking).resolved.unresolved).toEqual([]);
    expect(projectStepien(picks, firstYear, originals, swaps).unavailable).toBeTruthy();
  });

  it('keeps overlapping U15 participation guards unavailable until joint actual-slot feasibility is proved', () => {
    const picks = inventory();
    const swaps = pair('MOST_FAVORABLE', 'LEAST_FAVORABLE');
    swaps[0]!.protection = { pickId: pickId('A'), protection: { kind: 'TOP_N', n: 4 },
      outcome: 'NO_EXCHANGE', sourceRef: 'FICTIONAL-TEST-EVIDENCE: protected -> no exchange' };
    for (const ranking of rankings) {
      const resolved = actualBranch(picks, swaps, ranking).resolved;
      expect(resolved.unresolved).toEqual([]);
      expect(resolved.swapResolutions[0]).toMatchObject({ outcome: 'PROTECTED_NO_EXCHANGE', exercised: false });
    }
    // Moving the same relative rankings to slots28/29/30 takes every A branch outside top4.
    for (const ranking of rankings) {
      const order = [...originals.filter(t => !ranking.includes(t)), ...ranking];
      const resolved = resolveDraft(exchangeYear, order, [], picks, { swaps });
      expect(resolved.unresolved).toEqual([]);
      expect(resolved.swapResolutions[0]).toMatchObject({ outcome: 'PROTECTION_NOT_TRIGGERED' });
    }
    // 2F1 U15: every joint actual-slot branch (inside and outside top4) executes, so counts are proved.
    expect(projectStepien(picks, firstYear, originals, swaps)).toEqual({ unavailable: null, violations: aggregateOracle(picks, pair('MOST_FAVORABLE', 'LEAST_FAVORABLE')).violations });
  });

  it('U15 guard branches change later-turn legality: always-protected proves, a reachable unprotected bad turn refuses', () => {
    const picks = inventory();
    const guarded = (n: number) => {
      const swaps = pair('MOST_FAVORABLE', 'MOST_FAVORABLE', 'A', ['A', 'C']);
      swaps[0]!.protection = { pickId: pickId('A'), protection: { kind: 'TOP_N', n }, outcome: 'NO_EXCHANGE', sourceRef: 'FICTIONAL-TEST-EVIDENCE: protected -> no exchange' };
      return swaps;
    };
    // Unguarded, some rankings move A's only pool asset away before its turn.
    expect(projectStepien(picks, firstYear, originals, pair('MOST_FAVORABLE', 'MOST_FAVORABLE', 'A', ['A', 'C'])).unavailable).toBeTruthy();
    // TOP_N 30: no exchange in every branch, so A still holds A at its turn: every real branch executes.
    for (const ranking of rankings) expect(actualBranch(picks, guarded(30), ranking).resolved.unresolved).toEqual([]);
    expect(projectStepien(picks, firstYear, originals, guarded(30)).unavailable).toBeNull();
    // TOP_N 4: A outside the top four is reachable, and there the bad ranking turn is real.
    const late = [...originals.filter(t => !['A', 'B', 'C'].includes(t)), 'A', 'B', 'C']; // B takes the better A, then A holds neither A nor C
    expect(resolveDraft(exchangeYear, late, [], picks, { swaps: guarded(4) }).unresolved.length).toBeGreaterThan(0);
    expect(projectStepien(picks, firstYear, originals, guarded(4)).unavailable).toBeTruthy();
  });

  it('two slot-1 guards over one component refuse without mutating inputs', () => {
    const picks = inventory();
    const swaps = pair('MOST_FAVORABLE', 'MOST_FAVORABLE', 'A', ['A', 'C']);
    const top1 = (t: string) => ({ pickId: pickId(t), protection: { kind: 'TOP_N' as const, n: 1 }, outcome: 'NO_EXCHANGE' as const, sourceRef: 'FICTIONAL-TEST-EVIDENCE' });
    swaps[0]!.protection = top1('A'); swaps[1]!.protection = top1('C');
    const before = JSON.stringify(swaps);
    const p = projectStepien(picks, firstYear, originals, swaps);
    expect(JSON.stringify(swaps)).toBe(before);
    // A in slot 1 blocks the first exchange (A keeps A); otherwise B may take A, then A's turn can fail -> refused.
    expect(p.unavailable).toBeTruthy();
  });
});
