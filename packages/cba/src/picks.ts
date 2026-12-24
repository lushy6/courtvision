import { penalizedOrder, resolveSwaps, type DraftResolutionOptions } from './pickSwaps.js';
export type { DraftSwapRule, DraftResolutionOptions, SwapProtection } from './pickSwaps.js';
export { swapProtectionProblem } from './pickSwaps.js';
import type { DraftPick, PickFallback, PickProtection } from './trade.js';

/**
 * Draft-pick conveyance (docs/research/02 §4.7, Data Model DraftPick/PickProtection).
 * Given the draft order by original owner, decide who actually selects in every slot and
 * what protected picks turn into (rollover, converted 2nd-rounders, or nothing).
 */

const LOTTERY_SIZE = 14;

/** `pickNumber` is the 1-based slot within the round. */
export function isProtected(protection: PickProtection | undefined, pickNumber: number): boolean {
  if (!protection) return false;
  switch (protection.kind) {
    case 'TOP_N':
      return pickNumber <= protection.n;
    case 'LOTTERY':
      return pickNumber <= LOTTERY_SIZE;
    case 'RANGE':
      return pickNumber >= protection.min && pickNumber <= protection.max;
  }
}

export interface DraftSelection {
  round: 1 | 2;
  /** Slot within the round, 1-based. */
  slot: number;
  /** Overall pick number (round 2 continues after round 1). */
  overall: number;
  originalOwnerId: string;
  /** Team that makes the selection. */
  ownerId: string;
  /** Pick record that conveyed, if the slot was traded. */
  pickId?: string;
  frozen?: boolean;
}

export type PickResolution =
  | { pickId: string; outcome: 'CONVEYED'; slot: number; toTeamId: string }
  | { pickId: string; outcome: 'PROTECTED'; slot: number; fallback: PickFallback };

export interface PickTransfer {
  pickId: string;
  fromTeamId: string;
  toTeamId: string;
}

export interface DraftResolution {
  selections: DraftSelection[];
  resolutions: PickResolution[];
  /** New pick records created by rollovers (owned by the team that was owed the pick). */
  created: DraftPick[];
  /** Existing 2nd-round picks that change hands through CONVERT_TO_SECONDS. */
  transfers: PickTransfer[];
  /** Pick records consumed by this draft (conveyed, retained or extinguished). */
  consumed: string[];
  warnings: string[];
  /** `outcome`/`protectedPickId`/`sourceRef` are present only for a U15 protected exchange (its receipt). */
  swapResolutions: { ruleId: string; exercised: boolean; receivedPickId: string; returnedPickId: string;
    outcome?: 'PROTECTED_NO_EXCHANGE' | 'PROTECTION_NOT_TRIGGERED'; protectedPickId?: string; sourceRef?: string }[];
  unresolved: { ruleId: string; pickIds: string[]; reason: string }[];
}

function assertOrder(order: readonly string[], label: string): void {
  if (new Set(order).size !== order.length) throw new RangeError(`${label} lists a team twice`);
}

/**
 * Resolve one draft. `round1Order` / `round2Order` list ORIGINAL owners by slot (index 0 = slot 1).
 * Slots without a pick record belong to their original owner. `allPicks` is every known
 * pick record (any year) so conversions can find the 2nd-rounders they convey.
 */
export function resolveDraft(
  draftYear: number,
  round1Order: readonly string[],
  round2Order: readonly string[],
  allPicks: readonly DraftPick[],
  options: DraftResolutionOptions = {},
): DraftResolution {
  assertOrder(round1Order, 'Round 1 order');
  assertOrder(round2Order, 'Round 2 order');
  const out: DraftResolution = { selections: [], resolutions: [], created: [], transfers: [], consumed: [], warnings: [], swapResolutions: [], unresolved: [] };

  const rounds: [1 | 2, readonly string[]][] = [
    [1, penalizedOrder(round1Order, options)],
    [2, round2Order],
  ];
  for (const [round, order] of rounds) {
    const offset = round === 1 ? 0 : round1Order.length;
    order.forEach((originalOwnerId, i) => {
      const slot = i + 1;
      const records = allPicks.filter(
        (p) => p.draftYear === draftYear && p.round === round && p.originalOwnerId === originalOwnerId,
      );
      // A rolled-over pick can coexist with the owner's own record for that year: the owed one wins.
      const owedRecords = records.filter((p) => p.currentOwnerId !== p.originalOwnerId);
      if (owedRecords.length > 1) {
        throw new RangeError(`${draftYear} R${round} ${originalOwnerId}: ${owedRecords.length} owed pick records require explicit precedence`);
      }
      const pick = owedRecords[0] ?? records[0];
      for (const r of records) if (r !== pick) out.consumed.push(r.id);
      const sel: DraftSelection = { round, slot, overall: offset + slot, originalOwnerId, ownerId: originalOwnerId, frozen: pick?.frozen ?? false };
      if (pick) {
        out.consumed.push(pick.id);
        sel.pickId = pick.id;
        const owed = pick.currentOwnerId !== pick.originalOwnerId;
        if (owed && isProtected(pick.protection, slot)) {
          const fallback = pick.ifProtected ?? { kind: 'EXTINGUISH' };
          out.resolutions.push({ pickId: pick.id, outcome: 'PROTECTED', slot, fallback });
          applyFallback(pick, fallback, allPicks, out);
        } else {
          sel.ownerId = pick.currentOwnerId;
          if (owed) out.resolutions.push({ pickId: pick.id, outcome: 'CONVEYED', slot, toTeamId: pick.currentOwnerId });
        }
      }
      out.selections.push(sel);
    });
  }
  resolveSwaps(out, options.swaps ?? []);
  return out;
}

function applyFallback(pick: DraftPick, fb: PickFallback, allPicks: readonly DraftPick[], out: DraftResolution): void {
  switch (fb.kind) {
    case 'EXTINGUISH':
      return;
    case 'ROLLOVER': {
      const next: DraftPick = {
        id: `${pick.id}>${pick.draftYear + 1}`,
        draftYear: pick.draftYear + 1,
        round: pick.round,
        originalOwnerId: pick.originalOwnerId,
        currentOwnerId: pick.currentOwnerId,
      };
      if (fb.protection) next.protection = fb.protection;
      if (fb.then) next.ifProtected = fb.then;
      // The original owner's own record for that year (if any) is replaced by the rolled pick.
      const existing = allPicks.find(
        (p) => p.draftYear === next.draftYear && p.round === next.round && p.originalOwnerId === next.originalOwnerId,
      );
      if (existing && existing.currentOwnerId !== existing.originalOwnerId) {
        out.warnings.push(`Rollover of ${pick.id} collides with ${existing.id}, already owed to ${existing.currentOwnerId}`);
      }
      out.created.push(next);
      return;
    }
    case 'CONVERT_TO_SECONDS':
      for (const year of fb.draftYears) {
        const second = allPicks.find((p) => p.draftYear === year && p.round === 2 && p.originalOwnerId === pick.originalOwnerId);
        if (!second) {
          // No record means the original owner still holds it implicitly.
          out.transfers.push({ pickId: `${year}-R2-${pick.originalOwnerId}`, fromTeamId: pick.originalOwnerId, toTeamId: pick.currentOwnerId });
        } else if (second.currentOwnerId !== pick.originalOwnerId) {
          out.warnings.push(`${pick.id} converts to ${second.id}, but ${pick.originalOwnerId} no longer owns it`);
        } else {
          out.transfers.push({ pickId: second.id, fromTeamId: pick.originalOwnerId, toTeamId: pick.currentOwnerId });
        }
      }
      return;
  }
}
