/**
 * Rank distributions: a set of same-round picks is ranked by slot (rank 1 = most favorable =
 * earliest slot) and each rank is awarded to an explicit team. This expresses the source wording
 * "the more / less / most / second-most / least favorable of the picks originally belonging to …"
 * and plain swap rights (two holders, rank 1 to the swap holder).
 *
 * Every rule states the holders it expects right before it applies, so a changed ownership chain
 * fails closed instead of guessing. Assets may reference another rule's awarded rank, which
 * expresses nested pools; such rules run after their dependencies. Pending inputs, invalid rules
 * and pending dependencies leave the rule (and its dependents) unresolved with a reason.
 */
export type DistributionAsset = { pickId: string } | { ruleId: string; rank: number };

export type DistributionAward = { rank: number; toTeamId: string;
  /** Test this ranked asset's within-round slot; an unstated alternative must stay pending. */
  slotCondition?: { min: number; max: number; otherwisePending: string };
} | { rank: number; pending: string };

export interface PickDistributionRule {
  id: string;
  round: 1 | 2;
  assets: readonly DistributionAsset[];
  /** Current holders of the assets just before this rule applies (order-insensitive multiset). */
  expectedHolders: readonly string[];
  /** Exactly one award per rank 1..assets.length. */
  awards: readonly DistributionAward[];
  citations: readonly string[];
}

export interface DistributionSelection {
  pickId: string;
  round: 1 | 2;
  /** 1-based slot within the round. */
  slot: number;
  ownerId: string;
}

export interface DistributionResult {
  /** Final owner for every pick a rule awarded (unchanged picks omitted). */
  owners: Record<string, string>;
  applied: { ruleId: string; ranked: string[]; awarded: { pickId: string; toTeamId: string }[] }[];
  /** Ranks the source leaves unclear: the pick stays with its holder and remains unresolved. */
  pending: { ruleId: string; pickId: string; reason: string }[];
  unresolved: { ruleId: string; pickIds: string[]; reason: string }[];
}

const sameMultiset = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && [...a].sort().join('|') === [...b].sort().join('|');

function invalid(rule: PickDistributionRule, rules: readonly PickDistributionRule[]): string | null {
  const n = rule.assets.length;
  if (n < 2) return 'A distribution needs at least two assets.';
  if (rules.filter((r) => r.id === rule.id).length > 1) return `Rule id ${rule.id} is duplicated.`;
  if (rule.expectedHolders.length !== n) return 'Expected holders must list one holder per asset.';
  const ranks = rule.awards.map((a) => a.rank).sort((a, b) => a - b);
  if (ranks.length !== n || ranks.some((r, i) => r !== i + 1)) return 'Awards must name each rank exactly once.';
  for (const award of rule.awards) {
    if (!('toTeamId' in award) || !award.slotCondition) continue;
    const { min, max, otherwisePending } = award.slotCondition;
    if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max > 30 || min > max
      || typeof otherwisePending !== 'string' || !otherwisePending.trim()) return 'Invalid award slot condition or missing pending reason.';
  }
  for (const a of rule.assets) {
    if ('ruleId' in a) {
      const dep = rules.find((r) => r.id === a.ruleId);
      if (!dep) return `Referenced rule ${a.ruleId} is missing.`;
      if (dep.round !== rule.round) return 'A distribution cannot mix rounds.';
      if (!Number.isInteger(a.rank) || a.rank < 1 || a.rank > dep.assets.length) return `Rank ${a.rank} of ${a.ruleId} does not exist.`;
    }
  }
  const direct = rule.assets.flatMap((a) => ('pickId' in a ? [a.pickId] : []));
  for (const id of direct) {
    if (rules.some((r) => r.id !== rule.id && r.assets.some((x) => 'pickId' in x && x.pickId === id))) {
      return `Pick ${id} is a direct asset of more than one rule; precedence is not recorded.`;
    }
  }
  return null;
}

/** Topological order (dependencies first, then id) so results never depend on input order. */
function ordered(rules: readonly PickDistributionRule[]): { order: PickDistributionRule[]; cyclic: PickDistributionRule[] } {
  const order: PickDistributionRule[] = [];
  const left = [...rules].sort((a, b) => a.id.localeCompare(b.id));
  for (let progressed = true; progressed && left.length;) {
    progressed = false;
    for (let i = 0; i < left.length; i++) {
      const r = left[i]!;
      const deps = r.assets.flatMap((a) => ('ruleId' in a ? [a.ruleId] : []));
      if (deps.every((d) => order.some((o) => o.id === d) || !rules.some((x) => x.id === d))) {
        order.push(r); left.splice(i, 1); progressed = true; break;
      }
    }
  }
  return { order, cyclic: left };
}

export function resolveDistributions(
  selections: readonly DistributionSelection[],
  rules: readonly PickDistributionRule[],
  /** Picks whose rights are still unresolved for another reason; a rule touching one waits. */
  blockedPickIds: ReadonlyMap<string, string> = new Map(),
): DistributionResult {
  const out: DistributionResult = { owners: {}, applied: [], pending: [], unresolved: [] };
  const owner = new Map(selections.map((s) => [s.pickId, s.ownerId]));
  const sel = new Map(selections.map((s) => [s.pickId, s]));
  /** ruleId -> rank -> awarded pick id (only ranks that were actually awarded). */
  const awardedRank = new Map<string, Map<number, string>>();
  const failed = new Map<string, string>();
  const { order, cyclic } = ordered(rules);
  for (const r of cyclic) failed.set(r.id, 'Distribution rules reference each other in a cycle.');
  for (const rule of order) {
    const fail = (reason: string, pickIds: string[]) => { failed.set(rule.id, reason); out.unresolved.push({ ruleId: rule.id, pickIds, reason }); };
    const problem = invalid(rule, rules);
    const direct = rule.assets.flatMap((a) => ('pickId' in a ? [a.pickId] : []));
    if (problem) { fail(problem, direct); continue; }
    const ids: string[] = [];
    let reason: string | null = null;
    for (const a of rule.assets) {
      if ('pickId' in a) { ids.push(a.pickId); continue; }
      const dep = failed.get(a.ruleId);
      const id = awardedRank.get(a.ruleId)?.get(a.rank);
      if (dep || !id) { reason = `Depends on rank ${a.rank} of ${a.ruleId}, which is unresolved${dep ? `: ${dep}` : '.'}`; break; }
      ids.push(id);
    }
    if (reason) { fail(reason, ids); continue; }
    if (new Set(ids).size !== ids.length) { fail('The same pick appears twice in one distribution.', ids); continue; }
    const missing = ids.find((id) => !sel.has(id));
    if (missing) { fail(`Pick ${missing} has no slot in this draft.`, ids); continue; }
    if (ids.some((id) => sel.get(id)!.round !== rule.round)) { fail('A distribution cannot mix rounds.', ids); continue; }
    const slots = ids.map((id) => sel.get(id)!.slot);
    if (slots.some((slot) => !Number.isInteger(slot) || slot < 1 || slot > 30) || new Set(slots).size !== slots.length) {
      fail('Distribution slots must be unique within-round integers from 1 to 30.', ids); continue;
    }
    const blocked = ids.find((id) => blockedPickIds.has(id));
    if (blocked) { fail(`Pick ${blocked} is unresolved: ${blockedPickIds.get(blocked)}`, ids); continue; }
    const holders = ids.map((id) => owner.get(id)!);
    if (!sameMultiset(holders, rule.expectedHolders)) {
      fail(`Holders ${holders.join(', ')} do not match the recorded ${[...rule.expectedHolders].join(', ')}.`, ids); continue;
    }
    const ranked = [...ids].sort((a, b) => sel.get(a)!.slot - sel.get(b)!.slot);
    const ranks = new Map<number, string>();
    const awarded: { pickId: string; toTeamId: string }[] = [];
    for (const award of [...rule.awards].sort((a, b) => a.rank - b.rank)) {
      const pickId = ranked[award.rank - 1]!;
      if ('pending' in award) { out.pending.push({ ruleId: rule.id, pickId, reason: award.pending }); continue; }
      const condition = award.slotCondition;
      const slot = sel.get(pickId)!.slot;
      if (condition && (slot < condition.min || slot > condition.max)) {
        out.pending.push({ ruleId: rule.id, pickId, reason: condition.otherwisePending }); continue;
      }
      owner.set(pickId, award.toTeamId);
      out.owners[pickId] = award.toTeamId;
      ranks.set(award.rank, pickId);
      awarded.push({ pickId, toTeamId: award.toTeamId });
    }
    awardedRank.set(rule.id, ranks);
    out.applied.push({ ruleId: rule.id, ranked, awarded });
  }
  for (const r of cyclic) out.unresolved.push({ ruleId: r.id, pickIds: r.assets.flatMap((a) => ('pickId' in a ? [a.pickId] : [])), reason: failed.get(r.id)! });
  return out;
}
