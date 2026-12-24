import { assignArrivalJersey } from '../history/jerseyRetirement.js';
import { produceNativeSigningInTransaction } from '../contracts/nativeHistoryWriters.js';
import {
  buildLeagueCalendar, capHit, makeContract, minSalary, phaseAt, rosterLimitsOn, validateSigning, type CapHoldEntry, type Contract, type ContractYear,
  type LeagueCalendar, type OptionType,
} from '@nba/cba';
import {
  capHold, contract, contractYear, draftPick, freeAgent, inboxMessage, person, player, playerPhysical, rosterSlot, saveMeta,
  transactionLedger, type SaveHandle,
} from '@nba/schema';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { teamSigningState } from '../offseason/freeAgency.js';
import { pendingSheetCommitmentViolations } from '../offseason/offerSheets.js';
import { championId } from '../season/postseason.js';
import { noRookieScaleProvider, resolveFinancials, seasonLabel, type RookieScaleProvider, type RookieScaleSourceDto } from './financials.js';
import { currentSeasonRow } from './order.js';
import { savedSettingsIfAny, savedMetaColumnsIfAny, savedMetaColumns } from '../save/settingsMemo.js';
import { DraftActionError, immediate } from './select.js';
import { unsignedFirstRoundHolds } from './holds.js';

/**
 * C3: draft rights are separate from contracts.
 *
 * A made pick gives the drafting team the player's RIGHTS (derived from `draft_pick.resolved_player_id` and
 * `player.draft_team_id`; nothing is duplicated). A right is then:
 *  - SIGNED once an active contract exists for the player (contract + contract_year + roster slot);
 *  - RETAINED after an explicit decision to keep the unsigned rights, stored in `settings.draft.retained`;
 *  - UNSIGNED otherwise.
 * Round 1 signs a rookie-scale contract. Round 2 can sign a three-/four-year second-round
 * exception or a two-way; both paths use the shared signing validator.
 */

export type DraftRightStatus = 'SIGNED' | 'RETAINED' | 'UNSIGNED';

export interface RookieTermsDto {
  season: number;
  scalePct: number;
  salaries: number[];
  options: OptionType[];
  /** True when the salaries come from projected (not published) league financials. */
  projected: boolean;
  /** Fictional-future GAME scale, separate from published League salary tables. */
  gameScale: boolean;
  /** Scale provenance kind and player-facing label (e.g. GAME projection from the secondary-sourced, user-approved 2026-27 scale). */
  scaleSource: RookieScaleSourceDto;
}

export interface DraftRightDto {
  /** Applicable unsigned hold; null means scale authority is unavailable, not zero. */
  capHold: number | null;
  playerId: string;
  playerName: string;
  pickId: string;
  year: number;
  round: number;
  /** Position within the round. */
  number: number | null;
  overall: number | null;
  teamId: string;
  isUser: boolean;
  status: DraftRightStatus;
  contractId: string | null;
  retainedBy: 'USER' | 'CPU' | null;
  /** Why the right is in its state, or what it is waiting for. */
  reason: string;
  /** Standard 120% terms when a first-round signing can be built now; null with `signBlockedReason` otherwise. */
  terms: RookieTermsDto | null;
  signBlockedReason: string | null;
  /** P10-4 stash election (Art. VII §4(e)): null when none. `active` = hold excluded and signing barred. */
  stash: { electedOn: string; holdReturns: string; active: boolean } | null;
  /** True when the right is eligible for a stash election today. */
  canStash: boolean;
}

export interface DraftRightsDto { year: number; rights: DraftRightDto[] }

interface RetainedEntry { year: number; pickId: string; teamId: string; by: 'USER' | 'CPU'; date: string; reason: string }
/**
 * P10-4 draft-and-stash, per the verified CBA correction (Art. VII §4(e); plan note 2026-11-12):
 * before the regular season opens in the pick's first cap year, team and player may make the written
 * no-sign election. It removes the first-round hold and keeps the rights, but the player cannot sign
 * in that cap year; the hold (120% of the original pick's scale) returns on the next July 1, when a
 * rookie-scale signing becomes possible again at the original selection position. Overseas contracts
 * themselves are not modelled; the election is the only way to a zero hold.
 */
interface StashEntry { year: number; pickId: string; teamId: string; electedOn: string; holdReturns: string }
interface DraftSettings { version: 1; retained: Record<string, RetainedEntry>; stashed: Record<string, StashEntry>; renounced: Record<string, { teamId: string; date: string }> }

/** Cap year of a date: it starts on July 1. */
const capYearOf = (date: string) => Number(date.slice(0, 4)) - (date.slice(5) < '07-01' ? 1 : 0);
const stashActive = (e: StashEntry, date: string) => date < e.holdReturns;
/** Unsigned first-round hold: 120% of the applicable scale (Art. VII §4(e)), not 100%. */
export const FIRST_ROUND_HOLD_PCT = 120;
const firstRoundHold = (yearOneScale: number) => Math.round((yearOneScale * FIRST_ROUND_HOLD_PCT) / 100);

export interface RookieOptions { scaleProvider?: RookieScaleProvider }

export const DEFAULT_SCALE_PCT = 120;
export const SECOND_ROUND_REASON = 'Second-round rights may be signed via the second-round pick exception (3–4 years including the final team option) or as a two-way contract.';
const ROOKIE_OPTIONS: OptionType[] = ['NONE', 'NONE', 'ROOKIE_TEAM_OPTION', 'ROOKIE_TEAM_OPTION'];

export type SecondRoundMechanism = 'SECOND_ROUND_EXCEPTION' | 'TWO_WAY_SLOT';

export interface SecondRoundSigningOptions {
  mechanism?: SecondRoundMechanism;
  years?: number;
}

function draftSettings(save: SaveHandle): { all: Record<string, unknown>; draft: DraftSettings } {
  const all = (savedSettingsIfAny(save) ?? {}) as Record<string, unknown>; // memo (Item 10 perf): frozen, copy-on-write
  const raw = all.draft as Partial<DraftSettings> | undefined;
  return { all, draft: { version: 1, retained: { ...(raw?.retained ?? {}) }, stashed: { ...(raw?.stashed ?? {}) }, renounced: { ...(raw?.renounced ?? {}) } } };
}

/** Spread every other namespace (and every other key of `draft`); never replace the whole document. */
function writeRetained(save: SaveHandle, retained: Record<string, RetainedEntry>) {
  writeDraft(save, { retained });
}
function writeDraft(save: SaveHandle, patch: Partial<Pick<DraftSettings, 'retained' | 'stashed' | 'renounced'>>) {
  const { all } = draftSettings(save);
  const prev = (all.draft ?? {}) as Record<string, unknown>;
  save.db.update(saveMeta).set({ settings: { ...all, draft: { ...prev, version: 1, ...patch } } }).where(eq(saveMeta.id, 'save')).run();
}

interface RightRow {
  playerId: string; playerName: string; pickId: string; year: number; round: number; number: number | null; overall: number | null; teamId: string;
}

function rightRows(save: SaveHandle, year: number): RightRow[] {
  const { draft } = draftSettings(save);
  return save.db.select({ pk: draftPick, pl: player, pe: person }).from(draftPick)
    .innerJoin(player, eq(player.personId, draftPick.resolvedPlayerId)).innerJoin(person, eq(person.id, player.personId))
    .where(and(eq(draftPick.draftYear, year), eq(draftPick.extinguished, false)))
    .orderBy(asc(draftPick.round), asc(draftPick.resolvedPickNumber), asc(draftPick.id)).all()
    .filter(({ pl }) => !draft.renounced[pl.personId])
    .map(({ pk, pl, pe }) => ({
      playerId: pl.personId, playerName: `${pe.firstName} ${pe.lastName}`.trim(), pickId: pk.id, year, round: pk.round,
      number: pk.resolvedPickNumber, overall: pl.draftPick, teamId: pk.currentOwnerId,
    }));
}

/** A signing consumes the right permanently, including after waiver or expiry. */
function signedContractId(save: SaveHandle, playerId: string): string | null {
  return save.db.select({ id: contract.id }).from(contract)
    .where(eq(contract.playerId, playerId)).get()?.id ?? null;
}

interface Window { ok: true; date: string; season: number; calendar: LeagueCalendar }

/** Rookie contracts for draft year Y start in season Y; they can be signed from the draft through cap year Y. */
function signingWindow(save: SaveHandle, year: number): Window | { ok: false; reason: string } {
  const s = currentSeasonRow(save);
  const date = savedMetaColumnsIfAny(save)?.currentDate;
  if (!s || !date) return { ok: false, reason: 'There is no active season.' };
  if (s.season === year - 1 && !championId(save, s.season)) return { ok: false, reason: `Rookie contracts open after the ${year} draft.` };
  if (s.season !== year - 1 && s.season !== year) return { ok: false, reason: `The ${year} rookie signing window is not open in the ${seasonLabel(s.season)} season.` };
  const capYear = date >= `${year}-07-01` ? year : year - 1;
  const calendar = buildLeagueCalendar(capYear);
  try { phaseAt(calendar, date); } catch { return { ok: false, reason: `${date} is outside the ${year} rookie signing window.` }; }
  return { ok: true, date, season: year, calendar };
}

/** P10-4: a stashed right whose hold has returned signs in the current cap year (contract starts that season). */
function laterWindow(save: SaveHandle, right: RightRow): Window | { ok: false; reason: string } {
  const date = savedMetaColumnsIfAny(save)?.currentDate;
  if (!date) return { ok: false, reason: 'There is no active season.' };
  const capYear = capYearOf(date);
  if (capYear <= right.year) return { ok: false, reason: `${right.playerName} cannot sign in the ${seasonLabel(right.year)} cap year after the stash election.` };
  const calendar = buildLeagueCalendar(capYear);
  try { phaseAt(calendar, date); } catch { return { ok: false, reason: `${date} is outside the ${seasonLabel(capYear)} signing calendar.` }; }
  return { ok: true, date, season: capYear, calendar };
}

/** Contracts on a team's books for a season: active, with declined option years removed. */
function teamBooksContracts(save: SaveHandle, teamId: string): Contract[] {
  const rows = save.db.select({ c: contract, y: contractYear }).from(contract)
    .innerJoin(contractYear, eq(contractYear.contractId, contract.id))
    .where(and(eq(contract.teamId, teamId), isNull(contract.terminatedDate)))
    .orderBy(asc(contract.id), asc(contractYear.season)).all();
  const byId = new Map<string, Contract & { years: ContractYear[] }>();
  for (const { c, y } of rows) {
    if (y.optionExercised === false) continue;
    let k = byId.get(c.id);
    if (!k) { k = { id: c.id, playerId: c.playerId, teamId: c.teamId, type: c.type, mechanism: c.mechanism, years: [] }; byId.set(c.id, k); }
    const year: ContractYear = { season: y.season, baseSalary: y.baseSalary, guarantee: { type: y.guaranteeType, amount: y.guaranteeAmount },
      option: y.optionType, likelyBonus: y.likelyBonus, unlikelyBonus: y.unlikelyBonus };
    if (y.isReimbursedMin) year.reimbursedCapHit = y.capHit;
    k.years.push(year);
  }
  return [...byId.values()];
}

type Built =
  | { ok: true; contract: Contract; terms: RookieTermsDto; window: Window; violations: string[] }
  | { ok: false; reason: string };

/** Build the rookie-scale contract for a first-round right and validate it through `validateSigning`. */
function buildSigning(save: SaveHandle, right: RightRow, scalePct: number, provider: RookieScaleProvider, rights: RightRow[]): Built {
  if (right.round !== 1 || right.number === null) return { ok: false, reason: SECOND_ROUND_REASON };
  const { draft } = draftSettings(save);
  const stash = draft.stashed[right.playerId];
  const today = savedMetaColumnsIfAny(save)?.currentDate ?? '';
  if (stash && stashActive(stash, today)) return { ok: false, reason: `Stash election: ${right.playerName} cannot sign until ${stash.holdReturns}.` };
  const window = stash || capYearOf(today) > right.year ? laterWindow(save, right) : signingWindow(save, right.year);
  if (!window.ok) return window;
  // The contract season is the signing cap year; a later signing keeps the original selection position.
  const season = window.season;
  const fin = resolveFinancials(save, season, provider);
  if (!fin.ok) return fin;
  const scale = fin.rookieScale[right.number - 1];
  if (!scale) return { ok: false, reason: `The ${seasonLabel(season)} rookie scale has no amount for pick ${right.number}.` };
  const salaries = scale.slice(0, 4).map((a) => Math.round((a * scalePct) / 100));
  const id = `rookie-${right.year}-${right.pickId}`;
  const built = makeContract({ id, playerId: right.playerId, teamId: right.teamId, mechanism: 'ROOKIE_EXCEPTION', type: 'ROOKIE_SCALE',
    startSeason: season, salaries, options: ROOKIE_OPTIONS });
  // Years 1–2 are guaranteed; the rookie team-option years become guaranteed only when exercised.
  const c: Contract = { ...built, years: built.years.map((y) => (y.option === 'ROOKIE_TEAM_OPTION' ? { ...y, guarantee: { type: 'NONE', amount: 0 } } : y)) };

  // Cap holds: persisted holds plus the 120% scale hold of every other unsigned first-round right the team
  // holds, including earlier-year stashed rights whose hold has returned; an active stash election has none.
  const state = teamSigningState(save, right.teamId, season - 1, { rookieScale: fin.rookieScale });
  const holds: CapHoldEntry[] = [...state.books.capHolds];
  const others = [...rights, ...stashedRows(save, draft, right.teamId).filter((o) => !rights.some((x) => x.playerId === o.playerId))];
  for (const other of others) {
    if (other.teamId !== right.teamId || other.round !== 1 || other.number === null || other.playerId === right.playerId) continue;
    if (holds.some((h) => h.playerId === other.playerId) || signedContractId(save, other.playerId)) continue;
    const st = draft.stashed[other.playerId];
    if (st && stashActive(st, window.date)) continue;
    const amount = fin.rookieScale[other.number - 1]?.[0];
    if (amount) holds.push({ playerId: other.playerId, amount: firstRoundHold(amount), renounced: false });
  }
  const result = validateSigning(c, { playerId: right.playerId, yos: 0, birdRights: 'NONE', ...waivedSigningEvidence(save, right.playerId, right.year, window.date) }, {
    ...state, books: { ...state.books, capHolds: holds },
  }, { date: window.date, season, lf: fin.lf, calendar: window.calendar, avgSalary: fin.avgSalary });
  return {
    ok: true, contract: c, window, violations: [...result.violations.map((v) => v.detail), ...pendingSheetCommitmentViolations(save, c)],
    terms: { season, scalePct, salaries, options: [...ROOKIE_OPTIONS], projected: fin.projected, gameScale: fin.gameScale, scaleSource: fin.scaleSource },
  };
}

/** Article VII 6(k): three or four total years, including the final team option; or a Two-Way. */
function buildSecondRoundSigning(save: SaveHandle, right: RightRow, opts: SecondRoundSigningOptions = {}): Built {
  if (right.round !== 2) return { ok: false, reason: 'Expected a second-round pick.' };
  const date = savedMetaColumns(save).currentDate;
  const window = capYearOf(date) > right.year ? laterWindow(save, right) : signingWindow(save, right.year);
  if (!window.ok) return window;
  const signingYear = window.season;
  const fin = resolveFinancials(save, signingYear, noRookieScaleProvider);
  if (!fin.ok) return fin;

  const mechanism = opts.mechanism ?? 'SECOND_ROUND_EXCEPTION';
  const id = `rookie-${right.year}-${right.pickId}`;

  let c: Contract;
  let salaries: number[];
  let options: OptionType[];

  if (mechanism === 'TWO_WAY_SLOT') {
    salaries = [fin.lf.twoWaySalary];
    options = ['NONE'];
    c = makeContract({
      id, playerId: right.playerId, teamId: right.teamId, mechanism: 'TWO_WAY_SLOT', type: 'TWO_WAY',
      startSeason: signingYear, salaries, options,
    });
  } else {
    if (opts.years !== undefined && opts.years !== 3 && opts.years !== 4) return { ok: false, reason: 'Second-round exception terms must be three or four years including the team option.' };
    const years = opts.years ?? 3;
    salaries = years === 3
      ? [minSalary(0, fin.lf), minSalary(1, fin.lf), minSalary(2, fin.lf)]
      : [minSalary(2, fin.lf), minSalary(2, fin.lf), minSalary(2, fin.lf), minSalary(3, fin.lf)];
    options = years === 3 ? ['NONE', 'NONE', 'TEAM'] : ['NONE', 'NONE', 'NONE', 'TEAM'];
    c = makeContract({
      id, playerId: right.playerId, teamId: right.teamId, mechanism: 'SECOND_ROUND_EXCEPTION', type: 'STANDARD',
      startSeason: signingYear, salaries, options,
    });
  }

  const secondRoundInput = mechanism === 'SECOND_ROUND_EXCEPTION' ? {
    playerId: right.playerId, teamId: right.teamId, season: signingYear, minimums: salaries.map((_, i) => minSalary(i, fin.lf)),
    firstYearCeiling: minSalary(salaries.length === 3 ? 1 : 2, fin.lf),
    secondYearCeiling: minSalary(2, fin.lf),
  } : undefined;

  const result = validateSigning(c, { playerId: right.playerId, yos: 0, birdRights: 'NONE', ...waivedSigningEvidence(save, right.playerId, signingYear, window.date) }, {
    ...teamSigningState(save, right.teamId, signingYear - 1),
    ...(secondRoundInput ? { secondRound: secondRoundInput } : {}),
  }, { date: window.date, season: signingYear, lf: fin.lf, calendar: window.calendar, avgSalary: fin.avgSalary });

  return {
    ok: true, contract: c, window, violations: [...result.violations.map((v) => v.detail), ...pendingSheetCommitmentViolations(save, c)],
    terms: {
      season: signingYear, scalePct: 100, salaries, options, projected: fin.projected, gameScale: fin.gameScale,
      scaleSource: { kind: 'LEAGUE_TABLE', anchor: null, algorithm: null, label: mechanism === 'TWO_WAY_SLOT' ? 'Two-way rookie contract' : 'Second-round exception minimum scale' },
    },
  };
}

function describeRight(save: SaveHandle, row: RightRow, userTeamId: string | null, retained: Record<string, RetainedEntry>,
  provider: RookieScaleProvider, rows: RightRow[]): DraftRightDto {
  const contractId = signedContractId(save, row.playerId);
  const kept = contractId ? undefined : retained[row.playerId];
  const status: DraftRightStatus = contractId ? 'SIGNED' : kept ? 'RETAINED' : 'UNSIGNED';
  let terms: RookieTermsDto | null = null;
  let signBlockedReason: string | null = null;
  if (!contractId) {
    const built = row.round === 1
      ? buildSigning(save, row, DEFAULT_SCALE_PCT, provider, rows)
      : buildSecondRoundSigning(save, row);
    if (!built.ok) signBlockedReason = built.reason;
    else if (built.violations.length) signBlockedReason = built.violations.join(' ');
    else terms = built.terms;
  }
  const reason = contractId ? 'Draft rights consumed by a signed contract; later waiver or expiry does not restore them.'
    : kept ? `Rights retained${kept.by === 'CPU' ? ' by the front office' : ''}: ${kept.reason}`
    : row.round === 1
      ? 'Awaiting a rookie-scale signing or an explicit decision to retain the rights.'
      : 'Awaiting a second-round or two-way signing or an explicit decision to retain the rights.';
  const { draft } = draftSettings(save);
  const st = contractId ? undefined : draft.stashed[row.playerId];
  const date = savedMetaColumnsIfAny(save)?.currentDate ?? '';
  const stash = st ? { electedOn: st.electedOn, holdReturns: st.holdReturns, active: stashActive(st, date) } : null;
  const stashReason = stash ? (stash.active
    ? `Stash election ${stash.electedOn}: no cap hold, cannot sign until ${stash.holdReturns}.`
    : `Stash election ended ${stash.holdReturns}: the ${FIRST_ROUND_HOLD_PCT}% hold is back and he can sign at his original pick's scale.`) : null;
  return { ...row, isUser: userTeamId !== null && row.teamId === userTeamId, status, contractId, retainedBy: kept?.by ?? null,
    capHold: contractId || row.round === 2 || stash?.active ? 0 : null,
    reason: stashReason ?? reason, terms, signBlockedReason, stash, canStash: !contractId && !st && stashWindowReason(row, date) === null };
}

/** Why a right cannot make the stash election today, or null when it can. */
function stashWindowReason(row: RightRow, date: string): string | null {
  if (row.round !== 1 || row.number === null) return 'Only first-round rights carry a hold to remove.';
  const opening = buildLeagueCalendar(row.year).keyDates.regularSeasonStart;
  if (date >= opening) return `The stash election must be made before the ${seasonLabel(row.year)} regular season opens (${opening}).`;
  return null;
}

/** Earlier-year stashed rights of a team that are still unsigned (they persist across draft years). */
function stashedRows(save: SaveHandle, draft: DraftSettings, teamId?: string): RightRow[] {
  const years = [...new Set(Object.values(draft.stashed).filter((e) => !teamId || e.teamId === teamId).map((e) => e.year))].sort();
  return years.flatMap((y) => rightRows(save, y).filter((r) => draft.stashed[r.playerId] && !signedContractId(save, r.playerId)));
}

/** Read-only rights view for a draft year. */
export function draftRights(save: SaveHandle, year: number, opts: RookieOptions = {}): DraftRightsDto {
  const userTeamId = savedMetaColumnsIfAny(save)?.userTeamId ?? null;
  const { draft } = draftSettings(save);
  const rows = rightRows(save, year);
  const provider = opts.scaleProvider ?? noRookieScaleProvider;
  // Retained second-rounders and stashes remain a reserve across draft years. A signed
  // contract consumes the right permanently, including after waiver or contract expiry.
  const signed = new Set(save.db.select({ playerId: contract.playerId }).from(contract).all().map(c => c.playerId));
  const priorYears = [...new Set([...Object.values(draft.retained), ...Object.values(draft.stashed)].map(r => r.year))].filter(y => y < year);
  const earlier = priorYears.flatMap(y => rightRows(save, y).filter(r => !signed.has(r.playerId) && (draft.retained[r.playerId] || draft.stashed[r.playerId])));
  const all = [...rows, ...earlier];
  const capYear = Math.max(year, capYearOf(savedMetaColumns(save).currentDate));
  const fin = resolveFinancials(save, capYear, provider);
  const holds = new Map([...new Set(all.map(r => r.teamId))].flatMap(team => unsignedFirstRoundHolds(save, team, capYear, fin.ok ? fin.rookieScale : undefined)).map(h => [h.playerId, h.amount]));
  return { year, rights: all.map(r => {
    const view = describeRight(save, r, userTeamId, draft.retained, provider, rows);
    return { ...view, capHold: view.status === 'SIGNED' || r.round === 2 || view.stash?.active ? 0 : holds.get(r.playerId) ?? null };
  }) };
}

/**
 * Status of every made pick's rights without building contracts (cheap; used by readiness).
 * Round-1 rights are resolved when SIGNED or RETAINED.
 */
export function rightsStatus(save: SaveHandle, year: number): { pickId: string; playerId: string; round: number; status: DraftRightStatus }[] {
  const { draft } = draftSettings(save);
  return rightRows(save, year).map((r) => ({
    pickId: r.pickId, playerId: r.playerId, round: r.round,
    status: signedContractId(save, r.playerId) ? 'SIGNED' : draft.retained[r.playerId] ? 'RETAINED' : 'UNSIGNED',
  }));
}

export interface RookieSigning {
  playerId: string;
  playerName: string;
  teamId: string;
  contractId: string;
  terms: RookieTermsDto;
}

/** Contract + contract years + roster slot + ledger row; removes any retained-rights entry. Runs inside a transaction. */
function commitSigning(save: SaveHandle, right: RightRow, built: Extract<Built, { ok: true }>): RookieSigning {
  const c = built.contract;
  const violations = pendingSheetCommitmentViolations(save, c);
  if (violations.length) throw new DraftActionError(409, 'SIGNING_ILLEGAL', violations.join(' '));
  const { date } = built.window;
  const isTwoWay = c.type === 'TWO_WAY';
  save.db.insert(contract).values({
    id: c.id, playerId: c.playerId, teamId: c.teamId, type: c.type, mechanism: c.mechanism, signedDate: date, startSeason: built.terms.season,
    tradeKickerPct: null, tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false,
    over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false,
    dataQuality: built.terms.projected ? { salary: 'DERIVED' } : null,
  }).run();
  c.years.forEach((y, i) => {
    const hit = capHit(c, y.season);
    // Year-3 option is decided by Oct 31 of year 2, year-4 by Oct 31 of year 3.
    const deadline = y.option === 'ROOKIE_TEAM_OPTION' ? buildLeagueCalendar(right.year + i - 1).keyDates.rookieOptionDeadline : null;
    save.db.insert(contractYear).values({
      id: `${c.id}-${y.season}`, contractId: c.id, teamId: c.teamId, season: y.season, baseSalary: y.baseSalary, capHit: hit, taxHit: hit,
      guaranteeType: y.guarantee.type, guaranteeAmount: y.guarantee.amount, optionType: y.option, optionDeadline: deadline,
      optionExercised: null, likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false, leagueReimbursement: null,
    }).run();
  });
  // Replace the signing player's persisted rights hold, as validation does.
  save.db.delete(capHold).where(and(eq(capHold.teamId, right.teamId), eq(capHold.season, built.terms.season), eq(capHold.playerId, right.playerId))).run();
  // Players drafted before C3 have no physical row; roster views join on it. Same flagged defaults as commitPick.
  save.db.insert(playerPhysical).values({ playerId: right.playerId, heightIn: 78, weightLb: 215, lateGrowthFlag: false,
    dataQuality: { heightIn: 'GENERATED', weightLb: 'GENERATED', wingspanIn: 'GENERATED' } }).onConflictDoNothing().run();
  const slotType = isTwoWay ? 'TWO_WAY' : 'STANDARD';
  assignArrivalJersey(save, right.teamId, right.playerId);
  save.db.insert(rosterSlot).values({ id: `slot-${right.playerId}`, teamId: right.teamId, playerId: right.playerId, slotType,
    since: date, twoWayActiveGames: 0, isInactive: false }).run();
  const season = currentSeasonRow(save)!;
  const salaries = built.terms.salaries;
  save.db.insert(transactionLedger).values({
    id: `sign-${c.id}`, transactionId: `sign-${c.id}`, seq: 0, timestamp: date, date, season: season.season, phase: season.phase,
    type: 'SIGN', teamId: right.teamId, teamIds: [right.teamId], playerIds: [right.playerId], pickIds: [right.pickId],
    salaryDelta: isTwoWay ? 0 : salaries[0]!, cashDelta: 0,
    exceptionUsed: isTwoWay ? null : c.mechanism === 'SECOND_ROUND_EXCEPTION' ? 'SECOND_ROUND' : 'ROOKIE',
    hardCapTriggered: null, tradeId: null, contractId: c.id,
    notes: `${right.year} ${isTwoWay ? 'two-way' : c.mechanism === 'SECOND_ROUND_EXCEPTION' ? 'second-round exception' : 'rookie scale'} · pick ${right.number} · ${right.playerName}`
      + (right.round === 1 ? ` · ${built.terms.scalePct}% of scale · ${salaries.length} years (team options in years 3–4)` : ` · ${salaries.length} year(s)`)
      + (built.terms.projected ? ' · projected financials' : '') + (built.terms.scaleSource.label ? ` · ${built.terms.scaleSource.label}` : ''),
  }).run();
  const { draft } = draftSettings(save);
  if (draft.retained[right.playerId]) {
    const { [right.playerId]: _gone, ...rest } = draft.retained;
    writeRetained(save, rest);
  }
  if (draft.stashed[right.playerId]) {
    const { [right.playerId]: _done, ...rest } = draftSettings(save).draft.stashed;
    writeDraft(save, { stashed: rest });
  }
  // 1C5b2: native contract/service history, after every saved effect of the signing (shared by user and CPU paths).
  produceNativeSigningInTransaction(save, c.id, date);
  return { playerId: right.playerId, playerName: right.playerName, teamId: right.teamId, contractId: c.id, terms: built.terms };
}

const money = (n: number) => `$${(n / 1_000_000).toFixed(2)}M`;

function userRight(save: SaveHandle, playerId: string): { right: RightRow; rows: RightRow[]; date: string } {
  const meta = save.db.select().from(saveMeta).get()!;
  const p = save.db.select().from(player).where(eq(player.personId, playerId)).get();
  const rows = p?.draftYear ? rightRows(save, p.draftYear) : [];
  const right = rows.find((r) => r.playerId === playerId);
  if (!right) throw new DraftActionError(404, 'UNKNOWN_PLAYER', 'No drafted player with those rights was found.');
  if (!meta.userTeamId || right.teamId !== meta.userTeamId) throw new DraftActionError(403, 'NOT_USER_RIGHTS', 'Another team holds these draft rights.');
  if (signedContractId(save, playerId)) throw new DraftActionError(409, 'ALREADY_SIGNED', `${right.playerName}'s draft rights were already consumed by a signing.`);
  return { right, rows, date: meta.currentDate };
}

export interface SignDraftRightInput {
  playerId: string;
  scalePct?: number;
  mechanism?: 'ROOKIE_EXCEPTION' | 'SECOND_ROUND_EXCEPTION' | 'TWO_WAY_SLOT' | 'TWO_WAY';
  years?: number;
}

/** The user's explicit rookie or second-round signing. Every precondition is rechecked inside the write lock. */
export function signRookieScale(save: SaveHandle, input: SignDraftRightInput, opts: RookieOptions = {}): RookieSigning {
  const scalePct = input.scalePct ?? DEFAULT_SCALE_PCT;
  if (!Number.isInteger(scalePct) || scalePct < 80 || scalePct > 120) throw new RangeError('scalePct must be a whole number from 80 to 120');
  return immediate(save, () => {
    const { right, rows } = userRight(save, input.playerId);
    let built: Built;
    if (right.round === 1) {
      built = buildSigning(save, right, scalePct, opts.scaleProvider ?? noRookieScaleProvider, rows);
    } else {
      const mech = (input.mechanism === 'TWO_WAY' || input.mechanism === 'TWO_WAY_SLOT') ? 'TWO_WAY_SLOT' : 'SECOND_ROUND_EXCEPTION';
      built = buildSecondRoundSigning(save, right, {
        mechanism: mech,
        ...(input.years !== undefined ? { years: input.years } : {}),
      });
    }
    if (!built.ok) throw new DraftActionError(409, 'SIGNING_UNAVAILABLE', built.reason);
    if (built.violations.length) throw new DraftActionError(409, 'SIGNING_ILLEGAL', built.violations.join(' '));
    const signed = commitSigning(save, right, built);
    const isTwoWay = built.contract.type === 'TWO_WAY';
    save.db.insert(inboxMessage).values({
      id: `rookie-sign-${right.playerId}`, date: built.window.date, category: 'LEAGUE', from: 'League office',
      subject: `${right.playerName} signs his ${right.round === 1 ? 'rookie-scale' : isTwoWay ? 'two-way' : 'second-round'} contract`,
      body: `${right.playerName} (pick ${right.number}) signed for ${signed.terms.salaries.map(money).join(' / ')} `
        + (right.round === 1
          ? `(${scalePct}% of scale; team options in years 3 and 4) and joins the roster.`
          : isTwoWay
            ? '(two-way contract) and joins the roster.'
            : `(${built.contract.years.length}-year deal via second-round exception) and joins the roster.`)
        + (signed.terms.projected ? ' These salaries use projected league financials.' : '')
        + (signed.terms.scaleSource.label ? ` ${signed.terms.scaleSource.label}.` : ''),
      actions: [], read: false, resolved: false,
    }).run();
    return signed;
  });
}

/** The user's explicit decision to keep a draft pick's rights unsigned for now. */
export function retainDraftRights(save: SaveHandle, input: { playerId: string }): DraftRightDto {
  return immediate(save, () => {
    const { right, date } = userRight(save, input.playerId);
    const { draft } = draftSettings(save);
    if (draft.retained[right.playerId]) throw new DraftActionError(409, 'ALREADY_RETAINED', `${right.playerName}'s rights are already retained.`);
    const entry: RetainedEntry = { year: right.year, pickId: right.pickId, teamId: right.teamId, by: 'USER', date, reason: 'Retained by your front office.' };
    writeRetained(save, { ...draft.retained, [right.playerId]: entry });
    save.db.insert(inboxMessage).values({
      id: `rookie-retain-${right.playerId}-${date}`, date, category: 'LEAGUE', from: 'League office',
      subject: `You retained ${right.playerName}'s draft rights`,
      body: `${right.playerName} (pick ${right.number}) stays unsigned. You keep his rights and can sign his contract later.`,
      actions: [], read: false, resolved: false,
    }).run();
    return draftRights(save, right.year).rights.find(r => r.playerId === right.playerId)!;
  });
}

export function draftRightRenounced(save: SaveHandle, playerId: string): boolean {
  const draft = savedSettingsIfAny(save)?.draft as Partial<DraftSettings> | undefined;
  return !!draft?.renounced?.[playerId];
}

/** Permanently release unsigned rights. Preserve the selection and pedigree as historical evidence. */
export function renounceDraftRights(save: SaveHandle, input: { playerId: string }): { applied: boolean } {
  return immediate(save, () => {
    const { draft } = draftSettings(save), meta = save.db.select().from(saveMeta).get()!;
    const previous = draft.renounced[input.playerId];
    if (previous) {
      if (previous.teamId !== meta.userTeamId) throw new DraftActionError(403, 'NOT_USER_RIGHTS', 'Another team renounced these rights.');
      return { applied: false };
    }
    const { right, date } = userRight(save, input.playerId);
    const season = currentSeasonRow(save);
    if (!season) throw new DraftActionError(409, 'SIGNING_UNAVAILABLE', 'There is no active season.');
    const signingYear = Math.max(right.year, capYearOf(date));
    const existing = save.db.select().from(freeAgent).where(and(eq(freeAgent.playerId, right.playerId), eq(freeAgent.season, signingYear))).get();
    if (existing?.signedContractId) throw new DraftActionError(409, 'ALREADY_SIGNED', 'This player already signed a contract.');
    save.db.update(capHold).set({ renounced: true }).where(and(eq(capHold.playerId, right.playerId), eq(capHold.teamId, right.teamId))).run();
    if (existing) save.db.update(freeAgent).set({ type: 'UFA', birdLevel: 'NONE', capHoldId: null }).where(eq(freeAgent.id, existing.id)).run();
    else save.db.insert(freeAgent).values({ id: `rights-ufa-${signingYear}-${right.playerId}`, playerId: right.playerId, season: signingYear, type: 'UFA', priorTeamId: right.teamId, birdLevel: 'NONE', capHoldId: null, signedContractId: null }).run();
    writeDraft(save, { renounced: { ...draft.renounced, [right.playerId]: { teamId: right.teamId, date } } });
    save.db.insert(transactionLedger).values({ id: `rights-renounce-${right.playerId}`, transactionId: `rights-renounce-${right.playerId}`, seq: 0, timestamp: date, date, season: season.season, phase: season.phase, type: 'RENOUNCE', teamId: right.teamId, teamIds: [right.teamId], playerIds: [right.playerId], pickIds: [right.pickId], salaryDelta: 0, cashDelta: 0, exceptionUsed: null, hardCapTriggered: null, tradeId: null, contractId: null, notes: `Renounced exclusive draft rights to ${right.playerName}; unrestricted free agent.` }).run();
    return { applied: true };
  });
}

/** P10-4: the user's mutual no-sign (stash) election for an unsigned first-round right. */
export function stashDraftRights(save: SaveHandle, input: { playerId: string }): DraftRightDto {
  return immediate(save, () => {
    const { right, date } = userRight(save, input.playerId);
    const { draft } = draftSettings(save);
    if (draft.stashed[right.playerId]) throw new DraftActionError(409, 'ALREADY_RETAINED', `${right.playerName} is already stashed.`);
    const why = stashWindowReason(right, date);
    if (why) throw new DraftActionError(409, 'SIGNING_UNAVAILABLE', why);
    const entry: StashEntry = { year: right.year, pickId: right.pickId, teamId: right.teamId, electedOn: date, holdReturns: `${right.year + 1}-07-01` };
    const retainedEntry: RetainedEntry = draft.retained[right.playerId]
      ?? { year: right.year, pickId: right.pickId, teamId: right.teamId, by: 'USER', date, reason: 'Stash election (no-sign agreement).' };
    writeDraft(save, { stashed: { ...draft.stashed, [right.playerId]: entry }, retained: { ...draft.retained, [right.playerId]: retainedEntry } });
    save.db.insert(inboxMessage).values({
      id: `rookie-stash-${right.playerId}-${date}`, date, category: 'LEAGUE', from: 'League office',
      subject: `${right.playerName} stashed for the ${seasonLabel(right.year)} season`,
      body: `You and ${right.playerName} (pick ${right.number}) made the no-sign election. His cap hold is removed and you keep his rights, but he cannot sign before ${entry.holdReturns}. On that date the hold (${FIRST_ROUND_HOLD_PCT}% of his pick's scale) returns and he can sign his rookie-scale contract.`,
      actions: [], read: false, resolved: false,
    }).run();
    return draftRights(save, right.year).rights.find((r) => r.playerId === right.playerId)!;
  });
}

/**
 * Fallback of the pre-rollover CPU roster trim (user ruling 2026-11-07, Option a): the trim never cuts
 * this draft's first-round rookie-scale deals, so a CPU team already holding the regular-season
 * standard maximum of them keeps any further first-round right unsigned (retained) rather than sign
 * a contract the rollover could never trim away.
 */
export function protectedRookieLimitReason(save: SaveHandle, teamId: string, year: number): string | null {
  const cal = buildLeagueCalendar(year);
  const max = rosterLimitsOn(cal, cal.keyDates.regularSeasonStart).standardMax;
  const n = save.db.select({ id: contract.id }).from(contract)
    .where(and(eq(contract.teamId, teamId), eq(contract.type, 'ROOKIE_SCALE'), eq(contract.startSeason, year), isNull(contract.terminatedDate))).all().length;
  return n >= max ? `${teamId} already has ${n} ${year} first-round rookie-scale contracts, the regular-season standard maximum of ${max}; these cannot be waived before the season, so the rights stay unsigned.` : null;
}

export interface CpuRookieOptions extends RookieOptions {
  round?: 1 | 2 | 'all';
  includeUser?: boolean;
}

export interface CpuRookieResult { year: number; signed: RookieSigning[]; retained: { playerId: string; teamId: string; reason: string }[] }

/**
 * Deterministic CPU policy, in overall pick order:
 * - Round 1 (default): signs at 120% of scale when `validateSigning` allows; otherwise explicitly retains.
 * - Round 2: signs via SECOND_ROUND_EXCEPTION if standard roster < 15, or TWO_WAY_SLOT if two-way < 3; otherwise retains.
 * Idempotent: a rerun with unchanged inputs writes nothing.
 */
export function resolveCpuRookieRights(save: SaveHandle, year: number, opts: CpuRookieOptions = {}): CpuRookieResult {
  const roundFilter = opts.round ?? 1;
  return immediate(save, () => {
    const meta = savedMetaColumns(save);
    const provider = opts.scaleProvider ?? noRookieScaleProvider;
    const signed: RookieSigning[] = [];
    const retained: CpuRookieResult['retained'] = [];
    for (const right of rightRows(save, year)) {
      if (roundFilter !== 'all' && right.round !== roundFilter) continue;
      if ((!opts.includeUser && right.teamId === meta.userTeamId) || signedContractId(save, right.playerId)) continue;
      const kept = draftSettings(save).draft.retained[right.playerId];
      if (kept && kept.by !== 'CPU') continue;

      if (right.round === 1) {
        const full = protectedRookieLimitReason(save, right.teamId, year);
        const built = full ? null : buildSigning(save, right, DEFAULT_SCALE_PCT, provider, rightRows(save, year));
        if (built?.ok && !built.violations.length) { signed.push(commitSigning(save, right, built)); continue; }
        const reason = full ?? (!built!.ok ? built!.reason : built!.violations.join(' '));
        if (kept?.reason === reason) continue;
        const { draft } = draftSettings(save);
        writeRetained(save, { ...draft.retained, [right.playerId]: { year, pickId: right.pickId, teamId: right.teamId, by: 'CPU', date: meta.currentDate, reason } });
        retained.push({ playerId: right.playerId, teamId: right.teamId, reason });
      } else {
        // Round 2 CPU resolution:
        const currentContracts = teamBooksContracts(save, right.teamId);
        const standardCount = currentContracts.filter((c) => c.type !== 'TWO_WAY').length;
        const twoWayCount = currentContracts.filter((c) => c.type === 'TWO_WAY').length;

        let built: Built | null = null;
        if (standardCount < 15) {
          const tryStd = buildSecondRoundSigning(save, right, { mechanism: 'SECOND_ROUND_EXCEPTION', years: 3 });
          if (tryStd.ok && !tryStd.violations.length) {
            built = tryStd;
          }
        }
        if (!built && twoWayCount < 3) {
          const tryTw = buildSecondRoundSigning(save, right, { mechanism: 'TWO_WAY_SLOT' });
          if (tryTw.ok && !tryTw.violations.length) {
            built = tryTw;
          }
        }

        if (built?.ok && !built.violations.length) {
          signed.push(commitSigning(save, right, built));
          continue;
        }

        const reason = standardCount >= 15 && twoWayCount >= 3
          ? `${right.teamId} roster is full (15 standard, 3 two-way); rights retained.`
          : `${right.teamId} cannot sign second-round pick legally (roster or hard cap); rights retained.`;
        if (kept?.reason === reason) continue;
        const { draft } = draftSettings(save);
        writeRetained(save, { ...draft.retained, [right.playerId]: { year, pickId: right.pickId, teamId: right.teamId, by: 'CPU', date: meta.currentDate, reason } });
        retained.push({ playerId: right.playerId, teamId: right.teamId, reason });
      }
    }
    if (signed.length || retained.length) {
      const n = save.db.select({ id: inboxMessage.id }).from(inboxMessage).all().filter((m) => m.id.startsWith(`rookie-cpu-${year}-`)).length;
      save.db.insert(inboxMessage).values({
        id: `rookie-cpu-${year}-${n + 1}`, date: meta.currentDate, category: 'LEAGUE', from: 'League office',
        subject: `${year} rookie contracts: ${signed.length} signed, ${retained.length} rights retained`,
        body: [...signed.map((s) => `${s.teamId}: ${s.playerName} signed (${money(s.terms.salaries[0]!)} in year 1${s.terms.projected ? ', projected' : ''}${s.terms.scaleSource.label ? `; ${s.terms.scaleSource.label}` : ''})`),
          ...(retained.length ? [`Retained unsigned: ${retained.length}. ${retained[0]!.reason}`] : [])].join('\n'),
        actions: [], read: false, resolved: false,
      }).run();
    }
    return { year, signed, retained };
  });
}

export function resolveCpuSecondRoundRights(save: SaveHandle, year: number, opts: RookieOptions = {}): CpuRookieResult {
  return resolveCpuRookieRights(save, year, { ...opts, round: 2 });
}
import { waivedSigningEvidence } from '../roster/waivedEvidence.js';
