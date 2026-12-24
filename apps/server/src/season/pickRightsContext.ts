import { projectStepien, type DraftPick, type DraftSwapRule, type PickDistributionRule } from '@nba/cba';
import type { UnmodelledPick } from '@nba/league-import';
import type { PickSourceDiagnostic } from '@nba/league-import/picks';
import { draftPick, pickProtection, swapRight, type SaveHandle } from '@nba/schema';
import { legacyUnfreezeRestrictedPickIds } from '../offseason/frozenPickRepair.js';
import { pickSourceReadiness, swapRuleFromRow, type PickSource } from '../save/pickSource.js';
import { rowsToPick } from '../save/picks.js';
import { applicableSourcedRules } from './sourcedPickRules.js';

/**
 * Task 2F0: the normalized read contract for future draft-pick rights.
 *
 * Draft-rights resolution, trade inspection and the CPU Stepien pre-screen read CLAIM (`DraftPick`),
 * EXCHANGE (`DraftSwapRule`) and DISTRIBUTION (`PickDistributionRule`) definitions from the same saved
 * rows and source evidence through this module. It is a pure read: no writes and no resolution cache.
 *
 * Each definition carries its provenance. `unsupported` lists, per connected component, why that
 * component cannot be relied on (missing/unready source, absent assets, an unencoded source condition,
 * a pick claimed by an exchange AND a distribution, or overlap without explicit distinct source
 * precedence). Consumers that only need to resolve the current draft may still hand every definition to
 * the resolver, which refuses the same components itself. Projection consumers must treat unsupported
 * components as unknown. Output order is by id for stability only. Semantic precedence comes only from
 * source priorities.
 */
export interface ExchangeDefinition {
  class: 'EXCHANGE';
  id: string;
  /** The connected same-draft exchange component (the lowest member id), e.g. `EXCHANGE:2029:1:first`. */
  componentId: string;
  draftYear: number;
  round: 1 | 2;
  rule: DraftSwapRule;
  provenance: { rowId: string; priority: 'SOURCE' | 'DEFAULT'; protectionSourceRef?: string };
}

export interface DistributionDefinition {
  class: 'DISTRIBUTION';
  id: string;
  draftYear: number;
  round: 1 | 2;
  rule: PickDistributionRule;
  /** `complete` is false when any rank is pending or has an unstated (`otherwisePending`) alternative. */
  provenance: { citations: readonly string[]; complete: boolean; dependsOn: readonly string[] };
}

export interface UnsupportedComponent {
  class: 'CLAIM' | 'EXCHANGE' | 'DISTRIBUTION';
  /** `EXCHANGE:<year>:<round>:<lowest rule id>`, `DISTRIBUTION:<rule id>` or `CLAIM:<pick id>`. */
  id: string;
  pickIds: string[];
  reason: string;
}

export interface PickRightsContext {
  fromYear: number;
  toYear: number;
  sourceReady: boolean;
  diagnostics: readonly PickSourceDiagnostic[];
  /** Live (not extinguished, not selected) first-round picks in the horizon; legacy-restricted picks are frozen. */
  claims: DraftPick[];
  /** Every unexercised stored exchange in the horizon, both rounds. */
  exchanges: ExchangeDefinition[];
  /** Applicable sourced distributions in the horizon (none when the source is not ready). */
  distributions: DistributionDefinition[];
  unsupported: UnsupportedComponent[];
}

export interface PickRightsContextOptions {
  fromYear: number;
  toYear: number;
  /** A caller that already audited legacy unfreezes passes the result to avoid repeating the audit. */
  legacyRestricted?: ReadonlySet<string>;
}

const byId = <T extends { id: string }>(a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The same broad note match the P4 conservative inventory uses (`unresolvedFirstRoundPicks`). */
function noteTouches(n: UnmodelledPick, p: { draftYear: number; round: number; id: string; originalOwnerId: string }): boolean {
  return n.draftYear === p.draftYear && n.round === p.round && (n.modelledPickId === p.id || n.originalOwnerId === p.originalOwnerId ||
    n.currentOwnerId === p.originalOwnerId || n.involvedTeamIds.includes(p.originalOwnerId));
}

export function readPickRightsContext(save: SaveHandle, options: PickRightsContextOptions): PickRightsContext {
  const { fromYear, toYear } = options;
  const readiness = pickSourceReadiness(save);
  const source: PickSource | null = readiness.source;
  const legacyRestricted = options.legacyRestricted ?? legacyUnfreezeRestrictedPickIds(save);
  const inRange = (y: number) => y >= fromYear && y <= toYear;
  const rows = save.db.select().from(draftPick).all().filter((p) => inRange(p.draftYear));
  const live = rows.filter((p) => !p.extinguished && !p.resolvedPlayerId);
  const liveById = new Map(live.map((p) => [p.id, p]));
  const protections = save.db.select().from(pickProtection).all();
  const unsupported: UnsupportedComponent[] = [];

  const claims: DraftPick[] = [];
  for (const p of live.filter((p) => p.round === 1).sort(byId)) {
    try {
      const k = rowsToPick(p, protections.filter((r) => r.pickId === p.id));
      if (p.frozenPermanent || legacyRestricted.has(p.id)) k.frozen = true;
      claims.push(k);
    } catch (error) {
      unsupported.push({ class: 'CLAIM', id: `CLAIM:${p.id}`, pickIds: [p.id], reason: `Unsupported stored protection: ${(error as Error).message}` });
    }
  }

  // Sourced distributions, and which imported notes they replace (the rest stay open conditions).
  const distributions: DistributionDefinition[] = [];
  const open: UnmodelledPick[] = [];
  if (source) {
    for (let year = fromYear; year <= toYear; year++) {
      const applicable = applicableSourcedRules(source.conditions, year);
      const covered = new Set<UnmodelledPick>();
      for (const { rule, notes } of applicable) {
        // A slot condition replaces its note only in the branch it states; for a future draft that branch is unknown.
        if (rule.kind !== 'DISTRIBUTION') continue;
        notes.forEach((n) => covered.add(n));
        const r = structuredClone(rule.rule);
        distributions.push({ class: 'DISTRIBUTION', id: r.id, draftYear: year, round: r.round, rule: r,
          provenance: { citations: [...r.citations], complete: r.awards.every((a) => !('pending' in a) && !a.slotCondition),
            dependsOn: r.assets.flatMap((a) => ('ruleId' in a ? [a.ruleId] : [])).sort() } });
      }
      open.push(...source.conditions.filter((n) => n.draftYear === year && !covered.has(n)));
    }
  }
  distributions.sort(byId);

  const swapRows = save.db.select().from(swapRight).all().filter((r) => r.exercised === null && inRange(r.draftYear)).sort(byId);
  const exchanges: ExchangeDefinition[] = swapRows.map((row) => {
    const rule = structuredClone(swapRuleFromRow(row, source));
    const sourced = source?.swapPriorities?.[row.id] !== undefined;
    return { class: 'EXCHANGE', id: row.id, componentId: '', draftYear: row.draftYear, round: row.round as 1 | 2, rule,
      provenance: { rowId: row.id, priority: sourced ? 'SOURCE' : 'DEFAULT', ...(rule.protection ? { protectionSourceRef: rule.protection.sourceRef } : {}) } };
  });

  // Connected same-draft components (shared assets).
  const components: ExchangeDefinition[][] = [];
  for (const e of exchanges) {
    const joined = components.filter((c) => c[0]!.draftYear === e.draftYear && c[0]!.round === e.round && c.some((x) => x.rule.pickIds.some((id) => e.rule.pickIds.includes(id))));
    const merged = [...joined.flat(), e].sort(byId);
    for (const c of joined) components.splice(components.indexOf(c), 1);
    components.push(merged);
  }
  const directDistributionPicks = new Map<string, string>();
  for (const d of distributions) for (const a of d.rule.assets) if ('pickId' in a) directDistributionPicks.set(a.pickId, d.id);
  const exchangePicks = new Set(exchanges.flatMap((e) => [...e.rule.pickIds]));

  for (const component of components.sort((a, b) => byId(a[0]!, b[0]!))) {
    const first = component[0]!;
    const componentId = `EXCHANGE:${first.draftYear}:${first.round}:${first.id}`;
    component.forEach((e) => { e.componentId = componentId; });
    const pickIds = [...new Set(component.flatMap((e) => [...e.rule.pickIds]))].sort();
    let reason: string | null = null;
    if (!source) reason = 'Stored pick-source evidence is missing or not ready; no exchange can be relied on.';
    const missing = pickIds.find((id) => {
      const p = liveById.get(id);
      return !p || p.draftYear !== first.draftYear || p.round !== first.round;
    });
    reason ??= missing ? `Exchange asset ${missing} is missing from this draft's live inventory.` : null;
    const shared = pickIds.find((id) => directDistributionPicks.has(id));
    reason ??= shared ? `${shared} is claimed by both a stored exchange and sourced condition ${directDistributionPicks.get(shared)}; their precedence is not recorded.` : null;
    const conditioned = pickIds.find((id) => liveById.has(id) && open.some((n) => noteTouches(n, liveById.get(id)!)));
    reason ??= conditioned ? `Exchange asset ${conditioned} has an unencoded source condition.` : null;
    if (component.length > 1 && !reason) {
      const priorities = component.map((e) => e.rule.priority);
      if (component.some((e) => e.provenance.priority !== 'SOURCE') || new Set(priorities).size !== priorities.length || priorities.some((p) => !Number.isFinite(p))) {
        reason = 'Overlapping exchanges lack explicit, distinct source precedence.';
      }
    }
    if (reason) unsupported.push({ class: 'EXCHANGE', id: componentId, pickIds, reason });
  }
  for (const d of distributions) {
    const direct = d.rule.assets.flatMap((a) => ('pickId' in a ? [a.pickId] : []));
    const missing = direct.find((id) => !liveById.has(id));
    const shared = direct.find((id) => exchangePicks.has(id));
    const reason = missing ? `Distribution asset ${missing} is missing from the live inventory.`
      : shared ? `${shared} is claimed by both a stored exchange and sourced condition ${d.id}; their precedence is not recorded.` : null;
    if (reason) unsupported.push({ class: 'DISTRIBUTION', id: `DISTRIBUTION:${d.id}`, pickIds: [...direct].sort(), reason });
  }
  unsupported.sort(byId);
  return { fromYear, toYear, sourceReady: readiness.ready, diagnostics: readiness.diagnostics, claims, exchanges, distributions, unsupported };
}

/** The exchange rules a draft resolution or projection needs, in a stable order (precedence is the rule's own priority). */
export function exchangeRules(ctx: PickRightsContext, filter: (e: ExchangeDefinition) => boolean = () => true): DraftSwapRule[] {
  return ctx.exchanges.filter(filter).map((e) => e.rule);
}

/**
 * 2F1 server integration: first-round exchange components a Stepien projection may rely on instead of the P4
 * "owned by nobody" sentinel. A component qualifies only when the source is ready, the adapter lists it as
 * supported (complete assets, no unencoded condition, no distribution overlap, distinct SOURCE precedence),
 * every member is live and unfrozen in the consumer's inventory, and the pure projector accepts its class in
 * its own draft. Anything else stays P4 (fail closed); the consumer's full projection still re-proves it.
 */
export function certifiedStepienExchanges(ctx: PickRightsContext, inventory: readonly DraftPick[], nextDraftYear: number): { rules: DraftSwapRule[]; pickIds: string[] } {
  if (!ctx.sourceReady) return { rules: [], pickIds: [] };
  const refused = new Set(ctx.unsupported.filter((u) => u.class === 'EXCHANGE').map((u) => u.id));
  const live = new Map(inventory.map((p) => [p.id, p]));
  const groups = new Map<string, ExchangeDefinition[]>();
  for (const e of ctx.exchanges) {
    if (e.round !== 1 || e.draftYear < nextDraftYear || e.draftYear > nextDraftYear + 6 || refused.has(e.componentId)) continue;
    groups.set(e.componentId, [...(groups.get(e.componentId) ?? []), e]);
  }
  const rules: DraftSwapRule[] = [], pickIds: string[] = [];
  for (const [, component] of [...groups].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const year = component[0]!.draftYear;
    const ids = [...new Set(component.flatMap((e) => [...e.rule.pickIds]))];
    if (ids.some((id) => !live.has(id) || live.get(id)!.frozen)) continue;
    const own = component.map((e) => structuredClone(e.rule));
    if (projectStepien(inventory.filter((p) => p.draftYear === year), year, [], own).unavailable !== null) continue;
    rules.push(...own); pickIds.push(...ids);
  }
  return { rules, pickIds: pickIds.sort() };
}

/**
 * 2F2 bounded distribution projection: a sourced first-round rank distribution awards every rank to a fixed
 * team, so each team's first count after it is the same in every slot order. Certified only when the source
 * is ready and the adapter supports it, provenance is complete, every asset is a direct live unfrozen first
 * without protection or rollover terms, no award has a slot condition or pending rank, no other rule nests
 * it, and the current holders equal its recorded expected holders. Owners pair ranks to member ids in a
 * fixed order (count-only, Stepien use only; never ownership for trades or draft resolution). Others stay P4.
 */
export function certifiedStepienDistributions(ctx: PickRightsContext, inventory: readonly DraftPick[], nextDraftYear: number): { owners: Record<string, string>; pickIds: string[] } {
  const owners: Record<string, string> = {}, pickIds: string[] = [];
  if (!ctx.sourceReady) return { owners, pickIds };
  const refused = new Set(ctx.unsupported.filter((u) => u.class === 'DISTRIBUTION').map((u) => u.id));
  const nested = new Set(ctx.distributions.flatMap((d) => d.rule.assets.flatMap((a) => ('ruleId' in a ? [a.ruleId] : []))));
  const live = new Map(inventory.map((p) => [p.id, p]));
  for (const d of ctx.distributions) {
    const r = d.rule;
    if (d.round !== 1 || d.draftYear < nextDraftYear || d.draftYear > nextDraftYear + 6 || refused.has(`DISTRIBUTION:${d.id}`) || !d.provenance.complete || nested.has(r.id)) continue;
    const ids = r.assets.flatMap((a) => ('pickId' in a ? [a.pickId] : []));
    if (ids.length !== r.assets.length || ids.some((id) => pickIds.includes(id))) continue;
    const picks = ids.map((id) => live.get(id));
    if (picks.some((p) => !p || p.frozen || p.draftYear !== d.draftYear || p.protection || p.ifProtected)) continue;
    const awards = [...r.awards].sort((a, b) => a.rank - b.rank);
    if (awards.some((a) => !('toTeamId' in a) || a.slotCondition)) continue;
    if ([...picks.map((p) => p!.currentOwnerId)].sort().join('|') !== [...r.expectedHolders].sort().join('|')) continue;
    [...ids].sort().forEach((id, i) => { owners[id] = (awards[i] as { toTeamId: string }).toTeamId; });
    pickIds.push(...ids);
  }
  return { owners, pickIds: pickIds.sort() };
}

/** The sourced distribution rules for one draft and round. */
export function distributionRules(ctx: PickRightsContext, draftYear: number, round: 1 | 2): PickDistributionRule[] {
  return ctx.distributions.filter((d) => d.draftYear === draftYear && d.round === round).map((d) => d.rule);
}
