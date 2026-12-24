import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { contract, contractYear, inboxMessage, transactionLedger, type SaveHandle } from '@nba/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { listOffseasonOptions, offseasonContext, optionDeadline } from './options.js';
import { offseasonSettings, recordEvents, writeOffseasonSettings } from './store.js';
import { OffseasonError } from './types.js';

type Evidence = { kind: 'USER_RULING'; rationale: string }
  | { kind: 'SOURCED_IMPORT'; sourceUrl: string; excerpt: string; outcomeDate: string };
export interface HistoricalOptionInput {
  contractYearId: string; exercise: boolean; actorTeamId: string; expectedState: string; confirmation: true; evidence: Evidence;
}
export interface HistoricalOptionOutcome {
  input: HistoricalOptionInput; terms: typeof contractYear.$inferSelect; date: string; locked: true;
}
const conflict = (message: string): never => { throw new OffseasonError(409, 'HISTORICAL_OPTION_BLOCKED', message); };
function parse(value: unknown): HistoricalOptionInput {
  const v = value as Partial<HistoricalOptionInput> | null;
  const text = (s: unknown, max = 4000): s is string => typeof s === 'string' && s.trim().length > 0 && s.length <= max;
  if (!v || typeof v !== 'object' || Array.isArray(v) || !text(v.contractYearId, 200) || typeof v.exercise !== 'boolean'
    || !text(v.actorTeamId, 200) || !text(v.expectedState, 64) || !/^[a-f0-9]{64}$/.test(v.expectedState) || v.confirmation !== true)
    throw new OffseasonError(400, 'INVALID_REQUEST', 'Explicit outcome, confirmation, actor and expected historical state are required.');
  const e = v.evidence;
  let evidence: Evidence;
  if (e?.kind === 'USER_RULING' && text(e.rationale)) evidence = { kind: e.kind, rationale: e.rationale };
  else if (e?.kind === 'SOURCED_IMPORT' && text(e.sourceUrl) && text(e.excerpt) && text(e.outcomeDate, 10)
    && /^\d{4}-\d{2}-\d{2}$/.test(e.outcomeDate) && !Number.isNaN(Date.parse(e.outcomeDate))
    && new Date(e.outcomeDate).toISOString().slice(0, 10) === e.outcomeDate) {
    let url: URL;
    try { url = new URL(e.sourceUrl); } catch { throw new OffseasonError(400, 'INVALID_REQUEST', 'A public HTTP source URL is required.'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new OffseasonError(400, 'INVALID_REQUEST', 'A public HTTP source URL is required.');
    evidence = { kind: e.kind, sourceUrl: e.sourceUrl, excerpt: e.excerpt, outcomeDate: e.outcomeDate };
  } else throw new OffseasonError(400, 'INVALID_REQUEST', 'Supply a labelled USER_RULING rationale or explicit sourced outcome evidence.');
  return { contractYearId: v.contractYearId, exercise: v.exercise, actorTeamId: v.actorTeamId, expectedState: v.expectedState, confirmation: true, evidence };
}

/** Read-only evidence boundary. Never suggests an outcome or manufactures imported terms. */
export function historicalOptionView(save: SaveHandle) {
  const ctx = offseasonContext(save), off = offseasonSettings(save);
  const rulings = off.historicalOptionOutcomes ?? {};
  const years = save.db.select().from(contractYear).all();
  const contracts = new Map(save.db.select().from(contract).all().map(c => [c.id, c]));
  return { options: listOffseasonOptions(save, ctx).filter(o => o.status === 'OUTCOME_NOT_RECORDED' || rulings[o.contractYearId]).map(o => {
    const c = contracts.get(o.contractId)!;
    const terms = years.filter(y => y.contractId === c.id).sort((a, b) => a.id.localeCompare(b.id));
    const consumed = Object.values(off.events ?? {}).some(e => e.season === ctx.season && ['EXPIRATIONS', 'ROLLOVER'].includes(e.kind));
    const reason = rulings[o.contractYearId] ? 'This historical outcome is immutable.'
      : !ctx.userTeamId ? 'A managed save user is required to record historical input.'
      : consumed || ctx.date >= `${o.season}-07-01` ? 'The historical terms have already been consumed; restore a pre-expiration save.'
      : o.status !== 'OUTCOME_NOT_RECORDED' ? 'The imported outcome is already known.' : null;
    const expectedState = createHash('sha256').update(JSON.stringify({ contract: c, terms, date: ctx.date, season: ctx.season, actor: ctx.userTeamId, createdAt: ctx.createdAt, consumed })).digest('hex');
    return { ...o, canRecord: reason === null, reason, expectedState, outcome: rulings[o.contractYearId] ?? null,
      inputLabel: 'Choose an outcome for your franchise or record one from a source.' };
  }) };
}

/** A historical input, not a current CPU/player option decision. All existing salary terms stay immutable. */
export function recordHistoricalOptionOutcome(save: SaveHandle, value: unknown): { applied: boolean; outcome: HistoricalOptionOutcome } {
  const input = parse(value);
  try { return save.sqlite.transaction(() => {
    const ctx = offseasonContext(save);
    if (!ctx.userTeamId || ctx.userTeamId !== input.actorTeamId) throw new OffseasonError(403, 'NOT_AUTHORIZED', 'Only the managed save user can record historical input.');
    const previous = offseasonSettings(save).historicalOptionOutcomes?.[input.contractYearId];
    if (previous) {
      if (isDeepStrictEqual(previous.input, input)) return { applied: false, outcome: previous };
      return conflict('The recorded historical outcome is immutable.');
    }
    const row = historicalOptionView(save).options.find(o => o.contractYearId === input.contractYearId);
    if (!row || !row.canRecord) return conflict(row?.reason ?? 'No unresolved pre-import outcome is available.');
    if (row.expectedState !== input.expectedState) return conflict('Historical terms or authority are stale; reload the evidence.');
    if (input.evidence.kind === 'SOURCED_IMPORT' && input.evidence.outcomeDate > row.deadline) return conflict('The supplied outcome date is after the stored option deadline.');
    const terms = save.db.select().from(contractYear).where(eq(contractYear.id, input.contractYearId)).get()!;
    if (terms.teamId !== row.teamId) return conflict('Stored contract and option ownership disagree; repair the source first.');
    if (optionDeadline(terms).date >= ctx.createdAt) return conflict('This outcome is not missing pre-import history.');
    const changed = save.db.update(contractYear).set({ optionExercised: input.exercise })
      .where(and(eq(contractYear.id, input.contractYearId), isNull(contractYear.optionExercised))).run().changes;
    if (changed !== 1) return conflict('The imported outcome changed during this request.');
    const outcome: HistoricalOptionOutcome = { input, terms, date: ctx.date, locked: true };
    writeOffseasonSettings(save, off => ({ ...off, historicalOptionOutcomes: { ...off.historicalOptionOutcomes, [terms.id]: outcome } }));
    const id = `historical-option-${terms.id}`;
    const note = `${input.evidence.kind}: ${input.exercise ? 'exercised' : 'declined'} using stored terms only. ${input.evidence.kind === 'USER_RULING' ? `Simulation outcome chosen by user: ${input.evidence.rationale}` : `${input.evidence.sourceUrl} (${input.evidence.outcomeDate}): ${input.evidence.excerpt}`}`;
    recordEvents(save, [{ id, season: ctx.season, date: ctx.date, kind: 'HISTORICAL_OPTION_INPUT', entityId: terms.id, summary: note }]);
    save.db.insert(transactionLedger).values({ id, transactionId: id, seq: 0, timestamp: ctx.date, date: ctx.date, season: ctx.season,
      phase: ctx.phase as typeof transactionLedger.$inferInsert.phase, type: input.exercise ? 'OPTION_EXERCISE' : 'OPTION_DECLINE', teamId: row.teamId, teamIds: [row.teamId], playerIds: [row.playerId], pickIds: [],
      contractId: row.contractId, salaryDelta: input.exercise ? 0 : -terms.capHit, cashDelta: 0, notes: note }).run();
    save.db.insert(inboxMessage).values({ id, date: ctx.date, category: 'LEAGUE', from: 'Historical input', subject: `${row.playerName}: historical ${input.evidence.kind} recorded`,
      body: `${note}\nExisting salary/protection history is retained. This input is locked and is not a retroactive CPU decision.`, actions: [], read: false, resolved: false }).run();
    return { applied: true, outcome };
  }).immediate(); } catch (error) {
    if (/^SQLITE_(BUSY|LOCKED)/.test((error as { code?: string }).code ?? '')) throw new OffseasonError(503, 'SAVE_BUSY', 'Save is busy; reload the historical input and retry.');
    throw error;
  }
}
