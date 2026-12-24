import { tradeRightsInventory } from '../draft/tradeRights.js';
import { unsignedFirstRoundHolds } from '../draft/holds.js';
import { assignArrivalJersey } from '../history/jerseyRetirement.js';
import { savedMetaRow, savedMetaRowIfAny } from '../save/settingsMemo.js';
import { captureNativeTradeHeads, recordNativeTradeInTransaction } from '../contracts/nativeHistoryWriters.js';
import { applyTradeDemandLanding } from '../demands/consequences.js';
import type { TradeEvaluation } from '@nba/ai';
import { noteExtensionMutationInTransaction } from '../contracts/extensionLifecycle.js';
import { createHash } from 'node:crypto';
import {
  capHit, phaseInfo, projectStepien, stepienInventory, teamSalary, validateTrade, type Contract, type LeagueTradeContext, type Trade,
  type TradeValidationResult, type SignAndTradeInputs,
} from '@nba/cba';
import {
  capException, capHold, contract, contractYear, deadMoney, draftPick, freeAgent, owner, player,
  leagueFinancials, playerSeasonAdvanced, playerSeasonStats, pickProtection, roleAssignment, rosterSlot, rotationPlan, saveMeta, season, swapRight, team,
  teamFinanceSeason, teamSeasonSnapshot, trade, tradeAsset, tradeOffer, transactionLedger, type SaveHandle,
} from '@nba/schema';
import { and, desc, eq, gte, isNull } from 'drizzle-orm';
import { seasonFinancials } from '../save/financials.js';
import { overlayAcceptedExtensionYears } from '../save/extensionCommitments.js';
import { extensionClock } from '../contracts/extensionClock.js';
import { offerSheetReservations } from '../save/offerSheetReservations.js';
import { savedPickSource } from '../save/pickSource.js';
import { certifiedStepienDistributions, certifiedStepienExchanges, exchangeRules, readPickRightsContext } from '../season/pickRightsContext.js';
import { legacyUnfreezeRestrictedPickIds } from '../offseason/frozenPickRepair.js';
import { qoLedger } from '../offseason/qualifyingOffers.js';
import { nextTradableDraftYear } from '../save/pickHorizon.js';
import { rowsToPick } from '../save/picks.js';
import { counterpartyAcceptance, counterpartyAcceptanceBlocker, REJECTION_MEMORY_CODE, type AcceptanceReuse } from './acceptance.js';
import {
  assignmentReceipt, assignmentSummary, claimTermsDigest, classifyConditionalClaim, CONDITIONAL_CLAIM, storedAssignmentReceipts,
  type PickAssignmentReceipt, type PickAssignmentSummary, type PickAssignmentTransfer,
} from './pickAssignments.js';
import { checkOwnerSpendingConstraint } from '../franchise/ownerService.js';
import { ownerTradeProtection } from '../franchise/ownerProfiles.js';
import { clearSavedActiveLists } from '../season/activeLists.js';

export class TradeError extends Error {
  constructor(public statusCode: 400 | 409 | 422, public code: string, message: string,
    public validation?: TradeValidationResult, public blockers?: TradePreview['blockers']) { super(message); }
}

export interface TradePreview {
  version: string;
  date: string;
  season: number;
  validation: TradeValidationResult;
  /** Persistence/evidence gaps are distinct from the CBA validator's legality result. */
  blockers: { code: string; assetId?: string; teamId?: string; detail: string }[];
  committable: boolean;
  acceptance?: TradeEvaluation;
  acceptances?: TradeEvaluation[];
  /** Task 2E: supported conditional-claim legs, derived from saved rows (present only when the proposal has one). */
  pickAssignments?: PickAssignmentSummary[];
  /**
   * Task 2E: picks sent outright (and refused as conditional) that the shared classifier accepts as a
   * CONDITIONAL_CLAIM assignment on the same from/to leg. Present only when non-empty. The client may
   * offer the claim mode for exactly these picks; the mode supplies no terms and is re-inspected.
   */
  claimAssignable?: string[];
}
export interface TradeCommitCommand {
  proposal: Trade;
  expectedVersion: string;
  idempotencyKey: string;
}
export interface TradeCommitResult { tradeId: string; applied: boolean }
type PlayerLeg = Extract<Trade['assets'][number], { kind: 'PLAYER' }>;
type PickLeg = Extract<Trade['assets'][number], { kind: 'PICK' }>;
const playerLeg = (a: Trade['assets'][number]): a is PlayerLeg => a.kind === 'PLAYER';
const pickLeg = (a: Trade['assets'][number]): a is PickLeg => a.kind === 'PICK';

function record(v: unknown): v is Record<string, unknown> { return !!v && typeof v === 'object' && !Array.isArray(v); }
function text(v: unknown): v is string { return typeof v === 'string' && v.length > 0 && v.length <= 200; }
/** Stable object-key serialization; asset order is intentional and part of the command identity. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (record(v)) return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  return JSON.stringify(v);
}
const hash = (v: unknown) => createHash('sha256').update(canonical(v)).digest('hex');

/**
 * Runtime boundary: never trust TypeScript annotations on an HTTP body. Also the strict reader for
 * persisted proposals (stored CPU offers), so a stored assignment mode gets the same validation.
 */
export function normalizeTradeProposal(raw: unknown): Trade { return proposalInput(raw); }
function proposalInput(raw: unknown): Trade {
  if (!record(raw) || !Array.isArray(raw.teams) || raw.teams.length < 2 || raw.teams.length > 30 ||
    !raw.teams.every(text) || new Set(raw.teams).size !== raw.teams.length ||
    !Array.isArray(raw.assets) || !raw.assets.length || raw.assets.length > 100 ||
    (raw.consents !== undefined && (!Array.isArray(raw.consents) || raw.consents.length > 100 || !raw.consents.every(text)))) {
    throw new TradeError(400, 'INVALID_PROPOSAL', 'Supply distinct team IDs and 1–100 player, pick or cash legs.');
  }
  const teamIds = raw.teams as string[];
  const ids = new Set<string>();
  const assets: Trade['assets'][number][] = raw.assets.map((a: unknown) => {
    if (!record(a) || !text(a.from) || !text(a.to) || !teamIds.includes(a.from) ||
      !teamIds.includes(a.to) || a.from === a.to) throw new TradeError(400, 'INVALID_PROPOSAL', 'Every leg needs distinct participating owners.');
    // Task 2E: the assignment mode selects an operation only. It is strict, PICK-only, and its leg may
    // carry no client-supplied terms (protection, fallback, holder or evidence never come from a request).
    const claimLeg = Object.hasOwn(a, 'assignment');
    if (claimLeg && (a.kind !== 'PICK' || a.assignment !== CONDITIONAL_CLAIM ||
      Object.keys(a).some(k => !['kind', 'pickId', 'from', 'to', 'assignment'].includes(k)))) {
      throw new TradeError(400, 'INVALID_PROPOSAL', `Only a PICK leg may set assignment, its only value is ${CONDITIONAL_CLAIM}, and the leg carries no protection, fallback or holder terms.`);
    }
    if (a.kind === 'CASH' && Number.isSafeInteger(a.amount) && (a.amount as number) > 0) {
      return { kind: 'CASH', amount: a.amount as number, from: a.from, to: a.to };
    }
    const id = (a.kind === 'PLAYER' || a.kind === 'DRAFT_RIGHTS') ? a.playerId : a.kind === 'PICK' ? a.pickId : undefined;
    if (!text(id)) throw new TradeError(400, 'INVALID_PROPOSAL', 'Unsupported asset or invalid cash amount.');
    const key = `${a.kind}:${id}`;
    if (ids.has(key)) throw new TradeError(400, 'DUPLICATE_ASSET', `${id} appears more than once.`);
    ids.add(key);
    return a.kind === 'DRAFT_RIGHTS' ? { kind: 'DRAFT_RIGHTS', playerId: id, from: a.from, to: a.to } : a.kind === 'PLAYER' ? { kind: 'PLAYER', playerId: id, from: a.from, to: a.to }
      : { kind: 'PICK', pickId: id, from: a.from, to: a.to, ...(claimLeg ? { assignment: CONDITIONAL_CLAIM } : {}) };
  });
  // Normalize ignored fields out of the request fingerprint; no caller-provided salary/state is used.
  return { teams: raw.teams as string[], assets, consents: [...new Set(raw.consents as string[] | undefined ?? [])].sort() };
}

/**
 * Hash authoritative rows rather than add a version column that existing writers would not bump.
 * Trade/ledger identities also detect an asset moving away and returning to its old owner (ABA).
 * Broad save-wide invalidation is intentional for this first slice. Reads happen in one snapshot.
 */
/** The same save-wide fingerprint trade previews use (sign-and-trade computes it before its staged signing). */
export function tradeStateVersion(save: SaveHandle): string { return stateVersion(save); }

function stateVersion(save: SaveHandle): string {
  const tables = [season, leagueFinancials, team, contract, contractYear, player, rosterSlot, capHold, freeAgent,
    deadMoney, draftPick, pickProtection, swapRight, capException, teamSeasonSnapshot, teamFinanceSeason,
    roleAssignment, rotationPlan, playerSeasonAdvanced, playerSeasonStats, trade, tradeAsset, transactionLedger, tradeOffer];
  // Keep extension JSON raw here: corrupt authority must yield a persistence blocker, not a
  // Drizzle JSON decoder exception while fingerprinting an otherwise reviewable preview.
  const extensionTables = ['contract_extension', 'contract_trade_restriction', 'extension_offer', 'extension_decision', 'cba_evidence'];
  const metadata = save.db.select().from(saveMeta).all().map(row => {
    const settings = { ...row.settings };
    if (settings.franchise && typeof settings.franchise === 'object' && !Array.isArray(settings.franchise)) {
      const franchise = { ...settings.franchise } as Record<string, unknown>;
      // The host's minute heartbeat cannot change a trade's authority. Keep every other key.
      delete franchise.playtimeMs;
      delete franchise.lastPlayedAt;
      if (Object.keys(franchise).length) settings.franchise = franchise;
      else delete settings.franchise;
    }
    return canonical({ ...row, settings });
  }).sort();
  return hash([metadata, ...tables.map(t => save.db.select().from(t).all().map(canonical).sort()),
    ...extensionTables.map(t => save.sqlite.prepare(`SELECT * FROM ${t}`).all().map(canonical).sort())]);
}

/**
 * Live contract models for a cap season: years up to a declined option, skipping terminated contracts
 * and contracts with no current-season year. Raw conversion remains available for callers.
 */
export function liveContractModels(contracts: (typeof contract.$inferSelect)[], years: (typeof contractYear.$inferSelect)[], capSeason: number): Map<string, Contract> {
  return new Map([...baseContractModels(contracts, years)].filter(([, c]) => c.years.some(y => y.season === capSeason)));
}

function baseContractModels(contracts: (typeof contract.$inferSelect)[], years: (typeof contractYear.$inferSelect)[]): Map<string, Contract> {
  const byContract = new Map<string, (typeof contractYear.$inferSelect)[]>();
  for (const y of years) (byContract.get(y.contractId) ?? byContract.set(y.contractId, []).get(y.contractId)!).push(y);
  const models = new Map<string, Contract>();
  for (const c of contracts) {
    const term = [...byContract.get(c.id) ?? []].sort((a, b) => a.season - b.season);
    const ended = term.find(y => y.optionExercised === false)?.season ?? Infinity;
    const live = term.filter(y => y.season < ended);
    if (c.terminatedDate) continue;
    models.set(c.id, { id: c.id, teamId: c.teamId, playerId: c.playerId, type: c.type, mechanism: c.mechanism,
      years: live.map(y => ({ season: y.season, baseSalary: y.baseSalary,
        guarantee: { type: y.guaranteeType, amount: y.guaranteeAmount }, option: y.optionType,
        likelyBonus: y.likelyBonus, unlikelyBonus: y.unlikelyBonus,
        // Reimbursed minimums and Arenas-averaged offer sheets book the persisted cap hit.
        ...(y.isReimbursedMin || c.offerSheetArenasAveraging ? { reimbursedCapHit: y.capHit } : {}) })),
      tradeKickerPct: c.tradeKickerWaived ? 0 : c.tradeKickerPct ?? 0 });
  }
  return models;
}

/** Overlay before current-year filtering: accepted pending years do not exist in contract_year.
 * Both inspection and CPU search consume this same identity-preserving ACTIVE book. */
export function canonicalTradeContractModels(save: SaveHandle, contracts: (typeof contract.$inferSelect)[], years: (typeof contractYear.$inferSelect)[], capSeason: number) {
  const overlay = overlayAcceptedExtensionYears(save, [...baseContractModels(contracts, years).values()], { mode: 'ACTIVE', season: capSeason });
  return { models: new Map(overlay.contracts.filter(c => c.years.some(y => y.season === capSeason)).map(c => [c.id, c])), blockers: overlay.blockers };
}

/** Missing owners are unsafe for every participant; other blockers follow the current contract team. */
export function tradeCommitmentBlockerApplies(blocker: { contractId: string }, contracts: (typeof contract.$inferSelect)[], teams: readonly string[]): boolean {
  const owner = contracts.find(c => c.id === blocker.contractId)?.teamId;
  return owner === undefined || teams.includes(owner);
}

const PICK_BLOCKER_TEXT: Record<string, string> = {
  PICK_SOURCE_REQUIRED: 'Stored pick-source evidence is missing; conditional rights cannot be ruled out.',
  PICK_UNAVAILABLE: 'Past, selected or extinguished pick.',
  CONDITIONAL_PICK_UNSUPPORTED: 'Conditional pick rights, exchange obligations and unresolved claims cannot move outright.',
  STEPIEN_EVIDENCE_UNAVAILABLE: 'Unresolved future exchange/conditional claims prevent authoritative Stepien validation.',
};

/** Why the trade service would refuse to move this pick outright (empty = no pick-specific blocker). */
export function pickTradeBlockers(p: typeof draftPick.$inferSelect, state: {
  nextDraftYear: number; protections: (typeof pickProtection.$inferSelect)[]; swaps: (typeof swapRight.$inferSelect)[]; source: ReturnType<typeof savedPickSource>;
}): string[] {
  const { nextDraftYear, protections, swaps, source } = state;
  const out: string[] = [];
  if (!source) out.push('PICK_SOURCE_REQUIRED');
  if (p.draftYear < nextDraftYear || p.extinguished || p.resolvedPlayerId) out.push('PICK_UNAVAILABLE');
  // An outright assignment cannot silently transfer a conditional claim or exchange obligation.
  if (p.chainParentId || protections.some(r => r.pickId === p.id) || swaps.some(s => s.pool.includes(p.id)) ||
    source?.conditions.some(n => n.draftYear === p.draftYear && n.round === p.round &&
      (n.modelledPickId === p.id || n.originalOwnerId === p.originalOwnerId || n.involvedTeamIds.includes(p.originalOwnerId))) ||
    // Slice 3: a first that P4 counts as owned by nobody is never moved outright either (for example a swap
    // right holder's own pick, which the exchange can still take).
    unresolvedFirstRoundPicks([p], state).has(p.id)) out.push('CONDITIONAL_PICK_UNSUPPORTED');
  // Slice 3: unresolved first-round claims elsewhere no longer block every first. They count as not
  // owned in the Stepien projection instead (P4, `unresolvedFirstRoundPicks`). Without source evidence
  // nothing can be ruled out, so a first stays refused.
  if (p.round === 1 && !source) out.push('STEPIEN_EVIDENCE_UNAVAILABLE');
  return out;
}

/**
 * Ruling P4 (A7, draft picks; PROVISIONAL, needs user review). Future first-round picks whose ownership
 * or conveyance is genuinely unresolved: any imported source condition (SWAP, POOL, FALLBACK, CONDITION)
 * that can touch the pick's draft (same year, round 1, the pick itself, its original owner or an
 * involved team), or an unexercised swap pool that holds it. For the Stepien check only, these count
 * as owned by nobody (`LeagueTradeContext.stepienUnowned`): the worst case for whichever team wants to
 * trade a first. The match is deliberately broad; a wider set only blocks more trades. Pick-rights
 * resolution, rulings and every other ownership read are unchanged.
 */
export function unresolvedFirstRoundPicks(rows: readonly (typeof draftPick.$inferSelect)[], state: {
  nextDraftYear: number; swaps: readonly (typeof swapRight.$inferSelect)[]; source: ReturnType<typeof savedPickSource>;
}): Set<string> {
  const { nextDraftYear, swaps, source } = state;
  const out = new Set<string>();
  for (const p of rows) {
    if (p.round !== 1 || p.draftYear < nextDraftYear) continue;
    const condition = source?.conditions.some(n => n.round === 1 && n.draftYear === p.draftYear &&
      (n.modelledPickId === p.id || n.originalOwnerId === p.originalOwnerId || n.currentOwnerId === p.originalOwnerId ||
        n.involvedTeamIds.includes(p.originalOwnerId)));
    if (condition || swaps.some(s => s.round === 1 && s.pool.includes(p.id))) out.add(p.id);
  }
  return out;
}

/**
 * Task 2E: the single saved-row reader for the shared claim classifier. Inspection, the CPU snapshot
 * and executeTrade's in-lock re-check all classify through here, so every consumer sees the same
 * rows, source record and receipt chain (executed trade_asset moves with the receipt that trade stored).
 */
export function classifySavedClaim(save: SaveHandle, p: typeof draftPick.$inferSelect, ctx: { nextDraftYear: number; source: ReturnType<typeof savedPickSource>; leagueSize: number }) {
  const transfers: PickAssignmentTransfer[] = save.db.select().from(tradeAsset).where(and(eq(tradeAsset.assetType, 'PICK'), eq(tradeAsset.refId, p.id))).all().flatMap(row => {
    const t = row.tradeId === null ? undefined : save.db.select().from(trade).where(eq(trade.id, row.tradeId)).get();
    return t && t.status === 'EXECUTED' ? [{ tradeId: t.id, fromTeamId: row.fromTeamId, toTeamId: row.toTeamId, receipt: storedAssignmentReceipts(t.matchingPlan).find(r => r.pickId === p.id) ?? null }] : [];
  });
  return classifyConditionalClaim({ pick: p, protections: save.db.select().from(pickProtection).where(eq(pickProtection.pickId, p.id)).all(),
    tupleRows: save.db.select().from(draftPick).where(and(eq(draftPick.draftYear, p.draftYear), eq(draftPick.round, p.round), eq(draftPick.originalOwnerId, p.originalOwnerId))).all(),
    swaps: save.db.select().from(swapRight).all(), capHolds: save.db.select().from(capHold).where(eq(capHold.pickId, p.id)).all(), transfers }, ctx);
}

/**
 * How a proposal is authorized and when it happens.
 *  - default: a user proposal (exactly two teams, including the saved managed team).
 *  - `cpuProposerTeamId`: a CPU-initiated proposal between two CPU teams; the other team is the
 *    counterparty the acceptance evaluator judges. A CPU proposal can never include the user's team:
 *    those become pending offers the user accepts or declines (cpuTrades.ts).
 *  - `clock`: the trade date, day index and phase when they differ from `save_meta` (the day-advance
 *    loop moves the saved date only once, at the end of a multi-day advance).
 *  - `version: false` skips the save-wide state hash (CPU commits run inside the same transaction).
 */
export interface InspectOptions {
  cpuProposerTeamId?: string;
  clock?: { date: string; dayIndex: number; phase: typeof season.$inferSelect['phase'] };
  version?: boolean;
  /** Task 3: the just-signed sign-and-trade player and its server-built CBA inputs (signAndTrade.ts only). */
  signAndTrade?: { playerId: string; inputs: SignAndTradeInputs; transactionAt: string };
  /** Reused proposal-independent inputs from `buildInspectBase` for the same save state and clock. */
  base?: InspectBase;
  /** Reused read-only acceptance evidence for the same unchanged state (CPU room-trade search only). */
  acceptanceReuse?: AcceptanceReuse;
  /** Read-only destination search: willingness is not evidence for demand preferences. Never committable. */
  demandPreferencesOnly?: boolean;
}

/**
 * Proposal-independent inspection inputs for one save state and clock. A caller that inspects many
 * proposals without writing trade inputs in between (weekly demand searches) builds it once and
 * passes it as `InspectOptions.base`; every proposal-dependent blocker is still derived per call.
 */
export function buildInspectBase(save: SaveHandle, clock?: InspectOptions['clock']) {
  const savedMeta = savedMetaRowIfAny(save);
  const savedSeason = save.db.select().from(season).orderBy(desc(season.season)).get();
  if (!savedMeta || !savedSeason) throw new TradeError(409, 'SAVE_NOT_READY', 'No active save season.');
  const meta = clock ? { ...savedMeta, currentDate: clock.date, dayIndex: clock.dayIndex } : savedMeta;
  const current = clock ? { ...savedSeason, phase: clock.phase } : savedSeason;
  // Offseason writes belong to the new cap year even before the season row rolls over.
  const capSeason = meta.currentDate >= `${current.season + 1}-07-01` ? current.season + 1 : current.season;
  const fin = seasonFinancials(save, capSeason);
  if (!fin.ok) throw new TradeError(409, 'FINANCIALS_UNAVAILABLE', `No verified ${capSeason} financial inputs.`);
  const flags = phaseInfo(current.phase);
  const nextDraftYear = nextTradableDraftYear(current.season, meta.currentDate, current.phase);
  const teams: Record<string, LeagueTradeContext['teams'][string]> = Object.create(null);
  const players: Record<string, LeagueTradeContext['players'][string]> = Object.create(null);
  const picks: Record<string, LeagueTradeContext['picks'][string]> = Object.create(null);
  /** Contract-loop blockers in original order; `teamId` scopes them to proposals involving that team (null: always). */
  const contractBlocks: { teamId: string | null; code: string; detail: string; assetId: string }[] = [];
  const pickBlocks: { code: string; detail: string; assetId: string }[] = [];
  const contracts = save.db.select().from(contract).all();
  const years = save.db.select().from(contractYear).all();
  const people = save.db.select().from(player).all();
  const slots = save.db.select().from(rosterSlot).all();
  const holds = save.db.select().from(capHold).all();
  const fas = save.db.select().from(freeAgent).all();
  const dead = save.db.select().from(deadMoney).all();
  const snapshots = save.db.select().from(teamSeasonSnapshot).all();
  const exceptions = save.db.select().from(capException).all();
  const finances = save.db.select().from(teamFinanceSeason).all();
  // Signed offer sheets reserve the offering team's room; the same helper feeds signing books.
  const reservations = offerSheetReservations(save, capSeason);
  const reservationHolds = (teamId: string) => reservations.filter(r => r.offeringTeamId === teamId)
    .map(r => ({ playerId: r.playerId, amount: r.amount, renounced: false }));
  const book = canonicalTradeContractModels(save, contracts, years, capSeason);
  const models = book.models;
  const asOf = extensionClock(meta.currentDate).evidenceAsOf;
  const restrictions = save.sqlite.prepare('SELECT contract_id, eligible_on_et FROM contract_trade_restriction WHERE effective_at<=?').all(asOf) as { contract_id: string; eligible_on_et: string }[];
  const yearsByContract = new Map<string, typeof years>();
  for (const y of years) { const list = yearsByContract.get(y.contractId); if (list) list.push(y); else yearsByContract.set(y.contractId, [y]); }
  const peopleById = new Map(people.map(p => [p.personId, p]));
  const restrictionsByContract = new Map<string, string[]>();
  for (const r of restrictions) restrictionsByContract.set(r.contract_id, [...(restrictionsByContract.get(r.contract_id) ?? []), r.eligible_on_et]);
  // A tendered qualifying offer is evidence pinned to the tendering team and its expiring contract; the player cannot
  // move on that contract before July 1 (otherwise the tender can never be accepted and rollover stays blocked).
  for (const q of Object.values(qoLedger(save))) {
    if (q.tendered && !q.acceptedContractId) restrictionsByContract.set(q.contractId, [...(restrictionsByContract.get(q.contractId) ?? []), `${q.season}-07-01`]);
  }
  for (const c of contracts) {
    const model = models.get(c.id);
    if (!model) continue;
    const term = yearsByContract.get(c.id) ?? [];
    if (term.some(y => y.season >= capSeason && y.teamId !== c.teamId)) {
      contractBlocks.push({ teamId: c.teamId, code: 'INCONSISTENT_CONTRACT', detail: 'Contract and live contract-year owners disagree.', assetId: c.playerId });
    }
    // Canonical models always include the explicit cap-season year.
    if (term.some(y => y.season === capSeason && capHit(model, capSeason) !== y.capHit)) {
      contractBlocks.push({ teamId: c.teamId, code: 'UNSUPPORTED_ACCOUNTING', detail: 'Stored cap hit cannot be reconstructed by the current salary model.', assetId: c.playerId });
    }
    // Completed short-term deals retain their payroll charge in the books, but
    // no longer establish player ownership or conflict with a subsequent deal.
    if (c.termEnd && c.termEnd < meta.currentDate) continue;
    const p = peopleById.get(c.playerId);
    if (!p) continue;
    const tradeEligibleDate = [p.tradeEligibleDate, ...(restrictionsByContract.get(c.id) ?? [])]
      .filter((d): d is string => d !== null).sort().at(-1);
    if (players[p.personId]) contractBlocks.push({ teamId: null, code: 'AMBIGUOUS_CONTRACT', detail: 'Player has multiple live contracts.', assetId: p.personId });
    players[p.personId] = { playerId: p.personId, teamId: c.teamId, contract: model,
      needsConsent: p.noTradeClause || (p.implicitVetoUntil !== null && meta.currentDate <= p.implicitVetoUntil),
      ...(tradeEligibleDate ? { tradeEligibleDate } : {}),
      ...(p.aggregationEligibleDate ? { aggregationEligibleDate: p.aggregationEligibleDate } : {}) };
  }
  const liveHolds = holds.filter(h => h.season === capSeason && !h.renounced && !fas.some(f => f.capHoldId === h.id && f.signedContractId));
  for (const t of save.db.select().from(team).all()) {
    const snapshot = snapshots.find(s => s.teamId === t.id && s.season === capSeason);
    const finance = finances.find(f => f.teamId === t.id && f.season === capSeason);
    teams[t.id] = { teamId: t.id, hardCap: snapshot?.hardCapLevel ?? 'NONE',
      cashSentThisSeason: finance?.cashSentInTrades ?? 0, cashReceivedThisSeason: finance?.cashReceivedInTrades ?? 0,
      books: { contracts: [...models.values()].filter(c => c.teamId === t.id),
        capHolds: [...liveHolds.filter(h => h.teamId === t.id)
          .map(h => ({ playerId: h.playerId ?? h.id, amount: h.amount, renounced: false })),
          ...reservationHolds(t.id)],
        deadMoney: dead.filter(d => d.teamId === t.id).map(d => ({ season: d.season, amount: d.amount })) },
      tpes: exceptions.filter(e => e.teamId === t.id && (e.type === 'TPE_STANDARD' || e.type === 'TPE_AGGREGATED') && e.remainingAmount > 0 &&
        e.createdDate <= meta.currentDate && !!e.expiryDate && e.expiryDate >= meta.currentDate)
        .map(e => ({ id: e.id, amount: e.remainingAmount, createdSeason: e.season, expiresOn: e.expiryDate! })) };
  }
  const pickRows = save.db.select().from(draftPick).all();
  // Accepted rookie amendments keep the original ROOKIE_SCALE type. Their pre-July1 poison pill
  // must follow the accepted obligation rather than rely on the contract's compatibility type/cache.
  const rookiePoisonPills = new Set((save.sqlite.prepare("SELECT contract_id FROM contract_extension WHERE kind='ROOKIE' AND executed_on_et<=? AND ? < printf('%04d-07-01',first_season)").all(meta.currentDate,meta.currentDate) as {contract_id:string}[]).map(r=>r.contract_id));
  const protections = save.db.select().from(pickProtection).all();
  const swapRows = save.db.select().from(swapRight).all();
  const swaps = swapRows.filter(s => s.exercised === null);
  const source = savedPickSource(save);
  const leagueSize = Object.keys(teams).length;
  // U16 (2H): an unrepaired legacy unfreeze without proven apron history is treated as still frozen.
  const legacyRestricted = legacyUnfreezeRestrictedPickIds(save);
  const claimCtx = { nextDraftYear, source, leagueSize, legacyRestricted };
  const livePicks = pickRows.filter(p => !p.extinguished && !p.resolvedPlayerId);
  for (const p of livePicks) {
    try { picks[p.id] = rowsToPick(p, protections.filter(r => r.pickId === p.id)); }
    catch { pickBlocks.push({ code: 'PICK_EVIDENCE_UNAVAILABLE', detail: 'Unsupported stored pick protection.', assetId: p.id }); }
    if ((p.frozenPermanent || legacyRestricted.has(p.id)) && picks[p.id]) picks[p.id]!.frozen = true;
  }
  const unowned = unresolvedFirstRoundPicks(livePicks, { nextDraftYear, swaps, source });
  let stepienOwners: LeagueTradeContext['stepienOwners'];
  let certifiedRules: NonNullable<LeagueTradeContext['stepienSwaps']> = [];
  // 2F1: certified exchange components are projected through their real rules instead of the P4 sentinel.
  if (unowned.size) {
    const horizon = readPickRightsContext(save, { fromYear: nextDraftYear, toYear: nextDraftYear + 6, legacyRestricted });
    // 2F2: certified complete rank distributions give Stepien-only final owners for their members.
    const distributed = certifiedStepienDistributions(horizon, Object.values(picks), nextDraftYear);
    if (distributed.pickIds.length) { stepienOwners = distributed.owners; for (const id of distributed.pickIds) unowned.delete(id); }
    const certified = certifiedStepienExchanges(horizon, Object.values(picks), nextDraftYear);
    if (certified.rules.length) { certifiedRules = certified.rules; for (const id of certified.pickIds) unowned.delete(id); }
  }
  const stepienUnowned = unowned.size ? [...unowned].sort() : undefined;
  return { meta, current, capSeason, fin, flags, nextDraftYear, teams, players, picks, contractBlocks, pickBlocks, contracts, people, slots, holds, fas,
    liveHolds, reservations, reservationHolds, book, models, pickRows, rookiePoisonPills, protections, swaps, source, leagueSize, legacyRestricted, claimCtx,
    stepienOwners, certifiedRules, stepienUnowned };
}
export type InspectBase = ReturnType<typeof buildInspectBase>;

export function inspect(save: SaveHandle, proposal: Trade, options: InspectOptions = {}) {
  const base = options.base ?? buildInspectBase(save, options.clock);
  const { meta, current, capSeason, fin, flags, holds, fas, reservations, reservationHolds, book, models, contracts, people, slots,
    pickRows, rookiePoisonPills, protections, swaps, source, leagueSize, legacyRestricted, claimCtx } = base;
  const ctx: LeagueTradeContext = { date: meta.currentDate, season: capSeason, lf: fin.lf,
    tradeWindowOpen: flags.allowsTrades, offseason: flags.capHoldsApply,
    nextDraftYear: base.nextDraftYear,
    teams: {}, players: {}, picks: {} };
  // Copies: per-call edits (sign-and-trade inputs) never leak into a reused base.
  const teams: Record<string, LeagueTradeContext['teams'][string]> = Object.assign(Object.create(null), base.teams);
  const players: Record<string, LeagueTradeContext['players'][string]> = Object.assign(Object.create(null), base.players);
  const picks: Record<string, LeagueTradeContext['picks'][string]> = Object.assign(Object.create(null), base.picks);
  const rights = proposal.assets.some(a => a.kind === 'DRAFT_RIGHTS') ? tradeRightsInventory(save) : [];
  ctx.draftRights = Object.fromEntries(rights.map(r => [r.playerId, { teamId: r.owner, capHold: r.holdSeason === capSeason ? r.capHold ?? 0 : 0 }]));
  const blockers: TradePreview['blockers'] = [];
  const block = (code: string, detail: string, assetId?: string) => blockers.push({ code, detail, ...(assetId ? { assetId } : {}) });
  const cpu = options.cpuProposerTeamId;
  if (cpu !== undefined) {
    if (proposal.teams.length !== 2 || !proposal.teams.includes(cpu) || (meta.userTeamId !== null && proposal.teams.includes(meta.userTeamId)) ||
      !proposal.teams.every(t => proposal.assets.some(a => a.from === t))) {
      block('TRADE_AUTHORITY_REQUIRED', 'A CPU-initiated trade needs exactly two CPU teams, both sending an asset; offers to the managed team are never committed for it.');
    }
  } else if (proposal.teams.length < 2 || proposal.teams.length > 4 || !meta.userTeamId || !proposal.teams.includes(meta.userTeamId) ||
    !proposal.assets.some(a => (proposal.teams.length === 2 || a.kind !== 'CASH') && (a.from === meta.userTeamId || a.to === meta.userTeamId))) {
    block('TRADE_AUTHORITY_REQUIRED', 'Only two to four participating teams, including the saved managed team sending or receiving an asset (a player or pick for multi-team deals), are supported.');
  }
  if (proposal.consents?.length) {
    block('CONSENT_AUTHORITY_UNAVAILABLE', 'Caller-asserted player consent is not authoritative; no persisted consent workflow is available.');
  }
  for (const b of book.blockers.filter(b => tradeCommitmentBlockerApplies(b, contracts, proposal.teams))) {
    block(b.code, b.detail, b.contractId);
  }
  for (const b of base.contractBlocks) if (b.teamId === null || proposal.teams.includes(b.teamId)) block(b.code, b.detail, b.assetId);
  const assignments: PickAssignmentSummary[] = [];
  const claimAssignable: string[] = [];
  for (const b of base.pickBlocks) block(b.code, b.detail, b.assetId);
  // Scoped to the proposal: only unexercised exchange rights whose pool holds a pick this trade
  // transfers (frozen picks cannot be included in a swap). Unrelated pools, frozen or not, stay out
  // of the context, so every other trade sees exactly the pre-lifecycle Stepien/swap context. Any
  // trade that does touch a pool is already refused by CONDITIONAL_PICK_UNSUPPORTED below.
  const traded = new Set(proposal.assets.flatMap(a => (a.kind === 'PICK' ? [a.pickId] : [])));
  const touchedSwapRows = swaps.filter(s => s.pool.some(id => traded.has(id)));
  if (touchedSwapRows.length) {
    const rightsContext = readPickRightsContext(save, {
      fromYear: Math.min(...touchedSwapRows.map(s => s.draftYear)),
      toYear: Math.max(...touchedSwapRows.map(s => s.draftYear)), legacyRestricted,
    });
    // Same builder as rights resolution: priority and any sourced U15 protection come from saved source terms.
    ctx.stepienSwaps = exchangeRules(rightsContext, e => e.rule.pickIds.some(id => traded.has(id)));
  }
  if (base.stepienOwners) ctx.stepienOwners = base.stepienOwners;
  if (base.certifiedRules.length) {
    const have = new Set((ctx.stepienSwaps ?? []).map(r => r.id));
    ctx.stepienSwaps = [...(ctx.stepienSwaps ?? []), ...base.certifiedRules.filter(r => !have.has(r.id))];
  }
  if (base.stepienUnowned) ctx.stepienUnowned = base.stepienUnowned;
  for (const a of proposal.assets) {
    if (a.kind === 'DRAFT_RIGHTS') {
      const right = rights.find(r => r.playerId === a.playerId);
      if (!right || right.owner !== a.from) block('DRAFT_RIGHTS_UNAVAILABLE', 'The sending team must own unsigned, unrostered draft rights.', a.playerId);
      else if (right.capHold === null) block('DRAFT_RIGHTS_HOLD_UNAVAILABLE', 'Rookie-scale hold authority is unavailable. Resolve the scale before trading these rights.', a.playerId);
    } else if (a.kind === 'PLAYER') {
      if (ownerTradeProtection(save, a.from, a.playerId)) block('OWNER_STAR_PROTECTED', 'GAME owner policy protects the saved franchise face from trade.', a.playerId);
      const p = people.find(p => p.personId === a.playerId);
      const c = contracts.find(c => c.id === players[a.playerId]?.contract.id);
      const slot = slots.find(s => s.playerId === a.playerId);
      if (players[a.playerId]?.needsConsent) block('CONSENT_AUTHORITY_UNAVAILABLE', 'This player requires authoritative consent; that workflow is unavailable.', a.playerId);
      if (!slot || slot.teamId !== a.from || (c && slot.slotType !== (c.type === 'TWO_WAY' ? 'TWO_WAY' : 'STANDARD'))) {
        block('STALE_ROSTER', 'Player must occupy the expected owner and contract slot.', a.playerId);
      }
      if (c && rookiePoisonPills.has(c.id)) block('SPECIAL_SALARY_INPUTS_REQUIRED', 'This accepted rookie extension requires poison-pill salary matching inputs until the extension start July 1; this workflow cannot trade it earlier.', a.playerId);
      const initialSt = options.signAndTrade?.playerId === a.playerId && c?.type === 'SIGN_AND_TRADE';
      if (c && (c.poisonPillActive || c.over38Adjust || c.offerSheetArenasAveraging || (c.type === 'SIGN_AND_TRADE' && !initialSt) || c.type === 'ROOKIE_EXTENSION')) {
        block('SPECIAL_SALARY_INPUTS_REQUIRED', 'This salary assignment needs authoritative special-contract inputs.', a.playerId);
      }
      if (p?.reacquireBlocks?.some(b => b.teamId === a.to && meta.currentDate < b.until)) block('REACQUIRE_BLOCKED', 'Recipient cannot reacquire this player yet.', a.playerId);
    } else if (a.kind === 'PICK') {
      const p = pickRows.find(p => p.id === a.pickId);
      if (!p) {
        if (!source) block('PICK_SOURCE_REQUIRED', PICK_BLOCKER_TEXT.PICK_SOURCE_REQUIRED!, a.pickId);
        continue;
      }
      if (a.assignment === CONDITIONAL_CLAIM) {
        // Task 2E: the shared classifier is the only path that opens a protected first; outright legs below stay conservative.
        const r = classifySavedClaim(save, p, claimCtx);
        if (!r.ok) { for (const b of r.blockers) block(b.code, b.detail, a.pickId); continue; }
        const fromCreditor = a.from === r.claim.creditorTeamId, toDebtor = a.to === r.claim.debtorTeamId;
        if (!fromCreditor) block('CONDITIONAL_ASSIGNMENT_AUTHORITY', `${a.from} is not the evidenced creditor of ${a.pickId} (${r.claim.creditorTeamId} holds the entitlement).`, a.pickId);
        if (toDebtor) block('CONDITIONAL_ASSIGNMENT_TO_DEBTOR', `${a.to} is the original debtor of ${a.pickId}; returning the claim to its debtor would cancel the obligation, which this assignment does not support.`, a.pickId);
        if (fromCreditor && !toDebtor) assignments.push(assignmentSummary(r.claim, a, leagueSize));
        continue;
      }
      for (const code of pickTradeBlockers(p, { nextDraftYear: current.phase === 'DRAFT' && p.resolvedPickNumber !== null ? current.season + 1 : ctx.nextDraftYear, protections, swaps, source })) {
        if (code !== 'CONDITIONAL_PICK_UNSUPPORTED') { block(code, PICK_BLOCKER_TEXT[code]!, a.pickId); continue; }
        // The hint depends on the cause: claim mode is suggested only where the shared classifier accepts this leg.
        const r = p.round === 1 && p.currentOwnerId !== p.originalOwnerId && protections.some(x => x.pickId === p.id) ? classifySavedClaim(save, p, claimCtx) : null;
        const why = !r ? 'it is not an owed, protected first-round claim, so it is not a supported conditional-claim assignment either'
          : !r.ok ? `it is not a supported conditional-claim assignment either: ${r.blockers[0]!.detail}`
            : a.from !== r.claim.creditorTeamId ? `${a.from} is not its evidenced creditor (${r.claim.creditorTeamId}), so it cannot be assigned from this side`
              : a.to === r.claim.debtorTeamId ? `${a.to} is its original debtor; returning a claim to its debtor would cancel the obligation, which no supported assignment does`
                : null;
        if (why === null) claimAssignable.push(a.pickId);
        block(code, why === null
          ? `${PICK_BLOCKER_TEXT[code]} ${a.pickId} is a supported single-year TOP_N ${r!.ok ? r!.claim.condition.n : ''} claim with an explicit EXTINGUISH fallback: resend this leg with assignment ${CONDITIONAL_CLAIM} to transfer the entire conditional entitlement.`
          : `${PICK_BLOCKER_TEXT[code]} ${a.pickId}: ${why}.`, a.pickId);
      }
    }
  }
  const st = options.signAndTrade;
  if (st && players[st.playerId]) { players[st.playerId] = { ...players[st.playerId]!, signAndTrade: st.inputs }; ctx.transactionAt = st.transactionAt; }
  // A plain HTTP assertion cannot satisfy a player's NTC or implicit veto.
  for (const right of rights.filter(r => r.holdSeason === capSeason && r.capHold !== null && r.capHold > 0)) {
    const state = teams[right.owner];
    if (state && !state.books.capHolds.some(h => h.playerId === right.playerId)) teams[right.owner] = { ...state, books: { ...state.books, capHolds: [...state.books.capHolds, { playerId: right.playerId, amount: right.capHold!, renounced: false }] } };
  }
  const unsignedHolds = new Map(proposal.teams.flatMap(teamId => ctx.offseason ? unsignedFirstRoundHolds(save, teamId, capSeason).map(h => [h.playerId, { ...h, teamId }] as const) : []));
  for (const hold of unsignedHolds.values()) {
    if (hold.amount === null) { block('DRAFT_HOLD_EVIDENCE_UNAVAILABLE', 'Unsigned first-round rights require the applicable rookie-scale cap hold. Salary authority is unavailable.', hold.playerId); continue; }
    const state = teams[hold.teamId];
    if (state) teams[hold.teamId] = { ...state, books: { ...state.books, capHolds: [...state.books.capHolds.filter(h => h.playerId !== hold.playerId), ...(hold.amount > 0 ? [{ playerId: hold.playerId, amount: hold.amount, renounced: false }] : [])] } };
  }
  const validation = validateTrade({ ...proposal, consents: [] }, { ...ctx, teams, players, picks });
  // League By-Laws 7.03 does not establish the draft-start exemption for unselected firsts.
  // Keep eligibility, valuation and the ordinary seven-future-draft validator unchanged;
  // independently require the conservative current-draft Stepien projection as well.
  const draftYear = current.season + 1;
  if (current.phase === 'DRAFT' && proposal.assets.some(a => a.kind === 'PICK' &&
    pickRows.some(p => p.id === a.pickId && p.draftYear === draftYear && p.round === 1 && !p.resolvedPlayerId && !p.extinguished))) {
    const inventory = Object.values(picks);
    const firstMoves = proposal.assets.filter(pickLeg).filter(a => picks[a.pickId]?.round === 1);
    const moved = new Map(firstMoves.map(a => [a.pickId, a.to]));
    const affected = [...new Set(firstMoves.flatMap(a => [a.from, a.to]))];
    const unowned = unresolvedFirstRoundPicks(pickRows.filter(p => !p.extinguished && !p.resolvedPlayerId), { nextDraftYear: draftYear, swaps, source });
    const authority = readPickRightsContext(save, { fromYear: draftYear, toYear: draftYear + 6, legacyRestricted });
    const distributed = certifiedStepienDistributions(authority, inventory, draftYear);
    const certified = certifiedStepienExchanges(authority, inventory, draftYear);
    for (const id of [...distributed.pickIds, ...certified.pickIds]) unowned.delete(id);
    const owners = { ...ctx.stepienOwners, ...distributed.owners };
    const rules = new Map([...(ctx.stepienSwaps ?? []), ...certified.rules].map(rule => [rule.id, rule]));
    const currentRules = [...rules.values()].filter(rule => {
      const year = picks[rule.pickIds[0]!]?.draftYear;
      return year === undefined || (year >= draftYear && year <= draftYear + 6);
    });
    const projection = projectStepien(stepienInventory(inventory.map(p => ({ ...p, currentOwnerId: moved.get(p.id) ?? owners[p.id] ?? p.currentOwnerId })), [...unowned]), draftYear, affected, currentRules);
    const missing = inventory.some(p => p.draftYear >= draftYear && p.draftYear <= draftYear + 6 && unowned.has(p.id) && (affected.includes(p.originalOwnerId) || affected.includes(p.currentOwnerId)));
    if (!source || missing || projection.unavailable || projection.violations.length) {
      const reason = !source || missing ? 'Conditional or swap ownership evidence is unavailable.' : projection.unavailable ?? projection.violations.map(v => `${v.teamId} could have no first in ${v.years[0]} and ${v.years[1]}.`).join(' ');
      block('DRAFT_STEPIEN_AUTHORITY_UNVERIFIED', `Trade blocked: Stepien legality cannot be established including the still-unselected current draft. An exemption based only on draft night starting has not been verified. ${reason}`);
    }
  }
  // validateTrade v1 projects salary deltas. Fail closed where moving holds or changing the
  // incomplete-roster charge produces a different book total; do not commit inaccurate accounting.
  for (const teamId of proposal.teams) {
    const state = teams[teamId];
    if (!state) continue;
    const outgoing = new Set(proposal.assets.filter(playerLeg).filter(a => a.from === teamId).map(a => a.playerId));
    const incoming = proposal.assets.filter(playerLeg).filter(a => a.to === teamId)
      .flatMap(a => players[a.playerId] ? [players[a.playerId]!.contract] : []);
    const rightMoves = proposal.assets.filter(a => a.kind === 'DRAFT_RIGHTS');
    const postHolds = holds.filter(h => h.season === capSeason && !h.renounced && !fas.some(f => f.capHoldId === h.id && f.signedContractId))
      .filter(h => (proposal.assets.find(a => (a.kind === 'PICK' && a.pickId === h.pickId) || (a.kind === 'DRAFT_RIGHTS' && a.playerId === h.playerId))?.to ?? h.teamId) === teamId)
      .map(h => ({ playerId: h.playerId ?? h.id, amount: h.playerId ? unsignedHolds.get(h.playerId)?.amount ?? h.amount : h.amount, renounced: false }))
      .filter(h => !unsignedHolds.has(h.playerId) || h.amount > 0)
      // A reservation never moves in a trade: it stays with the offering team.
      .concat(reservationHolds(teamId)).concat(rights.filter(r => r.holdSeason === capSeason && r.capHold !== null && r.capHold > 0 && !holds.some(h => h.playerId === r.playerId && h.season === capSeason && !h.renounced) && (rightMoves.find(a => a.kind === 'DRAFT_RIGHTS' && a.playerId === r.playerId)?.to ?? r.owner) === teamId).map(r => ({ playerId: r.playerId, amount: r.capHold!, renounced: false })));
    for (const hold of unsignedHolds.values()) {
      const destination = rightMoves.find(a => a.kind === 'DRAFT_RIGHTS' && a.playerId === hold.playerId)?.to ?? hold.teamId;
      if (destination === teamId && hold.amount !== null && hold.amount > 0 && !postHolds.some(h => h.playerId === hold.playerId)) postHolds.push({ playerId: hold.playerId, amount: hold.amount, renounced: false });
    }
    const postBooks = { ...state.books, contracts: [...state.books.contracts.filter(c => !outgoing.has(c.playerId)), ...incoming], capHolds: postHolds };
    const actual = teamSalary(postBooks, capSeason, fin.lf, { offseason: ctx.offseason });
    if (actual !== validation.teams[teamId]!.postSalary) block('SALARY_PROJECTION_UNSUPPORTED', 'Post-trade holds or incomplete-roster charges need a richer CBA trade projection.');
    // The binding sheet must stay signable with cap room when the prior team declines to match,
    // so a trade may not take the reserved total over the cap, even through salary matching.
    const mine = reservations.filter(r => r.offeringTeamId === teamId);
    const post = teamSalary(postBooks, capSeason, fin.lf, { offseason: true });
    if (mine.some(r => r.mechanism === 'CAP_ROOM') && post > fin.lf.cap) {
      block('OFFER_SHEET_ROOM_RESERVED', `${teamId} has signed offer sheet(s) awaiting a matching decision; their year-one salary stays reserved under the cap, and this trade would use that room.`);
    }
    // An NT-MLE sheet hard-caps the offering team at the First Apron once it signs; keep it signable.
    if (mine.some(r => r.mechanism === 'NT_MLE') && post > fin.lf.apron1) {
      block('OFFER_SHEET_ROOM_RESERVED', `${teamId} has a signed NT-MLE offer sheet awaiting a matching decision; with its reserved salary this trade would take the team over the First Apron hard cap that the sheet triggers.`);
    }
    {
      const ownerCheck = checkOwnerSpendingConstraint(save, teamId, actual, capSeason);
      if (!ownerCheck.allowed) {
        block('OWNER_SPENDING_LIMIT_EXCEEDED', ownerCheck.reason!);
      }
    }
  }
  const multi = !options.demandPreferencesOnly && cpu === undefined && proposal.teams.length > 2;
  const acceptances: TradeEvaluation[] = [];
  if (multi) {
    for (const teamId of proposal.teams.filter(id => id !== meta.userTeamId).sort()) {
      const result = counterpartyAcceptance(save, proposal, meta, capSeason, models,
        { cap: fin.lf.cap, minimumSalary: fin.lf.minSalaryByYOS[0]! }, { ...(current.phase === 'DRAFT' ? { currentDraftYear: current.season + 1 } : {}), nextDraftYear: ctx.nextDraftYear, targetTeamId: teamId });
      if (result.evaluation) acceptances.push(result.evaluation);
      const failure = counterpartyAcceptanceBlocker(result);
      if (failure) blockers.push({ ...failure, teamId });
    }
  }
  const result = multi || options.demandPreferencesOnly ? {} : counterpartyAcceptance(save, proposal, meta, capSeason, models,
    { cap: fin.lf.cap, minimumSalary: fin.lf.minSalaryByYOS[0]! }, { ...(current.phase === 'DRAFT' ? { currentDraftYear: current.season + 1 } : {}), nextDraftYear: ctx.nextDraftYear, ...(cpu !== undefined ? { proposerTeamId: cpu } : {}), ...(options.acceptanceReuse ? { reuse: options.acceptanceReuse } : {}) });
  const acceptance = result.evaluation;
  const acceptanceBlocker = counterpartyAcceptanceBlocker(result);
  if (!multi && acceptanceBlocker) blockers.push(acceptanceBlocker);
  return { preview: { ...(multi ? { acceptances } : {}), ...(acceptance ? { acceptance } : {}), version: options.version === false ? '' : stateVersion(save), date: meta.currentDate, season: capSeason, validation, blockers,
    committable: validation.legal && blockers.length === 0, ...(assignments.length ? { pickAssignments: assignments } : {}),
    ...(claimAssignable.length ? { claimAssignable } : {}) } satisfies TradePreview,
    meta, current, ctx: { ...ctx, teams, players, picks }, models, lf: fin.lf };
}
export type Inspection = ReturnType<typeof inspect>;

/** Pure snapshot read. Validation never creates offers, exceptions, versions or ledger rows. */
export function validateTradeProposal(save: SaveHandle, raw: unknown): TradePreview {
  const proposal = proposalInput(raw);
  return save.sqlite.transaction(() => inspect(save, proposal).preview)();
}

/** All state checks and every write share the same immediate SQLite transaction. */
export function commitTrade(save: SaveHandle, raw: unknown): TradeCommitResult {
  if (!record(raw) || !text(raw.idempotencyKey) || !/^[a-zA-Z0-9_-]{1,100}$/.test(raw.idempotencyKey) ||
    typeof raw.expectedVersion !== 'string' || !/^[a-f0-9]{64}$/.test(raw.expectedVersion)) {
    throw new TradeError(400, 'INVALID_COMMAND', 'Commit needs an idempotency key and the preview version.');
  }
  const proposal = proposalInput(raw.proposal);
  const tradeId = `trade-${raw.idempotencyKey}`;
  const offerId = `offer-${raw.idempotencyKey}`;
  const requestHash = hash({ proposal, expectedVersion: raw.expectedVersion });
  let outcome: TradeCommitResult | { rejected: TradeError };
  try {
    outcome = save.sqlite.transaction((): TradeCommitResult | { rejected: TradeError } => {
      const prior = save.db.select().from(trade).where(eq(trade.id, tradeId)).get();
      if (prior) {
        const receipt = prior.matchingPlan._commit;
        if (prior.status !== 'EXECUTED' || !record(receipt) || receipt.requestHash !== requestHash) {
          throw new TradeError(409, 'IDEMPOTENCY_CONFLICT', 'This request ID belongs to another command.');
        }
        return { tradeId, applied: false };
      }
      // A counterparty rejection is persisted negotiation memory; replaying the same command returns it unchanged.
      const rejectedOffer = save.db.select().from(tradeOffer).where(eq(tradeOffer.id, offerId)).get();
      if (rejectedOffer) {
        const memory = rejectedOffer.legalityResult?.warnings.find(w => w.code === REJECTION_MEMORY_CODE);
        let stored: { requestHash?: string; message?: string; blockers?: TradePreview['blockers'] } = {};
        try { stored = memory ? JSON.parse(memory.detail) : {}; } catch { /* treated as a conflict below */ }
        if (stored.requestHash !== requestHash) throw new TradeError(409, 'IDEMPOTENCY_CONFLICT', 'This request ID belongs to another command.');
        return { rejected: new TradeError(422, 'TRADE_REJECTED', stored.message ?? 'Counterparty rejected this proposal.', undefined, stored.blockers) };
      }
      const { preview, meta, current, ctx } = inspect(save, proposal);
      if (preview.version !== raw.expectedVersion) throw new TradeError(409, 'STALE_TRADE', 'Save state changed; validate the proposal again.');
      if (!preview.committable) {
        const message = [...preview.validation.violations, ...preview.blockers].map(v => v.detail).join(' ');
        const a = preview.acceptance;
        // Only a legal proposal refused solely by the counterparty AI becomes cooldown memory (B9 anti-exploit).
        // One-sided gifts and cash-only offers are not negotiations and leave no memory.
        if (a && !a.accepted && a.checks.exchange && preview.validation.legal && preview.blockers.length === 1 && preview.blockers[0]!.code === 'COUNTERPARTY_REJECTED' && meta.userTeamId) {
          const ids = (side: 'IN' | 'OUT') => a.components.filter(c => c.side === side).map(c => c.id).sort();
          save.db.insert(tradeOffer).values({ id: offerId, createdDate: meta.currentDate, proposerTeamId: meta.userTeamId, teamIds: [...proposal.teams].sort(),
            isUserInvolved: true, status: 'REJECTED', roundNumber: 1, parentOfferId: null,
            legalityResult: { legal: true, violations: [], warnings: [{ code: REJECTION_MEMORY_CODE, detail: JSON.stringify({
              requestHash, teamId: a.teamId, incoming: ids('IN'), outgoing: ids('OUT'), cashDelta: a.cashDelta,
              reasons: a.reasons.map(r => r.code), message, blockers: preview.blockers }) }] } }).run();
          return { rejected: new TradeError(422, 'TRADE_REJECTED', message, preview.validation, preview.blockers) };
        }
        throw new TradeError(422, 'TRADE_REJECTED', message, preview.validation, preview.blockers);
      }
      executeTrade(save, proposal, { preview, meta, current, ctx }, { tradeId, receipt: { version: 1, requestHash, expectedVersion: raw.expectedVersion },
        timestamp: new Date().toISOString() });
      return { tradeId, applied: true };
    }).immediate();
  } catch (error) {
    if (record(error) && typeof error.code === 'string' && error.code.startsWith('SQLITE_BUSY')) {
      throw new TradeError(409, 'SAVE_BUSY', 'Another writer holds this save; retry the same command.');
    }
    throw error;
  }
  // The rejection memory committed with the transaction above; report the refusal afterwards.
  if ('rejected' in outcome) throw outcome.rejected;
  return outcome;
}

export interface ExecuteOptions {
  tradeId: string;
  /** Stored as `matchingPlan._commit`: how this trade was authorized (replay receipt). */
  receipt: Record<string, unknown>;
  /** Ledger wall-clock timestamp. CPU trades pass a date-derived value so replays write identical rows. */
  timestamp: string;
  /** Extra receipt keys stored on `matchingPlan` (e.g. `_proposer`, `_generator`). */
  plan?: Record<string, unknown>;
  /** The trade offer this trade executes (an accepted CPU offer). */
  offerId?: string;
}

/**
 * The single atomic write path for an executed trade: trade row, assets, contract/roster/pick moves,
 * cash, TPEs, hard caps, snapshots, rotation reset and one ledger row per team. Callers must hold a
 * write transaction and pass a committable inspection taken inside it (user commits, CPU commits and
 * accepted CPU offers all come through here).
 */
export function executeTrade(save: SaveHandle, proposal: Trade, inspection: Pick<Inspection, 'preview' | 'meta' | 'current' | 'ctx'>, opts: ExecuteOptions): void {
  const { preview, meta, current, ctx } = inspection;
  if (!save.sqlite.inTransaction) throw new Error('executeTrade must run inside a write transaction');
  if (!preview.committable) throw new Error('executeTrade needs a committable inspection');
  const tradeId = opts.tradeId;
  // Task 2E: every claim leg must match the inspected snapshot and still carry the same relational terms.
  const claimLegs = proposal.assets.filter(pickLeg).filter(a => a.assignment === CONDITIONAL_CLAIM);
  const inspected = preview.pickAssignments ?? [];
  const stale = (detail: string) => new TradeError(409, 'STALE_TRADE', `${detail} Validate the proposal again.`);
  if (inspected.length !== claimLegs.length) throw stale('The inspected conditional claims do not match this proposal.');
  // In-lock re-classification (not only the terms digest): the source record, receipt chain, creditor
  // and debtor must all still be exactly what was inspected, whichever caller supplied the inspection.
  const claimCtx = claimLegs.length ? { nextDraftYear: ctx.nextDraftYear, source: savedPickSource(save), leagueSize: save.db.select({ id: team.id }).from(team).all().length } : null;
  // Unversioned (CPU) inspections still record the state the assignment committed against: same lock, before any write.
  const receiptVersion = claimLegs.length ? preview.version || stateVersion(save) : preview.version;
  const pickReceipts: PickAssignmentReceipt[] = claimLegs.map(a => {
    const c = inspected.find(x => x.pickId === a.pickId && x.from === a.from && x.to === a.to);
    const row = save.db.select().from(draftPick).where(eq(draftPick.id, a.pickId)).get();
    if (!c || !row || claimTermsDigest(row, save.db.select().from(pickProtection).where(eq(pickProtection.pickId, a.pickId)).all()) !== c.termsDigest) {
      throw stale(`The conditional terms of ${a.pickId} changed after inspection.`);
    }
    const now = classifySavedClaim(save, row, claimCtx!);
    if (!now.ok || now.claim.creditorTeamId !== a.from || now.claim.debtorTeamId === a.to || now.claim.sourceRecordId !== c.sourceRecordId ||
      now.claim.sourceDigest !== c.sourceDigest || now.claim.termsDigest !== c.termsDigest || now.claim.sequence !== c.sequence) {
      throw stale(`The source, creditor authority or receipt chain of ${a.pickId} changed after inspection.`);
    }
    return assignmentReceipt(c, a, receiptVersion);
  });
  // 1C5b2: verified producer pairs of moved contracts, captured before any mutation of this trade.
  const nativeTrade = captureNativeTradeHeads(save, proposal.assets.filter(playerLeg).map(a => ({ contractId: ctx.players[a.playerId]!.contract.id, from: a.from, to: a.to })), meta.currentDate);
  // Instrumented mutation: tracked extension continuity for every moved player is invalidated atomically.
  noteExtensionMutationInTransaction(save, { date: meta.currentDate, kind: 'TRADE', sourceId: tradeId, playerIds: proposal.assets.flatMap(a => (a.kind === 'PLAYER' ? [a.playerId] : [])) });
  // Task 4A5: every team in the trade loses its saved (not yet tipped-off) Active Lists.
  clearSavedActiveLists(save, proposal.teams);
  // (Body moved verbatim from commitTrade; indentation kept to keep the diff reviewable.)
      const v = preview.validation;
      const tpeIds = proposal.teams.filter(t => v.teams[t]!.tpeCreated > 0).map(t => `${tradeId}-tpe-${t}`);
      const hardCaps = proposal.teams.filter(t => v.teams[t]!.hardCapAfter !== ctx.teams[t]!.hardCap)
        .map(teamId => ({ teamId, level: v.teams[teamId]!.hardCapAfter }));
      save.db.insert(trade).values({ id: tradeId, ...(opts.offerId ? { offerId: opts.offerId } : {}), date: meta.currentDate, season: preview.season, teamIds: [...proposal.teams],
        matchingPlan: { ...v.teams, ...(preview.acceptance ? { _acceptance: preview.acceptance } : {}),
          // Assignment receipts are server-derived only: a caller plan can never supply or forge them.
          ...Object.fromEntries(Object.entries(opts.plan ?? {}).filter(([key]) => key !== '_pickAssignments')),
          ...(pickReceipts.length ? { _pickAssignments: pickReceipts } : {}), _commit: opts.receipt },
        createdTpeIds: tpeIds, hardCapsTriggered: hardCaps,
        consents: (proposal.consents ?? []).map(playerId => ({ playerId, given: true })), status: 'EXECUTED' }).run();
      for (const [i, a] of proposal.assets.entries()) {
        save.db.insert(tradeAsset).values({ id: `${tradeId}-asset-${i}`, tradeId, assetType: a.kind,
          fromTeamId: a.from, toTeamId: a.to, refId: (a.kind === 'PLAYER' || a.kind === 'DRAFT_RIGHTS') ? a.playerId : a.kind === 'PICK' ? a.pickId : null,
          amount: a.kind === 'CASH' ? a.amount : null }).run();
        if (a.kind === 'DRAFT_RIGHTS') {
          const right = tradeRightsInventory(save).find(r => r.playerId === a.playerId && r.owner === a.from);
          if (!right) throw new TradeError(409, 'STALE_DRAFT_RIGHTS', 'Draft rights changed; revalidate the trade.');
          const moved = save.db.update(draftPick).set({ currentOwnerId: a.to }).where(and(eq(draftPick.id, right.pickId), eq(draftPick.currentOwnerId, a.from), eq(draftPick.resolvedPlayerId, a.playerId))).run();
          if (moved.changes !== 1) throw new TradeError(409, 'STALE_DRAFT_RIGHTS', 'Draft rights changed.');
          save.db.update(capHold).set({ teamId: a.to }).where(eq(capHold.playerId, a.playerId)).run();
          const settings = savedMetaRow(save).settings;
          const draft = settings.draft as { retained?: Record<string, { teamId: string }>; stashed?: Record<string, { teamId: string }> } | undefined;
          if (draft?.retained?.[a.playerId] || draft?.stashed?.[a.playerId]) save.db.update(saveMeta).set({ settings: { ...settings, draft: { ...draft, ...(draft.retained?.[a.playerId] ? { retained: { ...draft.retained, [a.playerId]: { ...draft.retained[a.playerId], teamId: a.to } } } : {}), ...(draft.stashed?.[a.playerId] ? { stashed: { ...draft.stashed, [a.playerId]: { ...draft.stashed[a.playerId], teamId: a.to } } } : {}) } } }).run();
          if (right.round === 1 && right.capHold !== null && !save.db.select().from(capHold).where(and(eq(capHold.playerId, a.playerId), eq(capHold.season, right.holdSeason))).get()) save.db.insert(capHold).values({ id: `rights-hold-${right.pickId}`, teamId: a.to, playerId: a.playerId, kind: 'FIRST_ROUND_PICK', amount: right.capHold, season: right.holdSeason, renounced: false }).run();
        } else if (a.kind === 'PLAYER') {
          const c = ctx.players[a.playerId]!.contract;
          save.db.update(contract).set({ teamId: a.to }).where(and(eq(contract.id, c.id), eq(contract.teamId, a.from))).run();
          save.db.update(contractYear).set({ teamId: a.to }).where(and(eq(contractYear.contractId, c.id), gte(contractYear.season, preview.season))).run();
          assignArrivalJersey(save, a.to, a.playerId);
          save.db.update(rosterSlot).set({ teamId: a.to, since: meta.currentDate }).where(eq(rosterSlot.playerId, a.playerId)).run();
          const p = save.db.select().from(player).where(eq(player.personId, a.playerId)).get()!;
          // Calendar months, clamped at month end (Jan 31 + two months = Mar 31).
          const d = new Date(`${meta.currentDate}T00:00:00Z`);
          const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 3, 0));
          const eligible = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 2, Math.min(d.getUTCDate(), end.getUTCDate()))).toISOString().slice(0, 10);
          save.db.update(player).set({ aggregationEligibleDate: eligible,
            ...(p.birdClock ? { birdClock: { ...p.birdClock, teamId: a.to } } : {}) }).where(eq(player.personId, a.playerId)).run();
          save.db.update(roleAssignment).set({ endedAt: meta.currentDate })
            .where(and(eq(roleAssignment.playerId, a.playerId), isNull(roleAssignment.endedAt))).run();
        } else if (a.kind === 'PICK' && a.assignment === CONDITIONAL_CLAIM) {
          // Only the creditor changes; debtor, protection, source and flags stay exactly as stored.
          const r = pickReceipts.find(x => x.pickId === a.pickId)!;
          const moved = save.db.update(draftPick).set({ currentOwnerId: a.to }).where(and(eq(draftPick.id, a.pickId), eq(draftPick.currentOwnerId, a.from),
            eq(draftPick.originalOwnerId, r.debtorTeamId), eq(draftPick.extinguished, false), isNull(draftPick.resolvedPlayerId), isNull(draftPick.conveyed))).run();
          if (moved.changes !== 1) throw stale(`${a.pickId} is no longer held by ${a.from} as an open conditional claim.`);
        } else if (a.kind === 'PICK') {
          save.db.update(draftPick).set({ currentOwnerId: a.to }).where(and(eq(draftPick.id, a.pickId), eq(draftPick.currentOwnerId, a.from))).run();
          // Unsigned rookie holds travel with their unselected pick.
          save.db.update(capHold).set({ teamId: a.to }).where(and(eq(capHold.pickId, a.pickId), eq(capHold.teamId, a.from), eq(capHold.renounced, false))).run();
        }
      }
      for (const [i, teamId] of proposal.teams.entries()) {
        const outcome = v.teams[teamId]!;
        const sent = proposal.assets.filter(a => a.kind === 'CASH' && a.from === teamId).reduce((n, a) => n + (a.kind === 'CASH' ? a.amount : 0), 0);
        const received = proposal.assets.filter(a => a.kind === 'CASH' && a.to === teamId).reduce((n, a) => n + (a.kind === 'CASH' ? a.amount : 0), 0);
        const f = save.db.select().from(teamFinanceSeason).where(and(eq(teamFinanceSeason.teamId, teamId), eq(teamFinanceSeason.season, preview.season))).get();
        if (sent || received) {
          if (f) save.db.update(teamFinanceSeason).set({ cashSentInTrades: f.cashSentInTrades + sent, cashReceivedInTrades: f.cashReceivedInTrades + received,
            revenueTotal: f.revenueTotal + received, expenseTotal: f.expenseTotal + sent, operatingProfit: f.operatingProfit + received - sent })
            .where(and(eq(teamFinanceSeason.teamId, teamId), eq(teamFinanceSeason.season, preview.season))).run();
          else save.db.insert(teamFinanceSeason).values({ teamId, season: preview.season, revenueTotal: received, expenseTotal: sent, operatingProfit: received - sent,
            taxPaid: 0, isRepeater: false, taxpayerHistory: [], cashSentInTrades: sent, cashReceivedInTrades: received }).run();
        }
        if (outcome.usedTpeId) {
          const e = save.db.select().from(capException).where(eq(capException.id, outcome.usedTpeId)).get()!;
          save.db.update(capException).set({ remainingAmount: Math.max(0, e.remainingAmount - outcome.incoming), usedBy: [...e.usedBy,
            ...proposal.assets.filter(playerLeg).filter(a => a.to === teamId).map(a => ctx.players[a.playerId]!.contract.id)] })
            .where(eq(capException.id, e.id)).run();
        }
        if (outcome.tpeCreated > 0) save.db.insert(capException).values({ id: `${tradeId}-tpe-${teamId}`, teamId, type: outcome.aggregated ? 'TPE_AGGREGATED' : 'TPE_STANDARD', season: preview.season,
          originalAmount: outcome.tpeCreated, remainingAmount: outcome.tpeCreated, createdDate: meta.currentDate,
          expiryDate: `${Number(meta.currentDate.slice(0, 4)) + 1}${meta.currentDate.slice(4) === '-02-29' ? '-02-28' : meta.currentDate.slice(4)}`,
          hardCapOnUse: 'NONE', usedBy: [], sourceTradeId: tradeId, isAggregated: outcome.aggregated }).run();
        const snap = save.db.select().from(teamSeasonSnapshot).where(and(eq(teamSeasonSnapshot.teamId, teamId), eq(teamSeasonSnapshot.season, preview.season))).get();
        const accounting = { hardCapLevel: outcome.hardCapAfter, capStatus: outcome.statusAfter, apron2Above: outcome.postSalary > ctx.lf.apron2,
          usedRoomThisSeason: (snap?.usedRoomThisSeason ?? false) || outcome.path === 'CAP_ROOM' };
        if (snap) save.db.update(teamSeasonSnapshot).set(accounting).where(eq(teamSeasonSnapshot.id, snap.id)).run();
        else save.db.insert(teamSeasonSnapshot).values({ id: `${tradeId}-snapshot-${teamId}`, teamId, season: preview.season, isRepeater: false, ...accounting }).run();
        // Auto-coaching rebuilds the standing rotation from the new roster; game-specific history is retained.
        if (proposal.assets.some(a => a.kind === 'PLAYER' && (a.from === teamId || a.to === teamId))) {
          save.db.update(rotationPlan).set({ autoSubs: true, updatedAt: meta.currentDate }).where(and(eq(rotationPlan.teamId, teamId), isNull(rotationPlan.gameId))).run();
        }
        save.db.insert(transactionLedger).values({ id: `${tradeId}-ledger-${teamId}`, transactionId: tradeId, seq: i,
          timestamp: opts.timestamp, date: meta.currentDate, season: preview.season, phase: current.phase, type: 'TRADE', teamId,
          teamIds: [...proposal.teams], playerIds: proposal.assets.flatMap(a => (a.kind === 'PLAYER' || a.kind === 'DRAFT_RIGHTS') && (a.from === teamId || a.to === teamId) ? [a.playerId] : []),
          pickIds: proposal.assets.filter(pickLeg).filter(a => a.from === teamId || a.to === teamId).map(a => a.pickId),
          salaryDelta: outcome.postSalary - outcome.preSalary, cashDelta: received - sent,
          exceptionUsed: outcome.usedTpeId ? exceptionsType(save, outcome.usedTpeId) : null, hardCapTriggered: hardCaps.find(h => h.teamId === teamId)?.level ?? null,
          tradeId, notes: canonical(proposal.assets.filter(a => a.from === teamId || a.to === teamId)) }).run();
      }
  // 1C5b2: actual TRADE movement on each moved contract's native history, after every saved effect above.
  recordNativeTradeInTransaction(save, nativeTrade, tradeId, meta.currentDate);
  applyTradeDemandLanding(save, tradeId, meta.currentDate);
}

function exceptionsType(save: SaveHandle, id: string) {
  return save.db.select().from(capException).where(eq(capException.id, id)).get()!.type;
}
