import type { DraftPick, PickFallback, PickProtection } from '@nba/cba';
import type { draftPick, pickProtection } from '@nba/schema';

/**
 * DraftPick ⇄ draft_pick / pick_protection rows.
 *
 * cba's fallback is recursive (ROLLOVER carries the next year's protection and its own fallback);
 * the table is flat, one row per draft year the pick can be protected in:
 *   seq 0 = the pick's own year; seq i = draftYear + i after i rollovers.
 * `fallback` NULL means "not specified" (cba defaults to EXTINGUISH), kept distinct from an
 * explicit EXTINGUISH so the round trip is exact. CONVERT_TO_SECONDS stores its years in
 * `fallbackTarget` as a comma list.
 */

export type DraftPickRow = typeof draftPick.$inferInsert;
export type PickProtectionRow = typeof pickProtection.$inferInsert;

export function pickToRows(p: DraftPick): { pick: DraftPickRow; protections: PickProtectionRow[] } {
  const pick: DraftPickRow = {
    id: p.id,
    draftYear: p.draftYear,
    round: p.round,
    originalOwnerId: p.originalOwnerId,
    currentOwnerId: p.currentOwnerId,
    frozenPermanent: p.frozenPermanent ?? false,
    penaltyMoveToEnd: p.penaltyMoveToEnd ?? false,
    extinguished: false,
    ...(p.frozen ? { frozenTriggerSeason: p.draftYear - 1 } : {}),
  };
  const protections: PickProtectionRow[] = [];
  if (!p.protection) return { pick, protections };

  let prot: PickProtection | undefined = p.protection;
  let fb: PickFallback | undefined = p.ifProtected;
  for (let seq = 0; ; seq++) {
    protections.push({
      id: `${p.id}#${seq}`,
      pickId: p.id,
      seq,
      year: p.draftYear + seq,
      kind: prot ? prot.kind : 'UNPROTECTED',
      rangeMin: prot?.kind === 'RANGE' ? prot.min : prot?.kind === 'TOP_N' ? 1 : null,
      rangeMax: prot?.kind === 'RANGE' ? prot.max : prot?.kind === 'TOP_N' ? prot.n : null,
      fallback: fb?.kind ?? null,
      fallbackTarget: fb?.kind === 'CONVERT_TO_SECONDS' ? fb.draftYears.join(',') : null,
    });
    if (fb?.kind !== 'ROLLOVER' || !prot) break;
    prot = fb.protection;
    fb = fb.then;
    if (!prot) {
      // Rolled over unprotected: conveys for sure next year.
      protections.push({ id: `${p.id}#${seq + 1}`, pickId: p.id, seq: seq + 1, year: p.draftYear + seq + 1, kind: 'UNPROTECTED', rangeMin: null, rangeMax: null, fallback: null, fallbackTarget: null });
      break;
    }
  }
  return { pick, protections };
}

type ProtRow = Pick<PickProtectionRow, 'seq' | 'kind' | 'rangeMin' | 'rangeMax' | 'fallback' | 'fallbackTarget'>;

function protectionOf(r: ProtRow): PickProtection | undefined {
  switch (r.kind) {
    case 'UNPROTECTED':
      return undefined;
    case 'TOP_N':
      return { kind: 'TOP_N', n: r.rangeMax! };
    case 'LOTTERY':
      return { kind: 'LOTTERY' };
    case 'RANGE':
      return { kind: 'RANGE', min: r.rangeMin!, max: r.rangeMax! };
    default:
      throw new Error(`Protection kind ${r.kind} has no cba equivalent yet`);
  }
}

export function rowsToPick(
  row: Pick<DraftPickRow, 'id' | 'draftYear' | 'round' | 'originalOwnerId' | 'currentOwnerId' | 'frozenTriggerSeason'> & {
    frozenPermanent?: boolean;
    penaltyMoveToEnd?: boolean;
  },
  protections: readonly ProtRow[],
): DraftPick {
  const p: DraftPick = {
    id: row.id,
    draftYear: row.draftYear,
    round: row.round as 1 | 2,
    originalOwnerId: row.originalOwnerId,
    currentOwnerId: row.currentOwnerId,
  };
  if (row.frozenTriggerSeason != null || row.frozenPermanent) p.frozen = true;
  if (row.frozenPermanent) p.frozenPermanent = true;
  if (row.penaltyMoveToEnd) p.penaltyMoveToEnd = true;
  const rows = [...protections].sort((a, b) => a.seq - b.seq);
  // Fold from the last year back: each row's fallback wraps the next row's protection.
  let fb: PickFallback | undefined;
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!;
    const next: PickFallback | undefined =
      r.fallback === 'ROLLOVER'
        ? (() => {
            const nr = rows[i + 1];
            const roll: { kind: 'ROLLOVER'; protection?: PickProtection; then?: PickFallback } = { kind: 'ROLLOVER' };
            const np = nr ? protectionOf(nr) : undefined;
            if (np) roll.protection = np;
            if (np && fb) roll.then = fb;
            return roll;
          })()
        : r.fallback === 'CONVERT_TO_SECONDS'
          ? { kind: 'CONVERT_TO_SECONDS', draftYears: (r.fallbackTarget ?? '').split(',').filter(Boolean).map(Number) }
          : r.fallback === 'EXTINGUISH'
            ? { kind: 'EXTINGUISH' }
            : undefined;
    if (i === 0) {
      const prot = protectionOf(r);
      if (prot) p.protection = prot;
      if (next) p.ifProtected = next;
    }
    fb = next;
  }
  return p;
}

/** Every pick for the window: curated records override the default self-owned, unprotected pick. */
export function fullPickSet(records: readonly DraftPick[], teamIds: readonly string[], firstDraft: number, lastDraft: number): DraftPick[] {
  const byId = new Map(records.map((r) => [r.id, r]));
  const out: DraftPick[] = [];
  for (let y = firstDraft; y <= lastDraft; y++) {
    for (const round of [1, 2] as const) {
      for (const t of teamIds) {
        const id = `${y}-R${round}-${t}`;
        out.push(byId.get(id) ?? { id, draftYear: y, round, originalOwnerId: t, currentOwnerId: t });
        byId.delete(id);
      }
    }
  }
  if (byId.size) throw new Error(`Pick records outside the ${firstDraft}–${lastDraft} window or with bad ids: ${[...byId.keys()].join(', ')}`);
  return out;
}
