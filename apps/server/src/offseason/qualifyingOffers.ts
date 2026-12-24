import {
  buildLeagueCalendar, minSalary, rosterLimitsOn, nonRookieRfaQualifyingOffer, qualifyingOfferAmount, rookieScaleYear4QualifyingOffer, standardQualifyingOfferPriorSalaryTerms,
  twoWayRfaQualifyingOffer, QO_RULE_NON_ROOKIE_RFA, QO_RULE_ROOKIE_SCALE_Y4, QO_RULE_TWO_WAY, QO_SECONDARY_ROUNDING, QO_SECONDARY_RULING,
  QO_SECONDARY_USER_APPROVED_LABEL, type LeagueFinancials, type NonRookieQoBinding, type QoSecondaryRuleId, type QualifyingOfferTerms,
} from '@nba/cba';
import { deriveSeed, isValidIsoDate, Rng } from '@nba/core';
import { isDeepStrictEqual } from 'node:util';
import { contract, contractYear, inboxMessage, person, player, saveMeta, type SaveHandle } from '@nba/schema';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { marketSalary, playerProfiles, type MarketModel } from './market.js';
import { offseasonContext, seasonLabel, type OffseasonContext } from './options.js';
import { offseasonSettings, recordEvents, writeOffseasonSettings, type OffseasonEvent } from './store.js';
import { OffseasonError, type QualifyingOfferDto } from './types.js';
import { declinedContractsBy } from '../save/liveContractYears.js';
import { ExtensionCommitmentError, readAcceptedCommitments } from '../save/extensionCommitments.js';
import { seasonFinancials } from '../save/financials.js';
import { priorTwoWaySeasons, TWO_WAY_MAX_YOS } from './freeAgency.js';
import { savedMetaColumns } from '../save/settingsMemo.js';
import { tenDayEndedBefore } from '../roster/tenDayExpiry.js';

/**
 * Qualifying offers (research/02 §5.12): a team may tender a QO by the June 29 deadline to a player
 * whose contract is expiring with 3 or fewer years of service, or who is finishing a rookie-scale deal
 * whose option was not declined. A player who is not tendered by the deadline becomes an
 * unrestricted free agent on July 1 (his team keeps its cap hold and Bird rights).
 *
 * Tendered players become restricted free agents. Supported saved STANDARD tenders can be accepted
 * by the player through the calendar; offer sheets and matching remain unavailable. Decisions persist
 * in `settings.offseason.qualifyingOffers`, keyed `${nextSeason}:${playerId}`.
 */

/** Ledger decline code and event kind for a CPU decline forced by incalculable QO terms (user ruling 2026-11-07). */
export const QO_TERMS_UNAVAILABLE_DECLINED = 'QO_TERMS_UNAVAILABLE_DECLINED' as const;

export interface QoLedgerEntry {
  playerId: string;
  teamId: string;
  contractId: string;
  /** The season the restricted rights would apply to (next season). */
  season: number;
  tendered: boolean;
  /** USER: your front office. CPU_TEAM: a seeded front office on the deadline. LAPSE: undecided past the deadline. */
  decidedBy: 'USER' | 'CPU_TEAM' | 'LAPSE';
  date: string;
  reason: string;
  /** Absent on declines and historical tenders whose exact terms were never recorded. */
  offer?: QoAmountOffer;
  /** Set when a CPU team's seeded choice was to tender but exact terms could not be calculated (user ruling 2026-11-07). */
  declineCode?: typeof QO_TERMS_UNAVAILABLE_DECLINED | typeof QO_TWO_WAY_SLOTS_FULL_DECLINED;
  /** The `qoAmountOffer` reason behind that forced decline. */
  unavailableReason?: string;
  acceptedContractId?: string;
  acceptedDate?: string;
  /** Set when a signed offer sheet resolved these restricted rights. */
  offerSheetId?: string;
  /** LAPSED: the signed sheet was still undecided at rollover and ended with no signing (user ruling 2026-11-07). */
  offerSheetOutcome?: 'MATCHED' | 'NOT_MATCHED' | 'LAPSED';
  resolvedContractId?: string;
  resolvedDate?: string;
}

/** The primary-sourced Article XI 1(e)(iv) STANDARD path (actual signature-date evidence). */
export const QO_RULE_PRIMARY = 'QO_XI_1E_IV_PRIMARY_V1' as const;
export const QO_PRIMARY_LABEL = 'primary-sourced, Article XI 1(e)(iv), printed pp.315-316' as const;

/** Which rule produced a saved amount, so the UI and reports can show its provenance. */
export type QoRuleRecord =
  | { id: typeof QO_RULE_PRIMARY; label: typeof QO_PRIMARY_LABEL }
  | { id: QoSecondaryRuleId; label: typeof QO_SECONDARY_USER_APPROVED_LABEL; ruling: typeof QO_SECONDARY_RULING;
    formula: string; rounding: string; amount: number;
    /** Rule 2 only: which branch set the amount. */
    binding?: NonRookieQoBinding;
    inputs: Record<string, number> };

/** Prior contract types each rule covers (user ruling 2026-11-07). */
const RULE_PRIOR_TYPES: Record<QoSecondaryRuleId, readonly string[]> = {
  [QO_RULE_ROOKIE_SCALE_Y4]: ['ROOKIE_SCALE'],
  [QO_RULE_NON_ROOKIE_RFA]: ['STANDARD', 'MINIMUM', 'REST_OF_SEASON'],
  [QO_RULE_TWO_WAY]: ['TWO_WAY'],
};

/** Immutable amount schedule, not a signing/acceptance contract or authority token. */
export interface QoAmountOffer {
  version: 1;
  /** Absent on offers saved before 2026-11-07 (all primary-sourced STANDARD). */
  rule?: QoRuleRecord;
  tenderTerms: QualifyingOfferTerms;
  july1Terms: QualifyingOfferTerms;
  july1EffectiveOn: string;
  evidence: {
    contractId: string; contractYearId: string; season: number;
    /** The expiring contract's type (absent on offers saved before 2026-11-07, which were STANDARD). */
    contractType?: string;
    /** Primary path only: the GAME rules need no signature evidence. */
    priorContractSignedOn?: string; signatureSource?: string;
    priorBase: number; priorLikely: number; priorUnlikely: number;
    yos: number; minimum: number; minimumSource: 'LEAGUE_FINANCIALS' | 'OFFSEASON_PROJECTION'; minimumProjected: boolean;
    starterRule: 'NOT_APPLICABLE' | 'FIRST_ROUND_PICK';
    draftEvidence?: { year: number; round: 1; pick: number };
  };
}

/**
 * Whether a saved tender's evidence supports the restricted-rights machinery downstream (cap hold at
 * expiration, player acceptance, offer sheets) for a prior contract of `priorType`.
 * Primary offers need a STANDARD-family prior and signature evidence; GAME-rule offers need the
 * labelled rule and the same contract type they were computed for.
 */
export function savedQoSupportsPrior(offer: QoAmountOffer | undefined, priorType: string): boolean {
  if (!offer || offer.version !== 1) return false;
  const rule = offer.rule;
  if (!rule || rule.id === QO_RULE_PRIMARY) {
    return priorType === (offer.evidence?.contractType ?? 'STANDARD') && RULE_PRIOR_TYPES[QO_RULE_NON_ROOKIE_RFA].includes(priorType)
      && typeof offer.evidence?.signatureSource === 'string' && !!offer.evidence.signatureSource
      && typeof offer.evidence.priorContractSignedOn === 'string' && isValidIsoDate(offer.evidence.priorContractSignedOn);
  }
  return rule.label === QO_SECONDARY_USER_APPROVED_LABEL && (RULE_PRIOR_TYPES[rule.id] ?? []).includes(priorType)
    && offer.evidence?.contractType === priorType;
}

/** Read-only and shared by the preview and the IMMEDIATE tender transaction.
 *
 * Path order (which wins when both apply): the primary-sourced Article XI 1(e)(iv) STANDARD path
 * (`primaryQoAmountOffer`) runs first. Where it yields exact terms, those are the QO. Only when it
 * refuses (no actual signature evidence, the exceptional starter/pick branch, Two-Way, rookie scale)
 * does the GAME rule for the contract type apply (`secondaryQoAmountOffer`, user ruling 2026-11-07,
 * "secondary-sourced, user-approved, Art. XI §4 as given").
 */
export function qoAmountOffer(save: SaveHandle, e: ExpiringContract, nextSeason: number): { offer: QoAmountOffer | null; reason: string | null } {
  const primary = primaryQoAmountOffer(save, e, nextSeason);
  if (primary.offer) return primary;
  const secondary = secondaryQoAmountOffer(save, e, nextSeason);
  return secondary ?? primary;
}

/**
 * GAME / user-approved rules (user ruling 2026-11-07). Null when no rule covers the contract type,
 * so the primary path's refusal stands. Amounts are whole dollars; bonuses are not carried (base only).
 */
function secondaryQoAmountOffer(save: SaveHandle, e: ExpiringContract, nextSeason: number): { offer: QoAmountOffer | null; reason: string | null } | null {
  const ruleId: QoSecondaryRuleId | undefined = (Object.keys(RULE_PRIOR_TYPES) as QoSecondaryRuleId[]).find(id => RULE_PRIOR_TYPES[id].includes(e.c.type));
  if (!ruleId) return null;
  const blocked = (reason: string) => ({ offer: null, reason: `Exact qualifying offer unavailable (${ruleId}, ${QO_SECONDARY_USER_APPROVED_LABEL}): ${reason}` });
  if (!Number.isInteger(e.nextYos) || e.nextYos < 0) return blocked('valid years-of-service evidence is required.');
  // The amount is base-only, but malformed contract data is never silently accepted.
  if (![e.y.baseSalary, e.y.likelyBonus, e.y.unlikelyBonus].every(n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)) {
    return blocked('prior salary or bonus terms are malformed.');
  }
  const fin = seasonFinancials(save, nextSeason);
  if (!fin.ok) return blocked('the persisted coming-season financials are missing or malformed.');
  const minimum = fin.lf.minSalaryByYOS[Math.min(e.nextYos, fin.lf.minSalaryByYOS.length - 1)];
  if (typeof minimum !== 'number' || !Number.isFinite(minimum) || minimum <= 0) return blocked('the relevant coming-season minimum is missing or malformed.');
  let amount: number;
  let rule: Extract<QoRuleRecord, { id: QoSecondaryRuleId }>;
  let draftEvidence: QoAmountOffer['evidence']['draftEvidence'];
  const base = { label: QO_SECONDARY_USER_APPROVED_LABEL, ruling: QO_SECONDARY_RULING, rounding: QO_SECONDARY_ROUNDING } as const;
  if (ruleId === QO_RULE_ROOKIE_SCALE_Y4) {
    const p = save.db.select().from(player).where(eq(player.personId, e.c.playerId)).get();
    // Never guess a pick: the round and pick must be on the player record.
    if (p?.draftRound !== 1 || !Number.isInteger(p.draftPick) || p.draftPick! < 1 || p.draftPick! > 30 ||
      !Number.isInteger(p.draftYear)) return blocked('the first-round draft pick is not recorded for this player.');
    if (e.y.season !== e.c.startSeason + 3) return blocked('the expiring season is not established as Year 4 of the rookie-scale contract, so the Year-4 salary is unknown.');
    const r = rookieScaleYear4QualifyingOffer({ pick: p.draftPick!, year4Salary: e.y.baseSalary });
    if (!r) return blocked('the rookie-scale row or the Year-4 salary cannot be resolved.');
    amount = r.amount;
    draftEvidence = { year: p.draftYear!, round: 1, pick: p.draftPick! };
    rule = { ...base, id: ruleId, amount, formula: 'Year-4 salary × (1 + qoIncreasePct for the pick, 2026-27 secondary-sourced, user-approved rookie-scale table)',
      inputs: { pick: p.draftPick!, year4Salary: e.y.baseSalary, qoIncreasePct: r.qoIncreasePct } };
  } else if (ruleId === QO_RULE_NON_ROOKIE_RFA) {
    const r = nonRookieRfaQualifyingOffer({ priorSalary: e.y.baseSalary, yos: e.nextYos }, fin.lf);
    if (!r) return blocked('prior salary or 0-3 years-of-service evidence is malformed.');
    amount = r.amount;
    rule = { ...base, id: ruleId, amount, binding: r.binding,
      formula: 'min(max(round(prior salary × 1.25), next-season YOS minimum + $200,000), maximum salary for the YOS (25% of the cap))',
      inputs: { priorSalary: e.y.baseSalary, priorSalary125: r.priorSalary125, minimum: r.minimum, minimumPlus200k: r.minimumPlus200k, maximum: r.maximum } };
  } else {
    if (e.nextYos > TWO_WAY_MAX_YOS) {
      return blocked(`Two-way contracts require fewer than ${TWO_WAY_MAX_YOS + 1} years of service throughout their term (starts at ${e.nextYos}).`);
    }
    if (priorTwoWaySeasons(save, e.c.playerId, e.c.teamId, nextSeason) >= 3) {
      return blocked('A player may not spend parts of more than three cap years on two-way contracts with the same team.');
    }
    const r = twoWayRfaQualifyingOffer({ yos: e.nextYos }, fin.lf);
    if (!r) return blocked('the coming-season minimum cannot be resolved.');
    amount = r.amount;
    rule = { ...base, id: ruleId, amount, formula: 'one-year standard minimum salary for the next-season YOS', inputs: { minimum: r.minimum } };
  }
  const terms: QualifyingOfferTerms = { baseSalary: amount, likelyBonus: 0, unlikelyBonus: 0 };
  return { reason: null, offer: { version: 1, rule, tenderTerms: terms, july1Terms: { ...terms }, july1EffectiveOn: `${nextSeason}-07-01`, evidence: {
    contractId: e.c.id, contractYearId: e.y.id, season: nextSeason, contractType: e.c.type,
    priorBase: e.y.baseSalary, priorLikely: e.y.likelyBonus, priorUnlikely: e.y.unlikelyBonus,
    yos: e.nextYos, minimum, minimumSource: fin.source, minimumProjected: fin.lf.isProjection,
    starterRule: 'NOT_APPLICABLE', ...(draftEvidence ? { draftEvidence } : {}),
  } } };
}

/** Article XI 1(e)(iv), printed pp.315-316 (PDF pp.339-340, 1-based).
 * Imported signed_date may be a start-season fallback; it is never execution evidence alone.
 * No source exists here for exceptional starter/pick branches or original rookie QO scales.
 */
function primaryQoAmountOffer(save: SaveHandle, e: ExpiringContract, nextSeason: number): { offer: QoAmountOffer | null; reason: string | null } {
  const blocked = (reason: string) => ({ offer: null, reason: `Exact qualifying offer unavailable: ${reason}` });
  if (e.c.type === 'TWO_WAY') return blocked('Two-Way qualifying offers are unsupported.');
  if (e.c.type === 'ROOKIE_SCALE') return blocked('original rookie-scale QO percentages, draft pick and starter/benchmark evidence are not available.');
  if (!Number.isInteger(e.nextYos) || e.nextYos < 0 || e.nextYos > 3) return blocked('valid years-of-service evidence is required.');
  let draftEvidence: QoAmountOffer['evidence']['draftEvidence'];
  if (e.nextYos >= 2) {
    const p = save.db.select().from(player).where(eq(player.personId, e.c.playerId)).get();
    // XI 1(e)(iv)'s special benchmark applies to second-round/undrafted players only.
    if (p?.draftRound !== 1 || !Number.isInteger(p.draftPick) || p.draftPick! < 1 || p.draftPick! > 30 ||
      !Number.isInteger(p.draftYear) || p.draftYear! < 1000 || p.draftYear! > e.y.season) {
      return blocked('the exceptional starter/pick rule requires explicit starter history and applicable draft benchmark evidence, or a documented first-round draft pick.');
    }
    draftEvidence = { year: p.draftYear!, round: 1, pick: p.draftPick! };
  }
  const signedOn = e.c.signedDate;
  if (!isValidIsoDate(signedOn) || signedOn > `${e.y.season + 1}-06-30`) return blocked('a valid actual prior signature date is required.');
  // Accepted in-game FA offers preserve the real execution date; imported rows require explicit provenance.
  const accepted = Object.values(offseasonSettings(save).offers ?? {}).find(o => o && o.status === 'ACCEPTED'
    && o.contractId === e.c.id && o.playerId === e.c.playerId && o.decidedDate === signedOn);
  const signatureSource = e.c.dataQuality?.signedDate === 'REAL' ? `contract:${e.c.id}:signedDate:REAL`
    : accepted ? `offseason:offers:${accepted.id}` : null;
  if (!signatureSource) return blocked('actual signature-date evidence is missing; a start-season fallback is insufficient.');
  const fin = seasonFinancials(save, nextSeason);
  if (!fin.ok) return blocked('the persisted coming-season minimum is missing or malformed.');
  const minimum = fin.lf.minSalaryByYOS[e.nextYos];
  if (typeof minimum !== 'number' || !Number.isFinite(minimum) || minimum <= 0) return blocked('the relevant coming-season minimum is missing or malformed.');
  const input = { kind: 'STANDARD' as const, priorContractSignedOn: signedOn, priorBase: e.y.baseSalary,
    priorLikely: e.y.likelyBonus, priorUnlikely: e.y.unlikelyBonus, minimum, yos: e.nextYos, starterCriteria: false };
  const rawJuly1 = qualifyingOfferAmount(input);
  const rawTender = standardQualifyingOfferPriorSalaryTerms(input);
  if (!rawJuly1 || !rawTender) return blocked('prior salary or bonus terms are malformed.');
  const roundTerms = (t: QualifyingOfferTerms): QualifyingOfferTerms => ({
    baseSalary: Math.round(t.baseSalary),
    likelyBonus: Math.round(t.likelyBonus),
    unlikelyBonus: Math.round(t.unlikelyBonus),
  });
  const july1Terms = roundTerms(rawJuly1);
  const tenderTerms = roundTerms(rawTender);
  return { reason: null, offer: { version: 1, rule: { id: QO_RULE_PRIMARY, label: QO_PRIMARY_LABEL }, tenderTerms, july1Terms, july1EffectiveOn: `${nextSeason}-07-01`, evidence: {
    contractId: e.c.id, contractYearId: e.y.id, season: nextSeason, contractType: e.c.type, priorContractSignedOn: signedOn, signatureSource,
    priorBase: input.priorBase, priorLikely: input.priorLikely, priorUnlikely: input.priorUnlikely,
    yos: e.nextYos, minimum, minimumSource: fin.source, minimumProjected: fin.lf.isProjection,
    starterRule: draftEvidence ? 'FIRST_ROUND_PICK' : 'NOT_APPLICABLE', ...(draftEvidence ? { draftEvidence } : {}),
  } } };
}

function offerDescription(offer: QoAmountOffer): string {
  const terms = (t: QualifyingOfferTerms) => `base $${t.baseSalary}, likely bonuses $${t.likelyBonus}, unlikely bonuses $${t.unlikelyBonus}`;
  const minimum = `${offer.evidence.minimumProjected ? 'saved projected GAME' : 'published'} minimum $${offer.evidence.minimum}`;
  if (offer.rule && offer.rule.id !== QO_RULE_PRIMARY) {
    return ` One-year tender: ${terms(offer.tenderTerms)} (${offer.rule.id}: ${offer.rule.formula}; ${offer.rule.label}; ${minimum}).`;
  }
  return ` One-year tender: ${terms(offer.tenderTerms)}. From ${offer.july1EffectiveOn}: ${terms(offer.july1Terms)} (Article XI 1(e)(iv); ${minimum}).`;
}

type Joined = { y: typeof contractYear.$inferSelect; c: typeof contract.$inferSelect };
export interface ExpiringContract extends Joined {
  /** The contract ends because its next-season option was declined (or lapsed / opted out). */
  endedByDecline: boolean;
  nextYos: number;
  qoEligible: boolean;
  /** True only when the initial Rookie Scale term expires, never after its accepted extension. */
  rookieScaleExpiration: boolean;
}

/**
 * Contracts with a live current-season year and no live next-season year for the same player.
 * A next-season year with an undecided option still counts as live: its outcome is not assumed.
 */
export function expiringContracts(save: SaveHandle, s: number): ExpiringContract[] {
  const accepted = readAcceptedCommitments(save);
  if (accepted.blockers.length) throw new ExtensionCommitmentError(accepted.blockers);
  const rookieExtended = new Set(accepted.commitments.filter(c=>!c.terminated && (c.agreement.data.kind === 'ROOKIE_FIXED' || c.agreement.data.kind === 'ROOKIE_SCALE_PERCENT') && c.firstSeason <= s).map(c=>c.contractId));
  const extended = new Set(accepted.commitments.filter(c => !c.terminated && c.schedule.some(y => y.season === s + 1)).map(c => c.contractId));
  const rows = (season: number): Joined[] => save.db.select({ y: contractYear, c: contract }).from(contractYear)
    .innerJoin(contract, eq(contract.id, contractYear.contractId))
    .where(and(eq(contractYear.season, season), isNull(contract.terminatedDate))).all();
  const nextYears = rows(s + 1);
  const endedNow = declinedContractsBy(save, s), endedNext = declinedContractsBy(save, s + 1);
  const continuing = new Set(nextYears.filter(({ c }) => !endedNext.has(c.id)).map(({ c }) => c.playerId));
  const declined = new Set(nextYears.filter(({ y }) => y.optionExercised === false).map(({ c }) => c.id));
  const capYearStart = buildLeagueCalendar(s + 1).keyDates.capYearStart;
  const expiring = rows(s).filter(({ c }) => !tenDayEndedBefore(c, capYearStart)
    && !endedNow.has(c.id) && !continuing.has(c.playerId) && !extended.has(c.id));
  const yos = new Map(save.db.select().from(player).where(inArray(player.personId, expiring.map((e) => e.c.playerId).concat(['']))).all().map((p) => [p.personId, p.yos]));
  return expiring.map((e) => {
    const endedByDecline = declined.has(e.c.id);
    const nextYos = yos.has(e.c.playerId) ? yos.get(e.c.playerId)! + 1 : NaN;
    const rookieScaleExpiration = e.c.type === 'ROOKIE_SCALE' && !rookieExtended.has(e.c.id);
    return { ...e, endedByDecline, nextYos, rookieScaleExpiration, qoEligible: rookieScaleExpiration ? !endedByDecline : !rookieExtended.has(e.c.id) && nextYos <= 3 };
  });
}

/** A tender whose prior contract was Two-Way: accepted, it becomes a two-way contract (user ruling 2026-11-07). */
export function isTwoWayQo(entry: Pick<QoLedgerEntry, 'offer'> | undefined): boolean {
  return entry?.offer?.evidence?.contractType === 'TWO_WAY';
}

/** Ledger decline code and event kind for a CPU two-way tender refused by the three-slot guard (user ruling 2026-11-07). */
export const QO_TWO_WAY_SLOTS_FULL_DECLINED = 'QO_TWO_WAY_SLOTS_FULL_DECLINED' as const;

/** The regular-season two-way maximum (3) for `nextSeason`. */
export function twoWaySlotMax(nextSeason: number): number {
  const cal = buildLeagueCalendar(nextSeason);
  return rosterLimitsOn(cal, cal.keyDates.regularSeasonStart).twoWayMax;
}

/**
 * Two-way slots a team has committed for `nextSeason` (user ruling 2026-11-07, tender-time guard):
 * its live next-season two-way contracts plus its tendered two-way QOs not yet accepted or resolved.
 * `extra` adds ledger entries decided earlier in the same (unwritten) deadline pass. Read-only.
 */
export function twoWayCommitments(save: SaveHandle, teamId: string, nextSeason: number, extra: Record<string, QoLedgerEntry> = {}): number {
  const ended = declinedContractsBy(save, nextSeason);
  const contracts = save.db.select({ id: contract.id }).from(contractYear).innerJoin(contract, eq(contract.id, contractYear.contractId))
    .where(and(eq(contract.teamId, teamId), eq(contract.type, 'TWO_WAY'), eq(contractYear.season, nextSeason), isNull(contract.terminatedDate))).all()
    .filter(r => !ended.has(r.id)).length;
  const outstanding = Object.values({ ...qoLedger(save), ...extra }).filter(e => e.season === nextSeason && e.teamId === teamId && e.tendered
    && isTwoWayQo(e) && !e.acceptedContractId && !e.resolvedContractId && !e.offerSheetOutcome).length;
  return contracts + outstanding;
}

export function qoLedger(save: SaveHandle): Record<string, QoLedgerEntry> {
  return offseasonSettings(save).qualifyingOffers ?? {};
}
const key = (season: number, playerId: string) => `${season}:${playerId}`;

function qoWindow(ctx: OffseasonContext): { open: boolean; reason: string | null; deadline: string } {
  const deadline = buildLeagueCalendar(ctx.season).keyDates.qoDeadline;
  if (!ctx.window.open) return { open: false, reason: ctx.window.reason, deadline };
  if (ctx.date > deadline) return { open: false, reason: `The ${deadline} qualifying-offer deadline has passed.`, deadline };
  return { open: true, reason: null, deadline };
}

/** The user's QO-eligible expiring players and their tender status. Read-only. */
export function listQualifyingOffers(save: SaveHandle, ctx: OffseasonContext): QualifyingOfferDto[] {
  if (!ctx.userTeamId || !ctx.seasonComplete) return [];
  const w = qoWindow(ctx);
  const ledger = qoLedger(save);
  const mine = expiringContracts(save, ctx.season).filter((e) => e.qoEligible && e.c.teamId === ctx.userTeamId);
  const names = new Map(save.db.select().from(person).where(inArray(person.id, mine.map((e) => e.c.playerId).concat(['']))).all()
    .map((p) => [p.id, `${p.firstName} ${p.lastName}`.trim() || p.id]));
  return mine.map((e): QualifyingOfferDto => {
    const entry = ledger[key(ctx.nextSeason, e.c.playerId)];
    const amount = entry ? { offer: entry.offer ?? null, reason: entry.tendered && !entry.offer ? 'Exact terms were not recorded for this historical tender.' : null }
      : qoAmountOffer(save, e, ctx.nextSeason);
    const status = entry ? (entry.tendered ? 'TENDERED' : 'NOT_TENDERED') : w.open ? 'PENDING' : 'NOT_TENDERED';
    return {
      playerId: e.c.playerId, name: names.get(e.c.playerId) ?? e.c.playerId, contractType: e.c.type, nextYos: e.nextYos,
      salary: e.y.baseSalary, deadline: w.deadline, status, decidedBy: entry?.decidedBy ?? null,
      actionable: w.open && !entry,
      offer: amount.offer, unavailableReason: amount.reason,
      note: entry ? entry.reason : w.open ? null : `No qualifying offer was tendered by the ${w.deadline} deadline.`,
    };
  }).sort((a, b) => b.salary - a.salary || a.playerId.localeCompare(b.playerId));
}

export interface QoDecision { playerId: string; tender: boolean; expectedOffer?: unknown }
export interface QoDecisionResult { playerId: string; tendered: boolean; applied: boolean }

function parse(input: unknown): QoDecision {
  const o = input as Partial<QoDecision> | null;
  if (!o || typeof o !== 'object' || typeof o.playerId !== 'string' || !o.playerId || o.playerId.length > 64) {
    throw new OffseasonError(400, 'INVALID_REQUEST', 'playerId must be a non-empty string.');
  }
  if (typeof o.tender !== 'boolean') throw new OffseasonError(400, 'INVALID_REQUEST', 'tender must be true or false.');
  if (Object.keys(o).some(k => !['playerId', 'tender', 'expectedOffer'].includes(k))) {
    throw new OffseasonError(400, 'INVALID_REQUEST', 'Only ordinary one-year qualifying offers are supported; unsupported terms or maximum-QO fields are not accepted.');
  }
  return { playerId: o.playerId, tender: o.tender, expectedOffer: o.expectedOffer };
}

/** Tender (or decline to tender) a qualifying offer to one of your expiring players. Idempotent; final. */
export function decideQualifyingOffer(save: SaveHandle, input: unknown): QoDecisionResult {
  const { playerId, tender, expectedOffer } = parse(input);
  const run = save.sqlite.transaction((): QoDecisionResult => {
    const ctx = offseasonContext(save);
    if (!ctx.userTeamId) throw new OffseasonError(403, 'NO_USER_TEAM', 'This save has no managed team.');
    const e = expiringContracts(save, ctx.season).find((x) => x.c.playerId === playerId);
    if (!e) throw new OffseasonError(404, 'NOT_EXPIRING', `${playerId} has no contract expiring after ${seasonLabel(ctx.season)}.`);
    if (e.c.teamId !== ctx.userTeamId) throw new OffseasonError(403, 'NOT_YOUR_PLAYER', 'Only your own expiring players can receive your qualifying offer.');
    if (!e.qoEligible) throw new OffseasonError(409, 'NOT_QO_ELIGIBLE', 'This player is not eligible for a qualifying offer and becomes an unrestricted free agent.');
    const k = key(ctx.nextSeason, playerId);
    const prior = qoLedger(save)[k];
    if (prior) {
      if (prior.tendered === tender) return { playerId, tendered: tender, applied: false };
      throw new OffseasonError(409, 'ALREADY_DECIDED', `A qualifying offer was already ${prior.tendered ? 'tendered' : 'declined'}.`);
    }
    const w = qoWindow(ctx);
    if (!w.open) throw new OffseasonError(409, 'DECISION_WINDOW_CLOSED', w.reason!);
    const amount = tender ? qoAmountOffer(save, e, ctx.nextSeason) : null;
    if (tender && !amount?.offer) throw new OffseasonError(409, 'QO_TERMS_UNAVAILABLE', amount!.reason!);
    // Two-way cap of 3 (user ruling 2026-11-07): an accepted two-way QO takes a two-way slot.
    if (tender && e.c.type === 'TWO_WAY') {
      if (e.nextYos > TWO_WAY_MAX_YOS) {
        throw new OffseasonError(409, 'TWO_WAY_INELIGIBLE', `Two-way contracts require fewer than ${TWO_WAY_MAX_YOS + 1} years of service throughout their term (starts at ${e.nextYos}).`);
      }
      if (priorTwoWaySeasons(save, e.c.playerId, e.c.teamId, ctx.nextSeason) >= 3) {
        throw new OffseasonError(409, 'TWO_WAY_TEAM_LIMIT', 'A player may not spend parts of more than three cap years on two-way contracts with the same team.');
      }
      const used = twoWayCommitments(save, e.c.teamId, ctx.nextSeason), max = twoWaySlotMax(ctx.nextSeason);
      if (used >= max) throw new OffseasonError(409, 'QO_TWO_WAY_SLOTS_FULL',
        `A two-way qualifying offer, if accepted, fills a two-way slot. You already have ${used} of ${max} two-way slots committed for ${seasonLabel(ctx.nextSeason)} (two-way contracts plus outstanding two-way qualifying offers). Free a slot first, or let him become an unrestricted free agent.`);
    }
    if (tender && !isDeepStrictEqual(expectedOffer, amount!.offer)) {
      throw new OffseasonError(409, 'QO_PREVIEW_CHANGED', 'The qualifying-offer terms or evidence changed, or the preview is missing/malformed. Refresh and review the exact offer.');
    }
    const offer = amount?.offer ?? undefined;
    const name = save.db.select().from(person).where(eq(person.id, playerId)).get();
    const label = name ? `${name.firstName} ${name.lastName}`.trim() : playerId;
    const reason = tender
      ? 'Tendered by your front office: he becomes a restricted free agent on July 1.' + offerDescription(offer!)
      : 'Not tendered by your front office: he becomes an unrestricted free agent on July 1. Your cap hold and Bird rights remain.';
    const entry: QoLedgerEntry = { playerId, teamId: e.c.teamId, contractId: e.c.id, season: ctx.nextSeason, tendered: tender, decidedBy: 'USER', date: ctx.date, reason, ...(offer ? { offer } : {}) };
    writeOffseasonSettings(save, (off) => ({ ...off, qualifyingOffers: { ...off.qualifyingOffers, [k]: entry } }));
    recordEvents(save, [{ id: `${ctx.season}:QO:${playerId}`, season: ctx.season, date: ctx.date, kind: tender ? 'QO_TENDER' : 'QO_DECLINE', entityId: playerId, summary: `${label} (${e.c.teamId}): ${reason}`, ...(offer ? { qualifyingOffer: offer } : {}) }]);
    save.db.insert(inboxMessage).values({
      id: `qo-${ctx.nextSeason}-${playerId}`, date: ctx.date, category: 'LEAGUE', from: 'League office',
      subject: `${label}: qualifying offer ${tender ? 'tendered' : 'not tendered'}`, body: reason, actions: [], read: false, resolved: false,
    }).run();
    return { playerId, tendered: tender, applied: true };
  });
  try {
    return run.immediate();
  } catch (error) {
    if ((error as { code?: string }).code === 'SQLITE_BUSY') throw new OffseasonError(503, 'SAVE_BUSY', 'The save is busy with another change. Try again.');
    throw error;
  }
}

/**
 * PROVISIONAL coefficient (coordinator, 2026-11-02): a CPU team tenders when the player's estimated
 * market value is at least `bar` × his YOS minimum, bar ~ N(1.5, 0.15) clamped to [1.2, 1.9], seeded
 * per save, team and player. Not a CBA figure; replace when a supported player-response and offer-sheet model exists.
 */
export const PROVISIONAL_CPU_QO_BAR = { mean: 1.5, sd: 0.15, min: 1.2, max: 1.9 } as const;

export function cpuTenderChoice(saveSeed: number, season: number, teamId: string, playerId: string, market: number, min: number): { tender: boolean; reason: string } {
  const b = PROVISIONAL_CPU_QO_BAR;
  const bar = Math.min(b.max, Math.max(b.min, new Rng(deriveSeed(saveSeed, 'cpu-qo', season, teamId, playerId)).nextNormal(b.mean, b.sd)));
  const m = (n: number) => `$${(n / 1e6).toFixed(1)}M`;
  return market >= min * bar
    ? { tender: true, reason: `Tendered: estimated market value ${m(market)} is worth keeping restricted rights.` }
    : { tender: false, reason: `Not tendered: estimated market value ${m(market)} is close to the ${m(min)} minimum.` };
}

/**
 * The QO deadline inside the day's transaction (ctx.date = the new day): on the deadline CPU teams
 * decide for every eligible player still undecided; after it, the user's undecided players lapse
 * (not tendered). Each decision is recorded once under a stable per-season event id.
 * A CPU "tender" choice whose exact terms are unavailable is recorded as a decline with
 * `declineCode: QO_TERMS_UNAVAILABLE_DECLINED` (user ruling 2026-11-07); it never throws for that.
 */
export function resolveQoDeadline(save: SaveHandle, ctx: OffseasonContext, lfNext: LeagueFinancials | null, model: MarketModel, automateUser = false): OffseasonEvent[] {
  const deadline = buildLeagueCalendar(ctx.season).keyDates.qoDeadline;
  if (ctx.date < deadline) return [];
  const ledger = qoLedger(save);
  const due = expiringContracts(save, ctx.season).filter((e) => e.qoEligible && !ledger[key(ctx.nextSeason, e.c.playerId)]
    && (e.c.teamId !== ctx.userTeamId || automateUser || ctx.date > deadline));
  if (!due.length) return [];
  const saveSeed = savedMetaColumns(save).saveSeed;
  const profiles = playerProfiles(save, due.map((e) => e.c.playerId), ctx.date);
  const entries: Record<string, QoLedgerEntry> = {};
  const events: OffseasonEvent[] = [];
  const lapsed: string[] = [];
  for (const e of due) {
    const pid = e.c.playerId;
    let tendered: boolean;
    let reason: string;
    let by: QoLedgerEntry['decidedBy'];
    let offer: QoAmountOffer | undefined;
    let declineCode: QoLedgerEntry['declineCode'];
    let unavailableReason: string | undefined;
    if (e.c.teamId === ctx.userTeamId && !(automateUser && ctx.date === deadline)) {
      tendered = false; by = 'LAPSE'; reason = `Not tendered: no qualifying offer was made by the ${deadline} deadline.`;
      lapsed.push(profiles.get(pid)?.name ?? pid);
    } else {
      const p = profiles.get(pid);
      if (!p || !lfNext) continue;
      ({ tender: tendered, reason } = cpuTenderChoice(saveSeed, ctx.nextSeason, e.c.teamId, pid,marketSalary(model, p, lfNext), minSalary(p.nextYos, lfNext)));
      by = 'CPU_TEAM';
      if (tendered) {
        const amount = ctx.date > deadline
          ? { offer: null, reason: `Exact qualifying offer unavailable: the ${deadline} tender deadline has passed.` }
          : qoAmountOffer(save, e, ctx.nextSeason);
        const twoWayUsed = e.c.type === 'TWO_WAY' ? twoWayCommitments(save, e.c.teamId, ctx.nextSeason, entries) : 0;
        if (amount.offer && e.c.type === 'TWO_WAY' && twoWayUsed >= twoWaySlotMax(ctx.nextSeason)) {
          // User ruling 2026-11-07: a CPU team never tenders a two-way QO that would take it past 3 two-way slots.
          tendered = false;
          declineCode = QO_TWO_WAY_SLOTS_FULL_DECLINED;
          unavailableReason = `${twoWayUsed} of ${twoWaySlotMax(ctx.nextSeason)} two-way slots are already committed (two-way contracts plus outstanding two-way qualifying offers).`;
          reason = `Not tendered: ${unavailableReason} An accepted two-way qualifying offer fills a two-way slot (user ruling 2026-11-07).`;
        } else if (amount.offer) {
          offer = amount.offer;
          reason += offerDescription(offer);
        } else {
          // User ruling 2026-11-07: a CPU team never tenders a QO it cannot state exactly. It declines,
          // an ordinary non-tender: no RFA, and the contract expires into unrestricted free agency.
          tendered = false;
          declineCode = QO_TERMS_UNAVAILABLE_DECLINED;
          unavailableReason = amount.reason ?? 'Exact qualifying offer unavailable.';
          reason = `Not tendered: ${unavailableReason} A CPU front office does not tender a qualifying offer it cannot state exactly (user ruling 2026-11-07).`;
        }
      }
    }
    entries[key(ctx.nextSeason, pid)] = { playerId: pid, teamId: e.c.teamId, contractId: e.c.id, season: ctx.nextSeason, tendered, decidedBy: by, date: ctx.date, reason,
      ...(offer ? { offer } : {}), ...(declineCode && unavailableReason ? { declineCode, unavailableReason } : {}) };
    events.push({ id: `${ctx.season}:QO:${pid}`, season: ctx.season, date: ctx.date, kind: tendered ? 'QO_TENDER' : by === 'LAPSE' ? 'QO_LAPSE' : declineCode ?? 'QO_DECLINE', entityId: pid, summary: `${profiles.get(pid)?.name ?? pid} (${e.c.teamId}): ${reason}`, ...(offer ? { qualifyingOffer: offer } : {}) });
  }
  if (!events.length) return [];
  writeOffseasonSettings(save, (off) => ({ ...off, qualifyingOffers: { ...off.qualifyingOffers, ...entries } }));
  recordEvents(save, events);
  if (lapsed.length) {
    save.db.insert(inboxMessage).values({
      id: `qo-lapse-${ctx.nextSeason}`, date: ctx.date, category: 'LEAGUE', from: 'League office',
      subject: `${lapsed.length} qualifying offer${lapsed.length === 1 ? '' : 's'} not tendered by the deadline`,
      body: `${lapsed.join('\n')}\n\nThese players become unrestricted free agents on July 1. Your cap holds and Bird rights remain until you renounce them.`,
      actions: [], read: false, resolved: false,
    }).run();
  }
  return events;
}

/**
 * Never lapse silently (coordinator condition): inside the day's transaction, while the tender window
 * is open and the user has undecided eligible players, post one reminder with a stable id.
 */
export function remindQualifyingOffers(save: SaveHandle, ctx: OffseasonContext): void {
  if (!ctx.userTeamId || !qoWindow(ctx).open) return;
  const id = `qo-reminder-${ctx.nextSeason}`;
  if (save.db.select({ id: inboxMessage.id }).from(inboxMessage).where(eq(inboxMessage.id, id)).get()) return;
  const pending = listQualifyingOffers(save, ctx).filter((q) => q.status === 'PENDING');
  if (!pending.length) return;
  const deadline = qoWindow(ctx).deadline;
  save.db.insert(inboxMessage).values({
    id, date: ctx.date, category: 'LEAGUE', from: 'League office',
    subject: `Qualifying offers due by ${deadline}: ${pending.length} of your players`,
    body: `${pending.map((q) => q.name).join('\n')}\n\nTender a qualifying offer on the Offseason page to keep restricted rights. Any player still undecided after ${deadline} is not tendered and becomes an unrestricted free agent on July 1.`,
    actions: [], read: false, resolved: false,
  }).run();
}

/** Whether `playerId`'s rights were tendered for `season` (restricted free agency). */
export function isTendered(save: SaveHandle, season: number, playerId: string): boolean {
  return qoLedger(save)[key(season, playerId)]?.tendered === true;
}
