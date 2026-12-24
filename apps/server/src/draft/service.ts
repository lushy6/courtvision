import { savedMetaColumnsIfAny } from '../save/settingsMemo.js';
import { bigBoard, draftClass, inboxMessage, person, player, prospect, prospectHidden, saveMeta, season, type SaveHandle } from '@nba/schema';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { generateDraftClass } from './generate.js';
import { draftOrder } from './order.js';
import { rightsStatus } from './rookies.js';
import { DEFAULT_CLASS_SIZE, MAX_CLASS_SIZE, type DraftBlocker, type DraftReadiness, type EnsureDraftClassResult } from './types.js';
export type { DraftBlocker, DraftReadiness, EnsureDraftClassResult, PublicProspect } from './types.js';

export function validDraftYear(year: number): boolean { return Number.isInteger(year) && year >= 1901 && year <= 9999; }

export function activeDraftYear(save: SaveHandle): number {
  const current = save.db.select().from(season).orderBy(desc(season.season)).get();
  if (!current) throw new Error('Draft requires an active season');
  return current.season + 1;
}

/** Internal integrity read. Counts alone cannot certify a partially written or foreign class. */
export function draftClassState(save: SaveHandle, year: number) {
  const header = save.db.select().from(draftClass).where(eq(draftClass.year, year)).get();
  const board = save.db.select().from(bigBoard).where(and(eq(bigBoard.draftYear, year), isNull(bigBoard.teamId))).orderBy(desc(bigBoard.date), desc(bigBoard.id)).get();
  const rows = save.db.select({ prospectId: prospect.personId, hiddenId: prospectHidden.prospectId, personId: person.id })
    .from(prospect).leftJoin(person, eq(person.id, prospect.personId)).leftJoin(prospectHidden, eq(prospectHidden.prospectId, prospect.personId))
    .where(eq(prospect.draftYearEligible, year)).all();
  const expected = /^generated-v[12]\/(\d+)$/.exec(header?.percentileToRatingMapVersion ?? '');
  const ids = new Set(rows.map(r => r.prospectId));
  const entries = board?.entries ?? [];
  const intact = !!header && !!expected && Number(expected[1]) === rows.length && rows.length > 0
    && rows.every(r => r.hiddenId && r.personId) && entries.length === rows.length
    && new Set(entries.map(e => e.prospectId)).size === rows.length
    && entries.every(e => ids.has(e.prospectId) && Number.isFinite(e.score) && e.score >= 0 && e.score <= 99);
  return { header, board, prospectCount: rows.length, intact };
}

/** Calendar-owned mutation. No HTTP generate endpoint and no calls from startup or GET views. */
export function ensureDraftClass(save: SaveHandle, year: number, size = DEFAULT_CLASS_SIZE): EnsureDraftClassResult {
  if (!validDraftYear(year)) throw new Error('Draft year must be a whole calendar year');
  if (!Number.isInteger(size) || size < 1 || size > MAX_CLASS_SIZE) throw new Error(`Draft class size must be an integer from 1 to ${MAX_CLASS_SIZE}`);
  return save.sqlite.transaction(() => {
    const state = draftClassState(save, year);
    if (state.header) {
      if (!state.intact || state.prospectCount !== size) throw new Error('Draft class is incomplete or has a different size; refusing to reroll');
      return { year, created: false, prospectCount: state.prospectCount };
    }
    if (year < activeDraftYear(save)) throw new Error('Cannot generate a past draft class');
    const meta = savedMetaColumnsIfAny(save);
    if (!meta) throw new Error('save_meta missing');
    const generated = generateDraftClass(meta.saveSeed, year, size);
    save.db.insert(draftClass).values(generated.header).run();
    for (const row of generated.people) save.db.insert(person).values(row).run();
    for (const row of generated.prospects) save.db.insert(prospect).values(row).run();
    for (const row of generated.hidden) save.db.insert(prospectHidden).values(row).run();
    save.db.insert(bigBoard).values({ ...generated.board, date: meta.currentDate }).run();
    save.db.insert(inboxMessage).values({ id: `draft-class-${year}`, date: meta.currentDate, category: 'SCOUTING', from: 'Scouting office',
      subject: `${year} draft board available`, body: `${size} generated prospects are available. Media OVR estimates carry uncertainty and are not true ratings.`,
      actions: [], read: false, resolved: false }).run();
    return { year, created: true, prospectCount: size };
  })();
}

/**
 * Called at the start of explicit advance. Rejects stale calendar input inside the write transaction.
 * Returns null (no writes) when there is nothing to publish: outside the active season's July–June
 * window (post-draft offseason before rollover) or when the persisted class is damaged. A damaged class
 * is surfaced as INCOMPLETE on the board and blocks readiness; it must never halt the calendar or reroll.
 */
export function progressDraftClass(save: SaveHandle, date: string): EnsureDraftClassResult | null {
  return save.sqlite.transaction(() => {
    const meta = savedMetaColumnsIfAny(save);
    const current = save.db.select().from(season).orderBy(desc(season.season)).get();
    if (!meta || !current || meta.currentDate !== date) throw new Error('Draft calendar date is stale');
    if (date < `${current.season}-07-01` || date > `${current.season + 1}-06-30`) return null;
    const year = current.season + 1;
    const state = draftClassState(save, year);
    if (state.header) return state.intact ? { year, created: false, prospectCount: state.prospectCount } : null;
    return ensureDraftClass(save, year, DEFAULT_CLASS_SIZE);
  })();
}

/**
 * Exact remaining draft blockers for a year (read only), in the same `{code, detail, entityId}` shape as
 * the offseason blockers so lane D can list them directly. Empty means the draft is complete:
 *  - the class is intact and live picks exist;
 *  - every live pick was made from an authoritative position/owner and its player row exists;
 *  - every first-round pick's rights are SIGNED or explicitly RETAINED (second-round rights stay
 *    held and unsigned by design and never block).
 */
export function draftBlockers(save: SaveHandle, year: number): DraftBlocker[] {
  if (!validDraftYear(year)) throw new Error('Invalid draft year');
  const blockers: DraftBlocker[] = [];
  const cls = draftClassState(save, year);
  if (!cls.header) blockers.push({ code: 'DRAFT_CLASS_MISSING', detail: `The ${year} draft class has not been published.` });
  else if (!cls.intact) blockers.push({ code: 'DRAFT_CLASS_INCOMPLETE', detail: `The ${year} draft class is incomplete; restore a verified save.` });
  const slots = draftOrder(save, year);
  if (!slots.length) blockers.push({ code: 'NO_LIVE_PICKS', detail: `No live picks are recorded for the ${year} draft.` });
  const committed = new Set(save.db.select({ id: player.personId }).from(player).all().map(p => p.id));
  const label = (s: (typeof slots)[number]) => s.number === null ? `Round ${s.round} pick ${s.pickId}` : `Round ${s.round}, pick ${s.number}`;
  for (const s of slots) {
    if (s.status !== 'MADE') {
      blockers.push({ code: 'PICK_NOT_MADE', entityId: s.pickId, detail: `${label(s)} (${s.teamId}) has not been made${s.blockedReason ? `: ${s.blockedReason}` : '.'}` });
    } else if (!committed.has(s.selectedPlayerId!)) {
      blockers.push({ code: 'PICK_PLAYER_MISSING', entityId: s.pickId, detail: `${label(s)} points to a player that does not exist.` });
    }
  }
  const live = new Set(slots.map(s => s.pickId));
  for (const r of rightsStatus(save, year)) {
    if (r.round === 1 && r.status === 'UNSIGNED' && live.has(r.pickId)) {
      blockers.push({ code: 'FIRST_ROUND_UNSIGNED', entityId: r.pickId, detail: `First-round pick ${r.pickId}: sign the rookie-scale contract or retain the rights.` });
    }
  }
  return blockers;
}

/** Read only; missing class or missing pick inventory never authorizes advancement. */
export function draftReadiness(save: SaveHandle, year: number): DraftReadiness {
  const blockers = draftBlockers(save, year);
  const unresolvedPickIds = [...new Set(blockers.flatMap(b => b.entityId ? [b.entityId] : []))].sort();
  const onlyRookieContractsRemain = blockers.length > 0 && blockers.every(b => b.code === 'FIRST_ROUND_UNSIGNED');
  return { year, complete: blockers.length === 0, unresolvedPickIds,
    ...(onlyRookieContractsRemain ? { pendingRookieContracts: blockers.length } : {}) };
}

export function draftSelectionsComplete(draft: DraftReadiness, year: number): boolean {
  return draft.year === year && (draft.complete || (draft.pendingRookieContracts ?? 0) > 0);
}
