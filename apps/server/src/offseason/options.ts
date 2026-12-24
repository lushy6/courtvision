import { buildLeagueCalendar, type LeagueFinancials } from '@nba/cba';
import { contract, contractYear, inboxMessage, person, saveMeta, season, type SaveHandle } from '@nba/schema';
import { and, asc, eq, isNull, ne } from 'drizzle-orm';
import { championId } from '../season/postseason.js';
import { declinedContractsBy } from '../save/liveContractYears.js';
import { buildMarketModel, cpuTeamOptionChoice, marketSalary, playerOptionChoice, playerProfiles, type MarketModel } from './market.js';
import { recordEvents, writeOffseasonSettings, type OffseasonEvent } from './store.js';
import { savedSettings, savedMetaColumns } from '../save/settingsMemo.js';
import { seasonFinancials } from '../save/financials.js';
import { nextSeasonFinancials } from './financials.js';
import { captureProducerHeads } from '../contracts/extensionHistoryProducer.js';
import { recordNativeOptionInTransaction } from '../contracts/nativeHistoryWriters.js';
import {
  OffseasonError,
  type OffseasonOptionDto,
  type OptionDecider,
  type OptionDecision,
  type OptionDecisionResult,
  type OptionKind,
  type OptionStatus,
} from './types.js';

/**
 * Team-option decisions for the coming season.
 *
 * Source of truth is `contract_year.option_exercised` (null = undecided). Each user decision is
 * also recorded in the `settings.offseason.optionDecisions` ledger (with the salary terms at the
 * time) and posted to the inbox, all in one transaction. Declining keeps the contract-year row:
 * salary history is never deleted; cap views simply stop counting a declined year.
 */

/** Phases the season loop sets once a champion is crowned; team options are decided in these. */
const OFFSEASON_PHASES: ReadonlySet<string> = new Set(['POST_FINALS_PRE_DRAFT', 'DRAFT', 'PRE_FREE_AGENCY']);
/** Free agency runs inside the same season row once the next cap year opens (coordinator decision). */
const FREE_AGENCY_PHASES: ReadonlySet<string> = new Set(['MORATORIUM', 'FREE_AGENCY_OPEN', 'OFFSEASON_LATE']);

export interface OptionLedgerEntry {
  contractYearId: string;
  contractId: string;
  playerId: string;
  teamId: string;
  season: number;
  optionType: OptionKind;
  exercised: boolean;
  baseSalary: number;
  capHit: number;
  deadline: string;
  date: string;
  /** USER: your front office. PLAYER / CPU_TEAM: seeded AI on the deadline. LAPSE: undecided past the deadline (CBA: not exercised). */
  decidedBy: 'USER' | 'PLAYER' | 'CPU_TEAM' | 'LAPSE';
  reason?: string;
}
interface OffseasonSettings {
  version?: 1;
  optionDecisions?: Record<string, OptionLedgerEntry>;
  [k: string]: unknown;
}

export interface OffseasonContext {
  season: number;
  nextSeason: number;
  phase: string;
  date: string;
  createdAt: string;
  userTeamId: string | null;
  settings: Record<string, unknown>;
  /** The champion is crowned and the calendar is in an offseason phase of this season row. */
  seasonComplete: boolean;
  /** Whether next-season team options can still be decided. */
  window: { open: boolean; reason: string | null };
}

export const seasonLabel = (s: number) => `${s}-${String(s + 1).slice(2)}`;
const money = (n: number) => `$${n.toLocaleString('en-US')}`;

export function offseasonContext(save: SaveHandle): OffseasonContext {
  const meta = save.db.select({ currentDate: saveMeta.currentDate, createdAt: saveMeta.createdAt, userTeamId: saveMeta.userTeamId }).from(saveMeta).get();
  if (!meta) throw new Error('save_meta missing');
  // The settings document comes from the parsed-settings memo (Item 10 perf): frozen, copy-on-write.
  const settings = savedSettings(save) as Record<string, unknown>;
  const row = save.db.select().from(season).orderBy(asc(season.season)).all().at(-1)!;
  const crowned = championId(save, row.season) !== null;
  const seasonComplete = crowned && (OFFSEASON_PHASES.has(row.phase) || FREE_AGENCY_PHASES.has(row.phase));
  const open = crowned && OFFSEASON_PHASES.has(row.phase);
  return {
    season: row.season, nextSeason: row.season + 1, phase: row.phase, date: meta.currentDate, createdAt: meta.createdAt,
    userTeamId: meta.userTeamId, settings, seasonComplete,
    window: open ? { open: true, reason: null }
      : seasonComplete ? { open: false, reason: `The ${seasonLabel(row.season + 1)} cap year has opened; option decisions are closed.` }
      : { open: false, reason: `Team options for ${seasonLabel(row.season + 1)} are decided once the ${seasonLabel(row.season)} Finals are over.` },
  };
}

/**
 * Contract-specific deadline when the save has one; otherwise the CBA calendar default for the
 * option year: June 29 before it starts, or October 31 a year earlier for rookie-scale options.
 */
export function optionDeadline(row: { season: number; optionType: string; optionDeadline: string | null }): { date: string; source: 'CONTRACT' | 'LEAGUE_CALENDAR' } {
  if (row.optionDeadline) return { date: row.optionDeadline, source: 'CONTRACT' };
  const keys = buildLeagueCalendar(row.season - 1).keyDates;
  return { date: row.optionType === 'ROOKIE_TEAM_OPTION' ? keys.rookieOptionDeadline : keys.optionDeadline, source: 'LEAGUE_CALENDAR' };
}

type Row = { y: typeof contractYear.$inferSelect; c: typeof contract.$inferSelect; first: string | null; last: string | null };

function classify(r: Row, ctx: OffseasonContext): OffseasonOptionDto {
  const { y, c } = r;
  const kind = y.optionType as OptionKind;
  const deadline = optionDeadline(y);
  const playerHeld = kind === 'PLAYER' || kind === 'ETO';
  const decider: OptionDecider = playerHeld ? 'PLAYER' : c.teamId === ctx.userTeamId ? 'USER' : 'CPU_TEAM';
  const status: OptionStatus = y.optionExercised === true ? 'EXERCISED' : y.optionExercised === false ? 'DECLINED'
    : ctx.date <= deadline.date ? 'PENDING' : deadline.date < ctx.createdAt ? 'OUTCOME_NOT_RECORDED' : 'DEADLINE_PASSED';
  // 1C5b2: a rookie-scale team option is decided in-season by its sourced Oct 31 deadline, so its window is the deadline itself.
  const actionable = decider === 'USER' && status === 'PENDING' && (ctx.window.open || kind === 'ROOKIE_TEAM_OPTION') && y.season === ctx.nextSeason && !c.terminatedDate;
  const note = actionable ? null
    : status === 'EXERCISED' ? 'Exercised.'
    : status === 'DECLINED' ? 'Declined.'
    : status === 'OUTCOME_NOT_RECORDED' ? `The ${deadline.date} deadline passed before this save began, and the imported contract data does not record the outcome.`
    : status === 'DEADLINE_PASSED' ? `The ${deadline.date} deadline has passed without a recorded decision.`
    : decider === 'PLAYER' ? (kind === 'ETO' ? 'Early termination option: the player decides.' : 'Player option: the player decides.')
    : decider === 'CPU_TEAM' ? 'Another front office decides.'
    : ctx.window.reason ?? 'Not open for a decision.';
  return {
    contractYearId: y.id, contractId: c.id, playerId: c.playerId, playerName: `${r.first ?? ''} ${r.last ?? ''}`.trim() || c.playerId,
    teamId: c.teamId, season: y.season, optionType: kind, baseSalary: y.baseSalary, capHit: y.capHit,
    guaranteeType: y.guaranteeType, guaranteeAmount: y.guaranteeAmount, deadline: deadline.date, deadlineSource: deadline.source,
    decider, status, actionable, note,
  };
}

function optionRows(save: SaveHandle, where: ReturnType<typeof and>): Row[] {
  return save.db.select({ y: contractYear, c: contract, first: person.firstName, last: person.lastName })
    .from(contractYear)
    .innerJoin(contract, eq(contract.id, contractYear.contractId))
    .leftJoin(person, eq(person.id, contract.playerId))
    .where(where).all();
}

/** Every option year for the coming season on a live contract. Read-only. */
export function listOffseasonOptions(save: SaveHandle, ctx = offseasonContext(save), contractId?: string): OffseasonOptionDto[] {
  const ended = declinedContractsBy(save, ctx.nextSeason - 1);
  return optionRows(save, and(eq(contractYear.season, ctx.nextSeason), ne(contractYear.optionType, 'NONE'), isNull(contract.terminatedDate), contractId === undefined ? undefined : eq(contract.id, contractId)))
    .filter(r => !ended.has(r.c.id))
    .map((r) => classify(r, ctx))
    .sort((a, b) => a.teamId.localeCompare(b.teamId) || b.capHit - a.capHit || a.contractYearId.localeCompare(b.contractYearId));
}

export function optionLedger(save: SaveHandle): Record<string, OptionLedgerEntry> {
  const off = savedSettings(save).offseason as OffseasonSettings | undefined;
  return off?.optionDecisions ?? {};
}

/**
 * Option deadlines on calendar day `date` (call inside the day's transaction, with ctx.date = date):
 * player options and CPU team options due by today are decided by the seeded market model, and the
 * user's team options still undecided after their deadline lapse (CBA: an option not exercised by
 * its deadline is not exercised). ETOs and rookie options whose outcome predates the save are left
 * unresolved: they are not modelled and are never assumed.
 */
/**
 * 1C5b2 in-season rookie-option deadline: run inside the regular-season day transaction for the first date after the
 * sourced Oct 31 deadline. A pending user option lapses; CPU teams decide through the canonical resolver (priced with the
 * next season's figures when published or projected, else the current season's). Other option kinds are untouched.
 */
export function resolveRookieOptionDeadlineInTransaction(save: SaveHandle, date: string): OffseasonEvent[] {
  if (!save.sqlite.inTransaction) throw new Error('resolveRookieOptionDeadlineInTransaction requires the outer write transaction');
  const ctx: OffseasonContext = { ...offseasonContext(save), date };
  const cur = seasonFinancials(save, ctx.season);
  const lf = nextSeasonFinancials(save, ctx.nextSeason)?.lf ?? (cur.ok ? cur.lf : null);
  return resolveOptionDeadlines(save, ctx, lf, buildMarketModel(save, ctx.season), { kinds: ['ROOKIE_TEAM_OPTION'] });
}

export function resolveOptionDeadlines(save: SaveHandle, ctx: OffseasonContext, lfNext: LeagueFinancials | null, model: MarketModel, opts: { kinds?: readonly OptionKind[]; automateUser?: boolean } = {}): OffseasonEvent[] {
  const rows = listOffseasonOptions(save, ctx).filter((o) => (o.status === 'PENDING' || o.status === 'DEADLINE_PASSED') && (!opts.kinds || opts.kinds.includes(o.optionType)));
  const due = rows.filter((o) => o.optionType !== 'ETO' && (o.decider === 'USER'
    ? o.status === 'DEADLINE_PASSED' || (opts.automateUser && o.deadline === ctx.date)
    : o.deadline <= ctx.date));
  if (!due.length) return [];
  const saveSeed = savedMetaColumns(save).saveSeed;
  const profiles = playerProfiles(save, due.map((o) => o.playerId), ctx.date);
  const entries: Record<string, OptionLedgerEntry> = {};
  const events: OffseasonEvent[] = [];
  for (const o of due) {
    let choice: { keep: boolean; reason: string; by: OptionLedgerEntry['decidedBy'] };
    if (o.decider === 'USER' && !(opts.automateUser && o.deadline === ctx.date)) choice = { keep: false, reason: `Lapsed: not exercised by the ${o.deadline} deadline.`, by: 'LAPSE' };
    else {
      if (!lfNext) continue;
      const p = profiles.get(o.playerId);
      if (!p) continue;
      const value = marketSalary(model, p, lfNext);
      const c = o.decider === 'PLAYER' ? playerOptionChoice(saveSeed, o.season, p, o.baseSalary, value) : cpuTeamOptionChoice(saveSeed, o.season, p, o.baseSalary, value);
      choice = { ...c, by: o.decider === 'USER' ? 'CPU_TEAM' : o.decider };
    }
    const heads = captureProducerHeads(save, o.contractId, ctx.date);
    const changed = save.db.update(contractYear).set({ optionExercised: choice.keep })
      .where(and(eq(contractYear.id, o.contractYearId), isNull(contractYear.optionExercised))).run().changes;
    if (changed !== 1) continue;
    recordNativeOptionInTransaction(save, { contractId: o.contractId, season: o.season, exercised: choice.keep, decidedBy: choice.by, date: ctx.date, heads });
    entries[o.contractYearId] = {
      contractYearId: o.contractYearId, contractId: o.contractId, playerId: o.playerId, teamId: o.teamId, season: o.season, optionType: o.optionType,
      exercised: choice.keep, baseSalary: o.baseSalary, capHit: o.capHit, deadline: o.deadline, date: ctx.date, decidedBy: choice.by, reason: choice.reason,
    };
    events.push({ id: `${ctx.season}:OPTION:${o.contractYearId}`, season: ctx.season, date: ctx.date, kind: choice.by === 'LAPSE' ? 'OPTION_LAPSE' : 'OPTION_DECISION', entityId: o.contractYearId, summary: `${o.playerName} (${o.teamId}): ${choice.reason}` });
    if (o.teamId === ctx.userTeamId) {
      save.db.insert(inboxMessage).values({
        id: `option-${o.contractYearId}`, date: ctx.date, category: choice.by === 'PLAYER' ? 'AGENT' : 'LEAGUE', from: choice.by === 'PLAYER' ? `${o.playerName}'s agent` : 'League office',
        subject: `${o.playerName}: ${seasonLabel(o.season)} ${choice.by === 'PLAYER' ? 'player option' : 'team option'} ${choice.keep ? (choice.by === 'PLAYER' ? 'picked up' : 'exercised') : choice.by === 'LAPSE' ? 'lapsed' : 'declined'}`,
        body: `${choice.reason} ${choice.keep ? `The ${money(o.baseSalary)} salary stays on the ${seasonLabel(o.season)} books.` : `The contract ends after this season; the player becomes a free agent when the ${seasonLabel(o.season)} cap year opens.`}`,
        actions: [], read: false, resolved: false,
      }).run();
    }
  }
  writeOffseasonSettings(save, (off) => ({ ...off, optionDecisions: { ...off.optionDecisions, ...entries } }));
  recordEvents(save, events);
  return events;
}

function parseDecision(input: unknown): OptionDecision {
  const o = input as Partial<OptionDecision> | null;
  if (!o || typeof o !== 'object' || typeof o.contractYearId !== 'string' || !o.contractYearId || o.contractYearId.length > 200) {
    throw new OffseasonError(400, 'INVALID_REQUEST', 'contractYearId must be a non-empty string.');
  }
  if (typeof o.exercise !== 'boolean') throw new OffseasonError(400, 'INVALID_REQUEST', 'exercise must be true or false.');
  return { contractYearId: o.contractYearId, exercise: o.exercise };
}

/**
 * Exercise or decline one of the user team's team options. Every precondition is re-read inside
 * an IMMEDIATE transaction, so a stale caller (another request, another connection) can never
 * overwrite a committed decision. Replaying the recorded decision returns applied=false.
 */
export function decideTeamOption(save: SaveHandle, input: OptionDecision): OptionDecisionResult {
  const { contractYearId: id, exercise } = parseDecision(input);
  const run = save.sqlite.transaction((): OptionDecisionResult => {
    const ctx = offseasonContext(save);
    const r = optionRows(save, and(eq(contractYear.id, id)))[0];
    if (!r) throw new OffseasonError(404, 'NOT_FOUND', `Contract year ${id} not found.`);
    const { y, c } = r;
    if (y.optionType === 'NONE') throw new OffseasonError(400, 'NO_OPTION', 'This contract year has no option.');
    if (!ctx.userTeamId) throw new OffseasonError(403, 'NO_USER_TEAM', 'This save has no managed team, so no front office can make this decision.');
    if (c.teamId !== ctx.userTeamId || y.teamId !== ctx.userTeamId) throw new OffseasonError(403, 'NOT_YOUR_CONTRACT', 'Only your own team’s options can be decided here.');
    if (y.optionType === 'PLAYER' || y.optionType === 'ETO') throw new OffseasonError(403, 'PLAYER_DECISION', 'This option belongs to the player, not the team.');
    if (y.optionExercised !== null) {
      if (y.optionExercised === exercise) return { contractYearId: id, exercised: exercise, applied: false };
      throw new OffseasonError(409, 'ALREADY_DECIDED', `This option was already ${y.optionExercised ? 'exercised' : 'declined'}.`);
    }
    if (c.terminatedDate) throw new OffseasonError(409, 'CONTRACT_TERMINATED', 'This contract has ended.');
    if (!ctx.window.open && y.optionType !== 'ROOKIE_TEAM_OPTION') throw new OffseasonError(409, 'DECISION_WINDOW_CLOSED', ctx.window.reason!);
    if (y.season !== ctx.nextSeason) throw new OffseasonError(409, 'NOT_DUE', `This option is for ${seasonLabel(y.season)}; only ${seasonLabel(ctx.nextSeason)} options are due this offseason.`);
    const row = classify(r, ctx);
    if (row.status !== 'PENDING') throw new OffseasonError(409, 'DEADLINE_PASSED', row.note!);

    const heads = captureProducerHeads(save, c.id, ctx.date);
    const changed = save.db.update(contractYear).set({ optionExercised: exercise })
      .where(and(eq(contractYear.id, id), isNull(contractYear.optionExercised))).run().changes;
    if (changed !== 1) throw new OffseasonError(409, 'ALREADY_DECIDED', 'This option was decided by another request.');
    recordNativeOptionInTransaction(save, { contractId: c.id, season: y.season, exercised: exercise, decidedBy: 'USER', date: ctx.date, heads });

    const entry: OptionLedgerEntry = {
      contractYearId: id, contractId: c.id, playerId: c.playerId, teamId: c.teamId, season: y.season, optionType: row.optionType,
      exercised: exercise, baseSalary: y.baseSalary, capHit: y.capHit, deadline: row.deadline, date: ctx.date, decidedBy: 'USER',
    };
    const off = (ctx.settings.offseason ?? {}) as OffseasonSettings;
    save.db.update(saveMeta).set({
      settings: { ...ctx.settings, offseason: { ...off, version: 1, optionDecisions: { ...off.optionDecisions, [id]: entry } } },
    }).run();

    const year = seasonLabel(y.season);
    save.db.insert(inboxMessage).values({
      id: `option-${id}`, date: ctx.date, category: 'LEAGUE', from: 'League office',
      subject: `${row.playerName}: ${year} team option ${exercise ? 'exercised' : 'declined'}`,
      body: exercise
        ? `The front office exercised the ${year} team option for ${row.playerName}. The ${money(y.baseSalary)} salary (cap hit ${money(y.capHit)}) stays on the ${year} books.`
        : `The front office declined the ${year} team option for ${row.playerName}. The ${money(y.capHit)} cap hit comes off the ${year} books, and the contract ends after this season. The contract history is kept.`,
      actions: [], read: false, resolved: false,
    }).run();
    return { contractYearId: id, exercised: exercise, applied: true };
  });
  try {
    return run.immediate();
  } catch (error) {
    if ((error as { code?: string }).code === 'SQLITE_BUSY') {
      throw new OffseasonError(503, 'SAVE_BUSY', 'The save is busy with another change. Try again.');
    }
    throw error;
  }
}
