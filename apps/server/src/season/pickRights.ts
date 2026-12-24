import { buildLeagueCalendar, isProtected, resolveDistributions, resolveDraft, secondRoundOrder, type DistributionSelection, type DraftPick, type DraftResolution, type DraftSwapRule, type PickDistributionRule } from '@nba/cba';
import type { UnmodelledPick } from '@nba/league-import';
import { draftPick, game, inboxMessage, lotteryResult, pickProtection, saveMeta, season, swapRight, type SaveHandle } from '@nba/schema';
import { and, asc, eq } from 'drizzle-orm';
import { savedPickSource } from '../save/pickSource.js';
import { legacyUnfreezeRestrictedPickIds } from '../offseason/frozenPickRepair.js';
import { pickToRows } from '../save/picks.js';
import { SaveReader } from '../save/readModel.js';
import { standings } from './views.js';
import { applicableSourcedRules } from './sourcedPickRules.js';
import { distributionRules as contextDistributionRules, exchangeRules, readPickRightsContext } from './pickRightsContext.js';

export type PickRightsStatus = 'OWNED' | 'CONVEYED' | 'RETAINED' | 'PENDING';
export interface PickRightsEntry {
  pickId: string;
  ownerId: string;
  status: PickRightsStatus;
  reason: string;
  resolutionSource?: 'USER_RULING' | 'LEAGUE_OFFICE';
  rulingId?: string;
}
export interface SecondRoundRights {
  /** PUBLISHED: every active second-round pick has its within-round `resolvedPickNumber` (1..30). */
  status: 'PUBLISHED' | 'UNAVAILABLE';
  reason?: string;
  entries: PickRightsEntry[];
}
export interface PickRightsReport {
  version: 1;
  season: number;
  date: string;
  /** First-round entries (kept first-round only for compatibility). */
  entries: PickRightsEntry[];
  /** U15 receipts carry `outcome` (PROTECTED_NO_EXCHANGE / PROTECTION_NOT_TRIGGERED), the protected pick and its source. */
  swaps?: DraftResolution['swapResolutions'];
  /** Set when saved rights cannot be resolved safely: every entry stays PENDING and nothing changed hands. */
  blocked?: string;
  secondRound?: SecondRoundRights;
  /** Sourced pool/swap distributions that were applied, with their citations. */
  distributions?: { ruleId: string; round: 1 | 2; awarded: { pickId: string; toTeamId: string }[]; citations: string[] }[];
  /** History of a block this report superseded once the save data became complete. */
  previousBlock?: { reason: string; date: string; resolvedAt: string };
}

/** A save-data problem that rights resolution must report instead of throwing out of progression. */
class RightsBlocked extends RangeError {}

export function savedPickRights(save: SaveHandle, s: number): PickRightsReport | null {
  const results = save.db.select().from(saveMeta).get()!.settings.pickRights as Record<string, PickRightsReport> | undefined;
  return results?.[s]?.version === 1 ? results[s]! : null;
}

/** Settle pending claims at draft time. The caller holds the save's write transaction. */
export function settlePendingPickRightsInTransaction(save: SaveHandle, s: number): void {
  const report = savedPickRights(save, s);
  if (!report || report.blocked) return;
  const pending = [...report.entries, ...(report.secondRound?.status === 'PUBLISHED' ? report.secondRound.entries : [])]
    .filter(entry => entry.status === 'PENDING');
  if (!pending.length) return;

  const rows = save.db.select().from(draftPick).where(and(eq(draftPick.draftYear, s + 1), eq(draftPick.extinguished, false))).all();
  const positioned = new Set([1, 2].filter(round => {
    const slots = rows.filter(p => p.round === round).map(p => p.resolvedPickNumber).sort((a, b) => (a ?? 0) - (b ?? 0));
    return slots.length === 30 && slots.every((slot, index) => slot === index + 1);
  }));
  const rowById = new Map(rows.map(row => [row.id, row]));
  const picks = new Map(new SaveReader(save).allPicks().map(pick => [pick.id, pick]));
  const decisions: string[] = [];
  for (const entry of pending) {
    const row = rowById.get(entry.pickId), pick = picks.get(entry.pickId);
    if (!row || !pick || !positioned.has(row.round) || row.resolvedPickNumber === null || row.resolvedPlayerId !== null
      || row.conveyed !== null || row.currentOwnerId !== entry.ownerId) continue;
    const protectedPick = row.currentOwnerId !== row.originalOwnerId && isProtected(pick.protection, row.resolvedPickNumber);
    const ownerId = protectedPick ? row.originalOwnerId : row.currentOwnerId;
    const conveyed = ownerId !== row.originalOwnerId;
    const reason = protectedPick ? 'League office applied the recorded protection.'
      : 'League office kept the recorded holder because the remaining conditions could not be verified.';
    save.db.update(draftPick).set({ currentOwnerId: ownerId, conveyed }).where(eq(draftPick.id, row.id)).run();
    Object.assign(entry, { ownerId, status: protectedPick ? 'RETAINED' : conveyed ? 'CONVEYED' : 'OWNED',
      reason: `${reason} Source details: ${entry.reason}`, resolutionSource: 'LEAGUE_OFFICE' } satisfies Partial<PickRightsEntry>);
    decisions.push(`Round ${row.round}, pick ${row.resolvedPickNumber}: ${ownerId}. ${reason}`);
  }
  if (!decisions.length) return;
  const meta = save.db.select().from(saveMeta).get()!;
  const reports = (meta.settings.pickRights ?? {}) as Record<string, PickRightsReport>;
  save.db.update(saveMeta).set({ settings: { ...meta.settings, pickRights: { ...reports, [s]: report } } }).run();
  save.db.insert(inboxMessage).values({ id: `league-pick-settlement-${s}`, date: meta.currentDate, category: 'LEAGUE', from: 'League office',
    subject: `${s + 1} draft pick ownership update`, body: `${decisions.join('\n')}\n\nExisting future pick obligations stay on record.`,
    actions: [], read: false, resolved: false }).onConflictDoNothing().run();
}

function affects(note: UnmodelledPick, p: DraftPick): boolean {
  if (note.draftYear !== p.draftYear || note.round !== p.round) return false;
  // Fallback/timing qualifiers attach to the named obligation, not every recipient's own pick.
  if (note.kind === 'FALLBACK' || note.kind === 'CONDITION') return note.modelledPickId === p.id || note.originalOwnerId === p.originalOwnerId;
  return note.originalOwnerId === p.originalOwnerId || note.involvedTeamIds.includes(p.originalOwnerId)
    || (note.kind === 'SWAP' && note.currentOwnerId === p.originalOwnerId);
}

/** Resolve supported current-year rights; ambiguous components retain their recorded claims. */
export function resolveFirstRoundRights(save: SaveHandle, date?: string): boolean {
  // Acquire the write lock before reading expected state, evidence or replay markers.
  return save.sqlite.transaction(() => applyFirstRoundRights(save, date)).immediate();
}

function applyFirstRoundRights(save: SaveHandle, date?: string): boolean {
  const current = save.db.select().from(season).orderBy(asc(season.season)).all().at(-1)!;
  const s = current.season;
  // advance() persists the phase only when a multi-day advance ends, so a month advance that
  // starts at the regular-season pause (PLAY_IN) reaches the lottery date with that stored phase.
  // The lottery result and the lottery-date check below establish the actual draft timing.
  if (!['PLAY_IN', 'PLAYOFFS', 'POST_FINALS_PRE_DRAFT', 'DRAFT'].includes(current.phase)) return false;
  const saved = savedPickRights(save, s);
  // A blocked report is not final: it is re-evaluated until the save data supports a resolution.
  if ((saved && !saved.blocked) || !save.db.select().from(lotteryResult).where(eq(lotteryResult.season, s)).get()) return false;
  const source = savedPickSource(save);
  if (!source || source.season > s) return false;
  const meta = save.db.select().from(saveMeta).get()!;
  const reportDate = date ?? meta.currentDate;
  if (reportDate < buildLeagueCalendar(s).keyDates.draftLottery) return false;
  const positions = save.db.select().from(draftPick).where(and(eq(draftPick.draftYear, s + 1), eq(draftPick.round, 1), eq(draftPick.extinguished, false))).all()
    .sort((a, b) => (a.resolvedPickNumber ?? 0) - (b.resolvedPickNumber ?? 0));
  try {
    return resolveRights(save, s, reportDate, meta, source, positions, saved);
  } catch (error) {
    // Data that cannot be resolved must never escape into progression (the host would refuse the save).
    if (!(error instanceof RangeError)) throw error;
    // Still blocked: the saved report and its single announcement already describe it.
    if (!saved) blockRights(save, s, reportDate, meta, positions, error.message);
    return false;
  }
}

type Meta = typeof saveMeta.$inferSelect;
type PositionRow = typeof draftPick.$inferSelect;
type Source = NonNullable<ReturnType<typeof savedPickSource>>;
interface Plan { pickId: string; ownerId: string; conveyed: boolean; created: DraftPick[]; transfers: { pickId: string; toTeamId: string }[] }

/** Persist an all-PENDING report and one stable announcement; no pick, protection or swap row changes. */
function blockRights(save: SaveHandle, s: number, date: string, meta: Meta, positions: PositionRow[], reason: string): void {
  const entries: PickRightsEntry[] = positions.map((p) => ({ pickId: p.id, ownerId: p.currentOwnerId, status: 'PENDING', reason: `Rights resolution is blocked: ${reason}` }));
  const report: PickRightsReport = { version: 1, season: s, date, entries, blocked: reason };
  const previous = (meta.settings.pickRights ?? {}) as Record<string, PickRightsReport>;
  save.db.update(saveMeta).set({ settings: { ...meta.settings, pickRights: { ...previous, [s]: report } } }).run();
  save.db.insert(inboxMessage).values({ id: `pick-rights-${s}`, date, category: 'LEAGUE', from: 'League office', subject: `${s + 1} first-round rights blocked`,
    body: `${reason}\n\nNo draft pick changed hands. The ${s + 1} first-round rights stay unresolved until the save data is corrected.`, actions: [], read: false, resolved: false })
    .onConflictDoNothing().run();
}

function describeInvalidPositions(s: number, positions: PositionRow[]): string | null {
  const byOriginal = new Map<string, PositionRow[]>();
  for (const p of positions) byOriginal.set(p.originalOwnerId, [...(byOriginal.get(p.originalOwnerId) ?? []), p]);
  const duplicates = [...byOriginal].filter(([, rows]) => rows.length > 1);
  if (duplicates.length) return `${s + 1} first-round records conflict: ${duplicates.map(([id, rows]) => `${id} has ${rows.length} active records (${rows.map((r) => r.id).join(', ')})`).join('; ')}.`;
  if (positions.length !== 30) return `Expected 30 active ${s + 1} first-round records, found ${positions.length}.`;
  if (positions.some((p, i) => p.resolvedPickNumber !== i + 1)) return `The ${s + 1} first-round positions are incomplete or out of sequence.`;
  const used = positions.find((p) => p.resolvedPlayerId !== null || p.conveyed !== null);
  return used ? `Pick ${used.id} was already conveyed or used without a saved rights report.` : null;
}

/** Final regular-season records, or why they are not yet evidence for the second-round order. */
function regularSeasonRecords(save: SaveHandle, s: number): { teamId: string; wins: number; losses: number }[] | string {
  const games = save.db.select().from(game).where(and(eq(game.season, s), eq(game.seasonType, 'REGULAR_SEASON'))).all();
  if (!games.length || games.some((g) => g.status !== 'FINAL')) return `The ${s} regular season is not complete, so the second-round order has no record evidence.`;
  const rec = new Map<string, { teamId: string; wins: number; losses: number }>();
  for (const g of games) {
    const homeWon = g.homeScore! > g.awayScore!;
    for (const [id, won] of [[g.homeTeamId, homeWon], [g.awayTeamId, !homeWon]] as const) {
      const r = rec.get(id) ?? { teamId: id, wins: 0, losses: 0 };
      if (won) r.wins++; else r.losses++;
      rec.set(id, r);
    }
  }
  return [...rec.values()];
}

/** Per-pick conveyance for one round, isolated from other same-year obligations. */
function resolveRound(year: number, round: 1 | 2, rows: PositionRow[], order: readonly string[], all: readonly DraftPick[],
  notesFor: (p: DraftPick, protectedPick: boolean) => UnmodelledPick[], conditions: readonly UnmodelledPick[]) {
  const slots = new Map(order.map((id, i) => [id, i + 1]));
  const entries: PickRightsEntry[] = [];
  const plans: Plan[] = [];
  for (const row of rows) {
    const p = all.find((x) => x.id === row.id)!;
    const slot = slots.get(p.originalOwnerId)!;
    const protectedPick = p.currentOwnerId !== p.originalOwnerId && isProtected(p.protection, slot);
    const notes = notesFor(p, protectedPick);
    const pending = (reason: string) => entries.push({ pickId: p.id, ownerId: p.currentOwnerId, status: 'PENDING', reason });
    if (notes.length) { pending(notes.map((n) => n.conditionText).join('\n\n')); continue; }
    // Keeping other current-year picks out of the round isolates each obligation's warnings and side effects.
    const result = round === 1
      ? resolveDraft(year, order, [], all.filter((x) => x.draftYear !== year || x.round !== 1 || x.id === p.id))
      : resolveDraft(year, [], order, all.filter((x) => x.draftYear !== year || x.id === p.id));
    const conflicts = [...result.warnings];
    for (const next of result.created) {
      const targets = all.filter((x) => x.draftYear === next.draftYear && x.round === next.round && x.originalOwnerId === next.originalOwnerId);
      if (targets.length > 1 || targets.some((t) => t.currentOwnerId !== t.originalOwnerId)) conflicts.push(`The ${next.draftYear} replacement pick already has an obligation.`);
    }
    for (const transfer of result.transfers) {
      const target = all.find((x) => x.id === transfer.pickId);
      if (!target) conflicts.push(`The fallback pick ${transfer.pickId} is missing from this save.`);
      if (target && conditions.some((n) => affects(n, target))) conflicts.push(`The fallback pick ${target.id} has unresolved conditions.`);
    }
    if (conflicts.length) { pending(conflicts.join('\n')); continue; }
    const selection = result.selections.find((x) => x.round === round && x.originalOwnerId === p.originalOwnerId)!;
    const status = protectedPick ? 'RETAINED' : p.currentOwnerId === p.originalOwnerId ? 'OWNED' : 'CONVEYED';
    const reason = protectedPick
      ? `Protection applies: retained by ${p.originalOwnerId}.${result.created.length ? ` The obligation rolls to ${result.created[0]!.draftYear}.` : result.transfers.length ? ' The fallback second-round pick transfers.' : ' The owed obligation expires.'}`
      : status === 'OWNED' ? 'Untraded pick retained by its original team.' : `Conveys to ${selection.ownerId}; protection does not apply.`;
    entries.push({ pickId: p.id, ownerId: selection.ownerId, status, reason });
    plans.push({ pickId: p.id, ownerId: selection.ownerId, conveyed: status === 'CONVEYED', created: result.created, transfers: result.transfers });
  }
  return { entries, plans, slots };
}

/** Apply sourced distributions to one round's entries/plans; anything unresolved stays PENDING with its holder. */
function applyDistributions(round: 1 | 2, rows: PositionRow[], slots: Map<string, number>, entries: PickRightsEntry[], plans: Plan[],
  rules: readonly PickDistributionRule[], all: readonly DraftPick[], applied: NonNullable<PickRightsReport['distributions']>): void {
  if (!rules.length) return;
  const byPick = new Map(entries.map((e) => [e.pickId, e]));
  const selections: DistributionSelection[] = rows.map((r) => ({ pickId: r.id, round, slot: slots.get(r.originalOwnerId)!, ownerId: byPick.get(r.id)!.ownerId }));
  const blocked = new Map(entries.filter((e) => e.status === 'PENDING').map((e) => [e.pickId, e.reason]));
  const result = resolveDistributions(selections, rules, blocked);
  const original = (id: string) => all.find((p) => p.id === id)!;
  const setPending = (pickId: string, reason: string) => {
    const e = byPick.get(pickId); if (!e) return;
    e.status = 'PENDING'; e.reason = reason; e.ownerId = original(pickId).currentOwnerId;
    const i = plans.findIndex((p) => p.pickId === pickId); if (i >= 0) plans.splice(i, 1);
  };
  for (const a of result.applied) {
    const rule = rules.find((r) => r.id === a.ruleId)!;
    applied.push({ ruleId: a.ruleId, round, awarded: a.awarded, citations: [...rule.citations] });
    for (const { pickId, toTeamId } of a.awarded) {
      const e = byPick.get(pickId)!;
      const rank = a.ranked.indexOf(pickId) + 1;
      e.ownerId = toTeamId;
      e.status = toTeamId === original(pickId).originalOwnerId ? 'OWNED' : 'CONVEYED';
      e.reason = `Sourced condition ${a.ruleId}: rank ${rank} of ${a.ranked.length} by draft slot goes to ${toTeamId}.`;
      const plan = plans.find((p) => p.pickId === pickId);
      if (plan) { plan.ownerId = toTeamId; plan.conveyed = e.status === 'CONVEYED'; }
      else plans.push({ pickId, ownerId: toTeamId, conveyed: e.status === 'CONVEYED', created: [], transfers: [] });
    }
  }
  for (const p of result.pending) setPending(p.pickId, p.reason);
  for (const u of result.unresolved) for (const id of u.pickIds) setPending(id, `Sourced condition ${u.ruleId} cannot be applied: ${u.reason}`);
}

const involvedInSwaps = (swaps: readonly DraftSwapRule[], pickId: string) => swaps.some((r) => r.pickIds.includes(pickId));

function resolveRights(save: SaveHandle, s: number, reportDate: string, meta: Meta, source: Source, positions: PositionRow[], previous: PickRightsReport | null): boolean {
  const invalid = describeInvalidPositions(s, positions);
  if (invalid) throw new RightsBlocked(invalid);
  const year = s + 1;
  // U16 (2H): an unrepaired unsupported legacy unfreeze stays frozen for draft resolution (no swap may use it).
  const legacyRestricted = legacyUnfreezeRestrictedPickIds(save);
  const all = new SaveReader(save).allPicks().map((p) => (legacyRestricted.has(p.id) ? { ...p, frozen: true } : p));
  const storedSwaps = save.db.select().from(swapRight).where(and(eq(swapRight.draftYear, year), eq(swapRight.round, 1))).all();
  const exercised = storedSwaps.find((r) => r.exercised !== null);
  if (exercised) throw new RightsBlocked(`Swap right ${exercised.id} was already exercised without a saved rights report.`);
  const rightsContext = readPickRightsContext(save, { fromYear: year, toYear: year, legacyRestricted });
  const swaps = exchangeRules(rightsContext, (e) => e.round === 1);
  const moved = positions.filter((p) => p.penaltyMoveToEnd).map((p) => p.originalOwnerId);
  // Art. VII §2(f)(1)(ii): multiple penalized picks go last in inverse order of the immediately
  // preceding regular-season winning percentage (worst record first, best at #30), then League draft
  // tiebreaks. Standings supply records only, never the simplified standings tiebreak.
  // GAME convention (A1): equal records keep their lottery-resolved relative order. That order is the
  // league's already decided draft tiebreak (the lottery's seeded drawing for tied teams), so the rank
  // is the pick's pre-penalty position. Missing or empty records still block rights resolution.
  const prePenaltyRank = new Map(positions.map((p) => [p.originalOwnerId, p.resolvedPickNumber!]));
  const records = moved.length > 1 ? standings(save).conferences.flatMap((c) => c.rows)
    .map((r) => ({ teamId: r.teamId, wins: r.wins, losses: r.losses, ...(prePenaltyRank.has(r.teamId) ? { tieBreakRank: prePenaltyRank.get(r.teamId)! } : {}) })) : [];
  let ordered;
  try { ordered = resolveDraft(year, positions.map((p) => p.originalOwnerId), [], [], { movedToEndOriginalTeamIds: moved, penaltyRecords: records }); }
  catch (error) {
    if (error instanceof RangeError) throw new RightsBlocked(`Cannot order the moved-to-end penalties for ${moved.join(', ')}: ${error.message}. Valid regular-season records and an explicit League tiebreak are required.`);
    throw error;
  }
  const order = ordered.selections.map((p) => p.originalOwnerId);
  const sourced = applicableSourcedRules(source.conditions, year);
  const r1Slot = (pickId: string) => { const row = positions.find((p) => p.id === pickId); return row ? order.indexOf(row.originalOwnerId) + 1 : 0; };
  const covered = new Set<UnmodelledPick>();
  for (const { rule, notes } of sourced) {
    // A slot condition replaces its note only in the branch the source states explicitly.
    if (rule.kind === 'SLOT_CONDITION') {
      const slot = r1Slot(rule.dependsOnPickId);
      if (!slot || slot < rule.conveysWhenSlot[0] || slot > rule.conveysWhenSlot[1]) continue;
    }
    notes.forEach((n) => covered.add(n));
  }
  const open = source.conditions.filter((n) => !covered.has(n));
  const notesFor = (p: DraftPick, protectedPick: boolean) => open.filter((n) => affects(n, p) && (n.kind !== 'FALLBACK' || protectedPick));
  const distributionRules = (round: 1 | 2) => contextDistributionRules(rightsContext, year, round);
  const applied: NonNullable<PickRightsReport['distributions']> = [];

  const first = resolveRound(year, 1, positions, order, all, notesFor, source.conditions);
  const { entries, plans, slots } = first;
  const result = resolveDraft(year, order, [], all, { swaps });
  const blocked = new Map(entries.filter((e) => e.status === 'PENDING').map((e) => [e.pickId, e.reason]));
  for (const u of result.unresolved) for (const id of u.pickIds) blocked.set(id, u.reason);
  // A stored exchange and a sourced distribution claiming the same pick have no recorded precedence.
  for (const rule of distributionRules(1)) {
    for (const a of rule.assets) {
      if ('pickId' in a && involvedInSwaps(swaps, a.pickId)) blocked.set(a.pickId, `${a.pickId} is claimed by both a stored swap and sourced condition ${rule.id}; their precedence is not recorded.`);
    }
  }
  // Ambiguity anywhere in a connected exchange pool prevents every exchange in it.
  for (let changed = true; changed;) {
    changed = false;
    for (const r of swaps) {
      const reason = r.pickIds.map((id) => blocked.get(id)).find(Boolean);
      if (reason) for (const id of r.pickIds) if (!blocked.has(id)) { blocked.set(id, reason); changed = true; }
    }
  }
  const appliedSwaps = result.swapResolutions.filter((event) => !swaps.find((r) => r.id === event.ruleId)!.pickIds.some((id) => blocked.has(id)));
  const involved = new Set(swaps.flatMap((r) => [...r.pickIds]));
  for (const entry of entries) {
    if (!involved.has(entry.pickId)) continue;
    const reason = blocked.get(entry.pickId);
    if (reason) {
      entry.status = 'PENDING'; entry.reason = reason;
      entry.ownerId = all.find((p) => p.id === entry.pickId)!.currentOwnerId;
      const i = plans.findIndex((p) => p.pickId === entry.pickId); if (i >= 0) plans.splice(i, 1);
    } else {
      const selection = result.selections.find((p) => p.pickId === entry.pickId)!;
      entry.ownerId = selection.ownerId;
      entry.status = selection.ownerId === selection.originalOwnerId ? 'OWNED' : 'CONVEYED';
      entry.reason = 'Explicit exchange pool evaluated in recorded priority order.';
      const existing = plans.find((p) => p.pickId === entry.pickId);
      if (existing) { existing.ownerId = entry.ownerId; existing.conveyed = entry.status === 'CONVEYED'; }
      else plans.push({ pickId: entry.pickId, ownerId: entry.ownerId, conveyed: entry.status === 'CONVEYED', created: [], transfers: [] });
    }
  }
  applyDistributions(1, positions, slots, entries, plans, distributionRules(1), all, applied);

  // Second round: inverse record order, published only after the lottery fixed the first-round order.
  const second = secondRoundRights(save, s, order, moved, all, plans, notesFor, source.conditions, distributionRules(2), applied);
  const allPlans = [...plans, ...second.plans];

  const report: PickRightsReport = { version: 1, season: s, date: reportDate, entries, swaps: appliedSwaps, secondRound: second.rights, distributions: applied,
    ...(previous?.blocked ? { previousBlock: { reason: previous.blocked, date: previous.date, resolvedAt: reportDate } } : {}) };
  save.sqlite.transaction(() => {
    for (const row of positions) save.db.update(draftPick).set({ resolvedPickNumber: slots.get(row.originalOwnerId)! }).where(eq(draftPick.id, row.id)).run();
    for (const row of second.rows) save.db.update(draftPick).set({ resolvedPickNumber: second.slots.get(row.originalOwnerId)! }).where(eq(draftPick.id, row.id)).run();
    for (const event of appliedSwaps) save.db.update(swapRight).set({ exercised: event.exercised }).where(eq(swapRight.id, event.ruleId)).run();
    for (const plan of allPlans) {
      save.db.update(draftPick).set({ currentOwnerId: plan.ownerId, conveyed: plan.conveyed }).where(eq(draftPick.id, plan.pickId)).run();
      for (const next of plan.created) {
        const existing = all.find((p) => p.draftYear === next.draftYear && p.round === next.round && p.originalOwnerId === next.originalOwnerId);
        const id = existing?.id ?? next.id;
        const rows = pickToRows({ ...next, id });
        if (existing) {
          save.db.update(draftPick).set({ currentOwnerId: next.currentOwnerId, chainParentId: plan.pickId }).where(eq(draftPick.id, id)).run();
          save.db.delete(pickProtection).where(eq(pickProtection.pickId, id)).run();
        } else save.db.insert(draftPick).values({ ...rows.pick, chainParentId: plan.pickId }).run();
        for (const protection of rows.protections) save.db.insert(pickProtection).values(protection).run();
      }
      for (const transfer of plan.transfers) save.db.update(draftPick).set({ currentOwnerId: transfer.toTeamId }).where(eq(draftPick.id, transfer.pickId)).run();
    }
    const reports = (meta.settings.pickRights ?? {}) as Record<string, PickRightsReport>;
    save.db.update(saveMeta).set({ settings: { ...meta.settings, pickRights: { ...reports, [s]: report } } }).run();
    const pending = entries.filter((e) => e.status === 'PENDING').length;
    const r2 = second.rights.status === 'PUBLISHED'
      ? `Second round: order published, ${second.rights.entries.filter((e) => e.status !== 'PENDING').length} resolved, ${second.rights.entries.filter((e) => e.status === 'PENDING').length} pending.`
      : `Second round: ${second.rights.reason}`;
    const counts = `${entries.length - pending} resolved, ${pending} pending`;
    const body = `Supported pick protections, explicit exchanges, sourced pools and penalized positions have been applied. The Draft lottery screen shows each pick’s status. Linked swaps, pools and incomplete fallback conditions that the sources leave unclear remain pending with their source descriptions.\n\n${r2}`;
    save.db.insert(inboxMessage).values(previous?.blocked
      ? { id: `pick-rights-unblocked-${s}`, date: report.date, category: 'LEAGUE', from: 'League office', subject: `${s + 1} first-round rights unblocked: ${counts}`,
        body: `The save data that blocked these rights is now complete (previously: ${previous.blocked})\n\n${body}`, actions: [], read: false, resolved: false }
      : { id: `pick-rights-${s}`, date: report.date, category: 'LEAGUE', from: 'League office', subject: `${year} first-round rights: ${counts}`, body, actions: [], read: false, resolved: false }).run();
  })();
  return true;
}

function secondRoundRights(save: SaveHandle, s: number, round1Order: readonly string[], moved: readonly string[], all: readonly DraftPick[], firstPlans: readonly Plan[],
  notesFor: (p: DraftPick, protectedPick: boolean) => UnmodelledPick[], conditions: readonly UnmodelledPick[], rules: readonly PickDistributionRule[],
  applied: NonNullable<PickRightsReport['distributions']>) {
  const year = s + 1;
  const rows = save.db.select().from(draftPick).where(and(eq(draftPick.draftYear, year), eq(draftPick.round, 2), eq(draftPick.extinguished, false))).all();
  const unavailable = (reason: string) => ({ rows: [] as PositionRow[], slots: new Map<string, number>(), plans: [] as Plan[],
    rights: { status: 'UNAVAILABLE' as const, reason, entries: rows.map((r) => ({ pickId: r.id, ownerId: r.currentOwnerId, status: 'PENDING' as const, reason })) } });
  const originals = new Set(rows.map((r) => r.originalOwnerId));
  if (rows.length !== 30 || originals.size !== 30 || round1Order.some((id) => !originals.has(id))) {
    return unavailable(`Expected one active ${year} second-round record for each of the 30 first-round teams, found ${rows.length} records for ${originals.size} teams.`);
  }
  const used = rows.find((r) => r.resolvedPickNumber !== null || r.conveyed !== null || r.resolvedPlayerId !== null);
  if (used) return unavailable(`Second-round pick ${used.id} was already positioned, conveyed or used without a saved rights report.`);
  const records = regularSeasonRecords(save, s);
  if (typeof records === 'string') return unavailable(records);
  const ordered = secondRoundOrder(records, round1Order, { penalizedTeamIds: moved });
  if ('unavailable' in ordered) return unavailable(`The ${year} second-round order cannot be published: ${ordered.unavailable}`);
  // First-round fallbacks may move a current-year second (CONVERT_TO_SECONDS) before the second round resolves.
  const transfers = new Map(firstPlans.flatMap((p) => p.transfers.map((t) => [t.pickId, t.toTeamId] as const)));
  const current = all.map((p) => (transfers.has(p.id) ? { ...p, currentOwnerId: transfers.get(p.id)! } : p));
  const round = resolveRound(year, 2, rows, ordered.order, current, notesFor, conditions);
  applyDistributions(2, rows, round.slots, round.entries, round.plans, rules, current, applied);
  return { rows, slots: round.slots, plans: round.plans, rights: { status: 'PUBLISHED' as const, entries: round.entries } };
}
