import { createHash } from 'node:crypto';
import { draftPick, inboxMessage, pickProtection, saveMeta, season, swapRight, team, transactionLedger, type SaveHandle } from '@nba/schema';
import { asc, eq } from 'drizzle-orm';
import { savedPickSource } from '../save/pickSource.js';
import { savedPickRights, type PickRightsEntry } from './pickRights.js';

interface Award { pickId: string; expectedOwnerId: string; toTeamId: string }
export interface UserPickRulingInput {
  id: string;
  kind: 'USER_RULING';
  season: number;
  actorTeamId: string;
  expectedState: string;
  rationale: string;
  /** Explicitly extinguish other ambiguous claims; this field has no default. */
  remainingObligations: 'NONE' | 'LISTED_TRANSFERS_ONLY';
  awards: Award[];
  /** Explicit fallback assets, including their expected existing holders. */
  futureTransfers: Award[];
}
export interface UserPickRuling extends UserPickRulingInput {
  date: string;
  /** The rights report consumes the ruling in the same transaction, locking it immediately. */
  locked: true;
  evidence: ReturnType<typeof savedPickSource>;
}
export class PickRulingError extends Error {
  constructor(public readonly statusCode: 400 | 403 | 409 | 503, message: string) { super(message); }
}
const fail = (message: string): never => { throw new PickRulingError(409, message); };
const entries = (report: ReturnType<typeof savedPickRights>) => [...(report?.entries ?? []), ...(report?.secondRound?.entries ?? [])];

/** No writes, generation, rights resolution, suggested award or automatic default. */
export function pickRulingView(save: SaveHandle) {
  const meta = save.db.select().from(saveMeta).get()!;
  const current = save.db.select().from(season).orderBy(asc(season.season)).all().at(-1)!;
  const report = savedPickRights(save, current.season);
  const source = savedPickSource(save);
  const rulings = (meta.settings.userPickRulings ?? {}) as Record<string, UserPickRuling>;
  const ruling = rulings[current.season] ?? null;
  const pending = entries(report).filter((e) => e.status === 'PENDING');
  const picks = save.db.select().from(draftPick).orderBy(asc(draftPick.id)).all();
  const protections = save.db.select().from(pickProtection).orderBy(asc(pickProtection.id)).all();
  const swaps = save.db.select().from(swapRight).orderBy(asc(swapRight.id)).all();
  const expectedState = createHash('sha256').update(JSON.stringify({ season: current, date: meta.currentDate, actor: meta.userTeamId, report, source, picks, protections, swaps })).digest('hex');
  const reason = ruling ? 'The rights report has consumed this immutable USER_RULING.'
    : !meta.userTeamId ? 'A user-controlled team is required.'
    : !['POST_FINALS_PRE_DRAFT', 'DRAFT'].includes(current.phase) ? 'USER_RULING is unavailable in this phase.'
    : !report || report.blocked ? 'Repair the blocked or missing rights report before issuing a ruling.'
    : report.secondRound?.status !== 'PUBLISHED' ? 'Publish the second-round order before issuing a ruling.'
    : !source || !pending.length ? 'No unresolved source conditions require a ruling.'
    : pending.some((e) => { const p = picks.find((p) => p.id === e.pickId); return !p || p.resolvedPlayerId !== null || p.conveyed !== null || p.extinguished || p.resolvedPickNumber === null; })
      ? 'A pending asset has already been consumed or its position is unavailable.' : null;
  return { kind: 'USER_RULING' as const, season: current.season, canRule: reason === null, reason, expectedState,
    pending, evidence: source?.conditions.filter((n) => n.draftYear === current.season + 1) ?? [], ruling };
}

function parseInput(value: unknown): UserPickRulingInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new PickRulingError(400, 'Explicit USER_RULING input is required.');
  const v = value as Record<string, unknown>;
  const string = (x: unknown) => typeof x === 'string' && x.trim().length > 0 && x.length <= 4000;
  const award = (a: unknown): a is Award => !!a && typeof a === 'object' && !Array.isArray(a)
    && ['pickId', 'expectedOwnerId', 'toTeamId'].every((key) => string((a as Record<string, unknown>)[key]));
  if (v.kind !== 'USER_RULING' || !Number.isInteger(v.season) || !string(v.id) || !/^[a-zA-Z0-9_-]{1,80}$/.test(v.id as string)
    || !string(v.actorTeamId) || !string(v.expectedState) || !string(v.rationale)
    || !['NONE', 'LISTED_TRANSFERS_ONLY'].includes(v.remainingObligations as string)
    || !Array.isArray(v.awards) || !v.awards.length || v.awards.length > 60 || !v.awards.every(award)
    || !Array.isArray(v.futureTransfers) || v.futureTransfers.length > 60 || !v.futureTransfers.every(award)
    || (v.remainingObligations === 'NONE') !== (v.futureTransfers.length === 0)) throw new PickRulingError(400, 'Every award, fallback disposition, rationale and expected state must be explicit.');
  // Copy and allowlist fields; canonical order makes replay insensitive to request property/award ordering.
  const awards = (a: Award[]) => a.map(({ pickId, expectedOwnerId, toTeamId }) => ({ pickId, expectedOwnerId, toTeamId })).sort((a, b) => a.pickId.localeCompare(b.pickId));
  return { id: v.id as string, kind: 'USER_RULING', season: v.season as number, actorTeamId: v.actorTeamId as string,
    expectedState: v.expectedState as string, rationale: v.rationale as string, remainingObligations: v.remainingObligations as UserPickRulingInput['remainingObligations'],
    awards: awards(v.awards), futureTransfers: awards(v.futureTransfers) };
}

/** Validate under the write lock, then consume exactly one explicit decision atomically. */
export function applyUserPickRuling(save: SaveHandle, value: unknown): UserPickRuling {
  const input = parseInput(value);
  try { return save.sqlite.transaction(() => {
    const meta = save.db.select().from(saveMeta).get()!;
    if (!meta.userTeamId || input.actorTeamId !== meta.userTeamId) throw new PickRulingError(403, 'Only the save user can issue a USER_RULING.');
    const stored = (meta.settings.userPickRulings ?? {}) as Record<string, UserPickRuling>;
    const previous = stored[input.season];
    if (previous) {
      const { date: _date, locked: _locked, evidence: _evidence, ...request } = previous;
      if (JSON.stringify(request) === JSON.stringify(input)) return previous;
      return fail('The consumed USER_RULING is immutable.');
    }
    const view = pickRulingView(save);
    if (!view.canRule) return fail(view.reason!);
    if (input.season !== view.season || input.expectedState !== view.expectedState) return fail('The expected pick state is stale; reload the evidence.');
    const pending = new Set(view.pending.map((e) => e.pickId));
    if (input.awards.length !== pending.size || new Set(input.awards.map((a) => a.pickId)).size !== pending.size
      || input.awards.some((a) => !pending.has(a.pickId))) return fail('Explicitly award every pending pick exactly once; resolved assets cannot be overridden.');
    const allAwards = [...input.awards, ...input.futureTransfers];
    if (new Set(allAwards.map((a) => a.pickId)).size !== allAwards.length) return fail('An asset occurs more than once.');
    const teams = new Set(save.db.select({ id: team.id }).from(team).all().map((t) => t.id));
    const changed = allAwards.map((a) => {
      const p = save.db.select().from(draftPick).where(eq(draftPick.id, a.pickId)).get();
      if (!teams.has(a.toTeamId) || !p || p.currentOwnerId !== a.expectedOwnerId || p.extinguished || p.resolvedPlayerId !== null) return fail('The asset or its expected ownership is unavailable.');
      if (!pending.has(p.id)) {
        if (p.conveyed !== null || p.resolvedPickNumber !== null) return fail('A fallback asset was already positioned or its conveyance consumed; it cannot be overridden.');
        if (p.draftYear < input.season + 1 || (p.draftYear === input.season + 1 && p.round !== 2)
          || p.chainParentId || p.frozenPermanent || p.frozenTriggerSeason !== null
          || save.db.select().from(pickProtection).where(eq(pickProtection.pickId, p.id)).get()
          || save.db.select().from(swapRight).all().some((r) => r.pool.includes(p.id))) return fail('A fallback asset has dependent rights; repair its source instead of overriding them.');
      }
      return { award: a, pick: p };
    });
    const report = structuredClone(savedPickRights(save, input.season)!);
    for (const { award, pick } of changed) {
      const currentYear = pick.draftYear === input.season + 1;
      save.db.update(draftPick).set({ currentOwnerId: award.toTeamId, ...(currentYear ? { conveyed: award.toTeamId !== pick.originalOwnerId } : {}) }).where(eq(draftPick.id, pick.id)).run();
      const entry = entries(report).find((e) => e.pickId === pick.id);
      if (entry) Object.assign(entry, { ownerId: award.toTeamId, status: award.toTeamId === pick.originalOwnerId ? 'OWNED' : 'CONVEYED',
        reason: `USER_RULING ${input.id}: ${input.rationale}`, resolutionSource: 'USER_RULING', rulingId: input.id } satisfies Partial<PickRightsEntry>);
    }
    const ruling: UserPickRuling = { ...input, date: meta.currentDate, locked: true, evidence: savedPickSource(save) };
    const reports = (meta.settings.pickRights ?? {}) as Record<string, unknown>;
    save.db.update(saveMeta).set({ settings: { ...meta.settings, pickRights: { ...reports, [input.season]: report }, userPickRulings: { ...stored, [input.season]: ruling } } }).run();
    const current = save.db.select().from(season).orderBy(asc(season.season)).all().at(-1)!;
    save.db.insert(transactionLedger).values({ id: `pick-ruling-${input.season}`, transactionId: `pick-ruling-${input.season}`, seq: 0,
      timestamp: meta.currentDate, date: meta.currentDate, season: input.season, phase: current.phase, type: 'DRAFT_PICK', teamId: meta.userTeamId,
      teamIds: [...new Set(allAwards.flatMap((a) => [a.expectedOwnerId, a.toTeamId]))].sort(), playerIds: [], pickIds: allAwards.map((a) => a.pickId), salaryDelta: 0, cashDelta: 0,
      notes: `USER_RULING ${input.id}; ${input.rationale}; remaining obligations: ${input.remainingObligations}` }).run();
    save.db.insert(inboxMessage).values({ id: `pick-ruling-${input.season}`, date: meta.currentDate, category: 'LEAGUE', from: 'User ruling',
      subject: `${input.season + 1} USER_RULING applied`, body: `USER_RULING ${input.id}\n${input.rationale}\nRemaining obligations: ${input.remainingObligations}\nThe rights report has consumed this decision; it is immutable.`, actions: [], read: false, resolved: false }).run();
    return ruling;
  }).immediate(); }
  catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED')) throw new PickRulingError(503, 'Save is busy; reload the evidence and retry this USER_RULING.');
    throw error;
  }
}
