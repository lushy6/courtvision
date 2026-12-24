import type { DraftResolution, DraftSelection } from './picks.js';
import { isProtected } from './picks.js';
import type { PickProtection } from './trade.js';

/**
 * Optional protection on exchange participation (ruling U15, 2F3). The only supported form is
 * NO_EXCHANGE: when `pickId` lands inside `protection`, the exchange does not occur and every asset stays
 * with its holder at that turn. Any other returned-asset/fallback form is refused until it is sourced.
 * `sourceRef` cites the transaction terms (a test fixture must say FICTIONAL).
 */
export interface SwapProtection {
  pickId: string;
  protection: PickProtection;
  outcome: 'NO_EXCHANGE';
  sourceRef: string;
}

/** An exchange option: holder must own exactly one of these assets at its turn.
 * Pools select one asset; arbitrary distributions require separate, explicit exchanges.
 * Lower priorities execute first. Equal priorities are safe only in disjoint components.
 */
export interface DraftSwapRule {
  id: string;
  holderTeamId: string;
  pickIds: readonly string[];
  preference: 'MOST_FAVORABLE' | 'LEAST_FAVORABLE';
  priority: number;
  protection?: SwapProtection;
}

/** Same validity bounds the Stepien projector applies to pick protections (30-team draft). */
function validPickProtection(p: PickProtection | undefined): boolean {
  if (!p || typeof p !== 'object') return false;
  if (p.kind === 'LOTTERY') return true;
  if (p.kind === 'TOP_N') return Number.isInteger(p.n) && p.n >= 1 && p.n <= 30;
  if (p.kind === 'RANGE') return Number.isInteger(p.min) && Number.isInteger(p.max) && p.min >= 1 && p.max <= 30 && p.min <= p.max;
  return false;
}

/** null when the rule's protection (if any) is a supported, sourced U15 form; otherwise the refusal reason. */
export function swapProtectionProblem(rule: DraftSwapRule): string | null {
  const p = rule.protection;
  if (p === undefined) return null;
  if (!p || typeof p !== 'object' || p.outcome !== 'NO_EXCHANGE') return 'Unsupported protected exchange form; only "protected -> no exchange" is supported until another form is sourced.';
  if (typeof p.sourceRef !== 'string' || !p.sourceRef.trim()) return 'Protected exchange terms need a cited source.';
  if (!rule.pickIds.includes(p.pickId)) return 'Protected exchange names a pick outside its pool.';
  if (!validPickProtection(p.protection)) return 'Protected exchange has invalid protection terms.';
  return null;
}
export interface DraftResolutionOptions {
  swaps?: readonly DraftSwapRule[];
  movedToEndOriginalTeamIds?: readonly string[];
  /** Required for multiple penalized picks. Tie rank is an already decided League tiebreak. */
  penaltyRecords?: readonly { teamId: string; wins: number; losses: number; tieBreakRank?: number }[];
}

/** CBA Article VII 2(f): inverse regular-season winning percentage, then League tiebreak.
 * A frozen pick alone is not evidence that the move-to-end penalty was imposed.
 */
export function penalizedOrder(order: readonly string[], options: DraftResolutionOptions): readonly string[] {
  const moved = options.movedToEndOriginalTeamIds ?? [];
  if (new Set(moved).size !== moved.length || moved.some((t) => !order.includes(t))) throw new RangeError('Invalid penalized pick originals');
  const tail = [...moved];
  if (tail.length > 1) {
    const records = options.penaltyRecords ?? [];
    for (const id of tail) {
      const matches = records.filter((r) => r.teamId === id);
      const r = matches[0];
      if (matches.length !== 1 || !r || !Number.isInteger(r.wins) || !Number.isInteger(r.losses) || r.wins < 0 || r.losses < 0 || r.wins + r.losses === 0) throw new RangeError('Missing or invalid penalty record');
    }
    tail.sort((a, b) => {
      const x = records.find((r) => r.teamId === a)!; const y = records.find((r) => r.teamId === b)!;
      const delta = x.wins * (y.wins + y.losses) - y.wins * (x.wins + x.losses);
      if (delta) return delta;
      if (!Number.isInteger(x.tieBreakRank) || !Number.isInteger(y.tieBreakRank) || x.tieBreakRank === y.tieBreakRank) throw new RangeError('Missing or tied penalty tiebreak rank');
      return x.tieBreakRank! - y.tieBreakRank!;
    });
  }
  return [...order.filter((t) => !tail.includes(t)), ...tail];
}

/** Each connected component commits in memory only if every exchange can be evaluated. */
export function resolveSwaps(out: DraftResolution, rules: readonly DraftSwapRule[]): void {
  const remaining = [...rules].sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  while (remaining.length) {
    const component = [remaining.shift()!];
    const ids = new Set(component[0]!.pickIds);
    for (let changed = true; changed;) {
      changed = false;
      for (let i = remaining.length - 1; i >= 0; i--) {
        if (remaining[i]!.pickIds.some((id) => ids.has(id)) || component.some((r) => r.id === remaining[i]!.id)) {
          const r = remaining.splice(i, 1)[0]!; component.push(r); r.pickIds.forEach((id) => ids.add(id)); changed = true;
        }
      }
    }
    component.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
    const working = out.selections.map((s) => ({ ...s }));
    const events: DraftResolution['swapResolutions'] = [];
    let reason = '';
    for (const rule of component) {
      const assets = rule.pickIds.map((id) => working.find((s) => s.pickId === id));
      if (!Number.isFinite(rule.priority) || component.filter((r) => r.id === rule.id).length !== 1 || rule.pickIds.length < 2 || new Set(rule.pickIds).size !== rule.pickIds.length) reason = 'Invalid or duplicate swap rule/assets.';
      else if (component.some((r) => r !== rule && r.priority === rule.priority)) reason = 'Overlapping rules lack distinct precedence.';
      else if (assets.some((s) => !s) || new Set(assets.map((s) => s?.round)).size !== 1) reason = 'Missing assets or mixed rounds in exchange pool.';
      else if (out.resolutions.some((r) => r.outcome === 'PROTECTED' && ids.has(r.pickId))) reason = 'Protected retention in exchange pool requires explicit conditional rules.';
      else if (assets.some((s) => s?.frozen)) reason = 'Frozen picks cannot be included in any swap.';
      else reason = swapProtectionProblem(rule) ?? '';
      if (reason) break;
      const pool = assets as DraftSelection[];
      const held = pool.filter((s) => s.ownerId === rule.holderTeamId);
      if (held.length !== 1) { reason = 'Holder must own exactly one exchange asset at its turn.'; break; }
      if (rule.preference !== 'MOST_FAVORABLE' && rule.preference !== 'LEAST_FAVORABLE') { reason = 'Unsupported pool preference.'; break; }
      const returned = held[0]!;
      const guard = rule.protection;
      const terms = guard ? { protectedPickId: guard.pickId, sourceRef: guard.sourceRef } : {};
      if (guard && isProtected(guard.protection, pool.find((s) => s.pickId === guard.pickId)!.slot)) {
        // U15 explicit branch: the protected pick fell inside its protection, so no exchange occurs.
        events.push({ ruleId: rule.id, exercised: false, receivedPickId: returned.pickId!, returnedPickId: returned.pickId!, outcome: 'PROTECTED_NO_EXCHANGE', ...terms });
        continue;
      }
      const ranked = [...pool].sort((a, b) => a.slot - b.slot);
      const target = rule.preference === 'MOST_FAVORABLE' ? ranked[0]! : ranked.at(-1)!;
      const other = target.ownerId;
      target.ownerId = rule.holderTeamId; returned.ownerId = other;
      events.push({ ruleId: rule.id, exercised: target !== returned, receivedPickId: target.pickId!, returnedPickId: returned.pickId!, ...(guard ? { outcome: 'PROTECTION_NOT_TRIGGERED' as const, ...terms } : {}) });
    }
    if (reason) for (const rule of component) out.unresolved.push({ ruleId: rule.id, pickIds: [...ids].sort(), reason });
    else { out.selections = working; out.swapResolutions.push(...events); }
  }
}
