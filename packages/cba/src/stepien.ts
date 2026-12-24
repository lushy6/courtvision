import type { DraftPick, PickProtection } from './trade.js';
import { resolveSwaps, swapProtectionProblem, type DraftSwapRule } from './pickSwaps.js';
import { isProtected, type DraftResolution } from './picks.js';

export interface StepienProjection {
  violations: { teamId: string; years: [number, number] }[];
  /** Missing/ambiguous evidence or an exhaustive search beyond the supported budget. */
  unavailable: string | null;
}
/**
 * Holder for a first whose ownership is unresolved (ruling P4, PROVISIONAL, needs user review): it
 * counts toward no team. A rollover into such a pick leaves it with nobody, the worst case for both the
 * creditor and the original owner, instead of failing the whole projection as a collision.
 */
export const STEPIEN_UNOWNED = '\u0000UNRESOLVED';

const validProtection =(p: PickProtection | undefined): boolean => !p || p.kind === 'LOTTERY' ||
  (p.kind === 'TOP_N' && Number.isInteger(p.n) && p.n >= 0 && p.n <= 30) ||
  (p.kind === 'RANGE' && Number.isInteger(p.min) && Number.isInteger(p.max) && p.min >= 1 && p.max <= 30 && p.min <= p.max);

/** A joint protection branch must fit distinct slots in ONE draft (bipartite matching). `taken` slots are unavailable. */
function feasible(protectedPicks: readonly DraftPick[], mask: number, taken: ReadonlySet<number> = new Set()): boolean {
  const assigned = new Map<number, number>();
  function place(i: number, seen: Set<number>): boolean {
    for (let slot = 1; slot <= 30; slot++) {
      if (seen.has(slot) || taken.has(slot) || isProtected(protectedPicks[i]!.protection, slot) !== !!(mask & (1 << i))) continue;
      seen.add(slot);
      const prior = assigned.get(slot);
      if (prior === undefined || place(prior, seen)) { assigned.set(slot, i); return true; }
    }
    return false;
  }
  return protectedPicks.every((_,i) => place(i,new Set()));
}

/**
 * League Constitution 7.03: test every possible future ownership outcome, never actual pick order.
 * Rollovers are sequential obligations, not independent claims on both years. Exchange swaps
 * conserve each team's pick count after every supported ranking proves executable.
 * Unsupported conditional/overlapping swap pools fail closed.
 * Missing unencumbered records are NOT synthesized; callers supply the full future inventory.
 */
export function projectStepien(picks: readonly DraftPick[], nextDraftYear: number, teamIds: readonly string[], swaps: readonly DraftSwapRule[] = []): StepienProjection {
  const result: StepienProjection = { violations: [], unavailable: null };
  const fail = (reason: string) => { result.unavailable ??= reason; };
  const last = nextDraftYear + 6;
  if (!Number.isSafeInteger(nextDraftYear)) return { ...result, unavailable:'Invalid draft horizon' };
  const inventory = picks.filter(p => p.round === 1 && p.draftYear >= nextDraftYear && p.draftYear <= last).map(p=>({...p}));
  if (new Set(inventory.map(p=>p.id)).size !== inventory.length || new Set(inventory.map(p=>`${p.draftYear}:${p.originalOwnerId}`)).size !== inventory.length) return {...result,unavailable:'Duplicate first-round assets require explicit precedence'};
  for (const s of swaps) {
    const assets = s.pickIds.map(id=>inventory.find(p=>p.id===id));
    if (!s.id || swaps.filter(r=>r.id===s.id).length !== 1 || !Number.isFinite(s.priority) ||
      !['MOST_FAVORABLE','LEAST_FAVORABLE'].includes(s.preference) || assets.length < 2 ||
      new Set(s.pickIds).size !== assets.length || assets.some(p=>!p) || new Set(assets.map(p=>p!.draftYear)).size !== 1)
      return {...result,unavailable:'Missing, duplicate or mixed-year swap assets require explicit supported rules'};
    if (assets.some(p => p?.frozen)) return { ...result, unavailable: 'Frozen picks cannot be included in any swap' };
    // U15: a sourced "protected -> no exchange" branch keeps every asset with its holder, so like an
    // exercised exchange it preserves each team's count in BOTH branches. Any other form stays unavailable.
    const problem = swapProtectionProblem(s);
    if (problem) return { ...result, unavailable: problem };
  }
  // Partition transitively: a later rule can join two previously separate pools.
  const pending = [...swaps];
  const components: { rules: DraftSwapRule[]; ids: string[]; year: number }[] = [];
  while (pending.length) {
    const rules = [pending.shift()!];
    const ids = new Set(rules[0]!.pickIds);
    for (let changed = true; changed;) {
      changed = false;
      for (let i = pending.length - 1; i >= 0; i--) {
        if (!pending[i]!.pickIds.some(id => ids.has(id))) continue;
        const rule = pending.splice(i, 1)[0]!;
        rules.push(rule); rule.pickIds.forEach(id => ids.add(id)); changed = true;
      }
    }
    // 2F1: two distinctly ordered rules over three assets; U15 NO_EXCHANGE guards are proved by joint actual slots.
    if (rules.length > 1 && (rules.length !== 2 || ids.size !== 3 || rules[0]!.priority === rules[1]!.priority)) {
      return { ...result, unavailable: 'Overlapping exchanges require two distinctly ordered rules over three assets' };
    }
    components.push({ rules, ids: [...ids].sort(), year: inventory.find(p => ids.has(p.id))!.draftYear });
  }
  const teams=[...new Set(teamIds)];
  const visited = new Set<string>();
  let work = 0;
  function walk(year: number, remaining: DraftPick[], previous: boolean[]): void {
    if (year > last || result.unavailable) return;
    const key = JSON.stringify([year,remaining,previous]);
    if (visited.has(key)) return;
    visited.add(key);
    const current=remaining.filter(p=>p.draftYear===year);
    if (current.length > 30 || current.some(p=>!validProtection(p.protection))) { fail('Invalid protection or draft inventory'); return; }
    const branching=current.filter(p=>p.currentOwnerId!==p.originalOwnerId && p.protection);
    if (branching.length > 12) { fail('Protection branching exceeds supported exhaustive budget'); return; }
    for (let mask=0; mask < 2 ** branching.length; mask++) {
      if (++work > 65536) { fail('Stepien projection exceeds supported exhaustive budget'); return; }
      if (!feasible(branching,mask)) continue;
      const retains = new Set(branching.filter((_,i)=>mask & (1<<i)).map(p=>p.id));
      const holder = (p: DraftPick) => retains.has(p.id) ? p.originalOwnerId : p.currentOwnerId;
      const future=remaining.filter(p=>p.draftYear>year).map(p=>({...p}));
      for (const p of current.filter(p=>retains.has(p.id))) {
        const fb=p.ifProtected;
        if (!fb || fb.kind==='EXTINGUISH' || fb.kind==='CONVERT_TO_SECONDS') continue;
        if (fb.kind!=='ROLLOVER' || !validProtection(fb.protection)) { fail('Unsupported rollover terms'); return; }
        if (year===last) { fail('Rollover extends beyond supported seven-draft horizon'); return; }
        const target=future.find(q=>q.draftYear===year+1 && q.originalOwnerId===p.originalOwnerId);
        if (!target) { fail('Rollover needs the explicit next-year asset'); return; }
        if (target.currentOwnerId===STEPIEN_UNOWNED) continue;
        if (target.currentOwnerId!==target.originalOwnerId) { fail(`Rollover collision on ${target.id}`); return; }
        target.currentOwnerId=p.currentOwnerId;
        delete target.protection; delete target.ifProtected;
        if (fb.protection) target.protection=fb.protection;
        if (fb.then) target.ifProtected=fb.then;
      }
      for (const component of components.filter(c => c.year === year)) {
        const assets = component.ids.map(id => current.find(p => p.id === id)!);
        if (component.rules.length === 1) {
          const s = component.rules[0]!;
          if (assets.some(p=>retains.has(p.id)) || assets.filter(p=>holder(p)===s.holderTeamId).length!==1) { fail('Protected/conditional swap pool requires explicit supported terms'); return; }
          continue;
        }
        // Ordinary member protections stay unsupported (resolver refuses protected retention in a pool).
        if (assets.some(p => p.protection !== undefined)) { fail('Ordinary protected overlapping swap assets are unsupported'); return; }
        // Each branch = relative ranking x inside/outside bit per U15 guard. A branch is real only if ONE injective
        // assignment of actual slots 1..30 fits the ranking, every guard bit and this year's ordinary mask jointly.
        // Unguarded components need no slot search (outside masks already fit; three free slots remain in any order).
        const guards = component.rules.flatMap(r => r.protection ? [r.protection] : []);
        for (const ranking of [[0,1,2], [0,2,1], [1,0,2], [1,2,0], [2,0,1], [2,1,0]]) for (let g = 0; g < 2 ** guards.length; g++) {
          if (++work > 65536) { fail('Stepien projection exceeds supported exhaustive budget'); return; }
          let slots: number[] | null = guards.length ? null : [1, 2, 3];
          let tried = 0;
          for (let a = 1; a <= 28 && !slots; a++) for (let b = a + 1; b <= 29 && !slots; b++) for (let c = b + 1; c <= 30 && !slots; c++) {
            // Slot search is finite (<= 4060 triples) and charged to the shared budget per 64 triples.
            if ((++tried & 63) === 0 && ++work > 65536) { fail('Stepien projection exceeds supported exhaustive budget'); return; }
            const at = [0, 0, 0]; at[ranking[0]!] = a; at[ranking[1]!] = b; at[ranking[2]!] = c;
            if (guards.some((guard, k) => isProtected(guard.protection, at[assets.findIndex(p => p.id === guard.pickId)]!) !== !!(g & (1 << k)))) continue;
            if (feasible(branching, mask, new Set([a, b, c]))) slots = ranking.map(i => at[i]!);
          }
          if (!slots) continue;
          const order = slots;
          const scratch: DraftResolution = {
            selections: ranking.map((index, i) => {
              const p = assets[index]!;
              return { round: 1, slot: order[i]!, overall: order[i]!, originalOwnerId: p.originalOwnerId,
                ownerId: holder(p), pickId: p.id };
            }),
            resolutions: [], created: [], transfers: [], consumed: [], warnings: [], swapResolutions: [], unresolved: [],
          };
          resolveSwaps(scratch, component.rules);
          if (scratch.unresolved.length) { fail('Overlapping swap holder cannot execute every feasible ranking'); return; }
        }
        // Canonical exchanges preserve counts; credit inventory only after ALL rankings execute.
      }
      const has=teams.map(t=>current.some(p=>holder(p)===t));
      teams.forEach((teamId,i)=>{
        if (year>nextDraftYear && !previous[i] && !has[i] && !result.violations.some(v=>v.teamId===teamId && v.years[0]===year-1)) result.violations.push({teamId,years:[year-1,year]});
      });
      walk(year+1,future,has);
      if (result.unavailable) return;
    }
  }
  walk(nextDraftYear,inventory,teams.map(()=>true));
  return result;
}
