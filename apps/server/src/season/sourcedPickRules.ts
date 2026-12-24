import type { PickDistributionRule } from '@nba/cba';
import type { UnmodelledPick } from '@nba/league-import';

/**
 * Structured encodings of source pick conditions (league file `picks.unmodelled`).
 *
 * Each entry names the exact source notes it replaces. It applies only when EVERY named note is
 * present unchanged (kind, year, round, original team, recorded holder and a distinctive phrase of
 * its text); otherwise those notes stay PENDING, exactly as before. Every rule also states the
 * holders it expects, so a changed ownership chain fails closed at resolution time.
 *
 * Citations retain imported transaction-list provenance. The MIL/NOP pool additionally uses
 * Atlanta's official July 6, 2024 announcement, which supplies the omitted top-four protection.
 * Other encodings have not been upgraded to primary-source verification by this slice.
 *
 * Deliberately NOT encoded (ambiguous; they stay PENDING, see docs/handoffs/cba.md):
 *   - 2027 R1 LAC/OKC/DEN swap ("Oklahoma City can swap for Denver's pick (if No. 6–30) or the
 *     Breakers' pick": which OKC-held pick is given up is not stated) and the dependent TOR/LAC swap.
 *   - 2027 R1 DEN timing condition (attached to the LAC/OKC swap above in any case).
 *   - 2027 R1 SAS fallback ("two 2027 second-round picks", not identified) when SAS is No. 1–16.
 *   - 2027 R1 DAL fallback (Miami's 2028 second, which the data shows DET now holds) when No. 1–2.
 *   - 2027 R1 LAL fallback when No. 1–4 (Utah vs Memphis holder unclear) and therefore the LAL R2
 *     condition in that branch.
 *   - 2027 R2 NOP/POR less favorable pick (BOS→HOU): "if No. 56–60" vs "if one or both is No.
 *     56–60" conflict and no stated alternative; the more favorable pick (CHA) is encoded.
 */
export interface NoteKey {
  kind: UnmodelledPick['kind'];
  draftYear: number;
  round: 1 | 2;
  originalOwnerId: string;
  currentOwnerId: string;
  phrase: string;
  /** Exact reviewed import wording when a primary-source supplement qualifies that note. */
  exactText?: string;
}

export interface SourcedDistribution {
  kind: 'DISTRIBUTION';
  rule: PickDistributionRule;
  draftYear: number;
  covers: readonly NoteKey[];
}

/** A pick whose conveyance depends on another pick's slot (round-1 slot for a round-2 pick). */
export interface SourcedSlotCondition {
  kind: 'SLOT_CONDITION';
  id: string;
  draftYear: number;
  pickId: string;
  dependsOnPickId: string;
  /** Inclusive within-round slots of `dependsOnPickId` under which the recorded conveyance applies. */
  conveysWhenSlot: readonly [number, number];
  covers: readonly NoteKey[];
  citations: readonly string[];
}

export type SourcedPickRule = SourcedDistribution | SourcedSlotCondition;

/** Real transaction rulings are not part of the public copy. */
export const SOURCED_PICK_RULES: readonly SourcedPickRule[] = [];

const matches = (k: NoteKey, n: UnmodelledPick) => n.kind === k.kind && n.draftYear === k.draftYear && n.round === k.round
  && n.originalOwnerId === k.originalOwnerId && n.currentOwnerId === k.currentOwnerId && n.conditionText.includes(k.phrase)
  && (k.exactText === undefined || n.conditionText === k.exactText);

/** Rules for `draftYear` whose every covered note is present exactly once, with the notes they replace. */
export function applicableSourcedRules(conditions: readonly UnmodelledPick[], draftYear: number, rules: readonly SourcedPickRule[] = SOURCED_PICK_RULES) {
  const applicable: { rule: SourcedPickRule; notes: UnmodelledPick[] }[] = [];
  for (const rule of rules) {
    if (rule.draftYear !== draftYear) continue;
    const notes = rule.covers.map((k) => conditions.filter((n) => matches(k, n)));
    if (notes.every((found) => found.length === 1)) applicable.push({ rule, notes: notes.map((found) => found[0]!) });
  }
  return applicable;
}
