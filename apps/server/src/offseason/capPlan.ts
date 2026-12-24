import { capHit, exceptionRules, teamSalary } from '@nba/cba';
import { openSaveDb, person, type SaveHandle } from '@nba/schema';
import { draftRights, renounceDraftRights, signRookieScale } from '../draft/rookies.js';
import { nextSeasonFinancials } from './financials.js';
import { commitSigning, createOffer, freeAgencyView, renounceHold, teamSigningState } from './freeAgency.js';
import { decideTeamOption, listOffseasonOptions, offseasonContext } from './options.js';
import { OffseasonError } from './types.js';

const MLE = ['NT_MLE', 'TP_MLE', 'ROOM_MLE'] as const;
export interface CapPlanInput {
  renounce: { playerId: string; kind: 'FREE_AGENT' | 'DRAFT_RIGHTS' }[];
  options: { contractYearId: string; exercise: boolean }[];
  secondRound?: { playerId: string; years: 3 | 4 };
  mle?: { playerId: string; mechanism: typeof MLE[number]; firstYearSalary: number };
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const id = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 128;
function parse(raw: unknown): CapPlanInput {
  const bad = () => new OffseasonError(400, 'INVALID_CAP_PLAN', 'Choose owned rights/options and valid scenario terms; at most 30 renunciations and 30 option decisions.');
  if (!record(raw)) throw bad();
  const renounce = raw.renounce ?? [], options = raw.options ?? [];
  if (!Array.isArray(renounce) || renounce.length > 30 || !Array.isArray(options) || options.length > 30) throw bad();
  if (renounce.some(r => !record(r) || !id(r.playerId) || (r.kind !== 'FREE_AGENT' && r.kind !== 'DRAFT_RIGHTS')) || options.some(o => !record(o) || !id(o.contractYearId) || typeof o.exercise !== 'boolean')) throw bad();
  if (new Set(renounce.map(r => r.playerId)).size !== renounce.length || new Set(options.map(o => o.contractYearId)).size !== options.length) throw bad();
  const second = raw.secondRound, mle = raw.mle;
  if (second !== undefined && (!record(second) || !id(second.playerId) || (second.years !== 3 && second.years !== 4))) throw bad();
  if (mle !== undefined && (!record(mle) || !id(mle.playerId) || !MLE.includes(mle.mechanism as typeof MLE[number]) || !Number.isSafeInteger(mle.firstYearSalary) || Number(mle.firstYearSalary) < 1 || Number(mle.firstYearSalary) > 200_000_000)) throw bad();
  return { renounce, options, ...(second ? { secondRound: second } : {}), ...(mle ? { mle } : {}) } as CapPlanInput;
}

function readBooks(save: SaveHandle) {
  const ctx = offseasonContext(save);
  if (!ctx.userTeamId) throw new OffseasonError(403, 'NO_USER_TEAM', 'A managed franchise is required for cap planning.');
  const nsf = nextSeasonFinancials(save, ctx.nextSeason);
  if (!nsf) throw new OffseasonError(409, 'NEXT_SEASON_FINANCIALS_MISSING', 'The next-season financial projection is not available yet.');
  const state = teamSigningState(save, ctx.userTeamId, ctx.season);
  const salary = teamSalary(state.books, ctx.nextSeason, nsf.lf, { offseason: true });
  const committedSalary = state.books.contracts.filter(c => c.type !== 'TWO_WAY').reduce((n, c) => n + Math.max(0, capHit(c, ctx.nextSeason)), 0);
  const deadMoney = state.books.deadMoney.filter(d => d.season === ctx.nextSeason).reduce((n, d) => n + d.amount, 0);
  const names = new Map(save.db.select().from(person).all().map(p => [p.id, `${p.firstName} ${p.lastName}`.trim()]));
  const holds = state.books.capHolds.filter(h => !h.renounced).map(h => ({ playerId: h.playerId, name: names.get(h.playerId) ?? 'Reserved commitment', amount: h.amount }));
  const holdsTotal = holds.reduce((n, h) => n + h.amount, 0);
  const hardCapLine = state.hardCap === 'NONE' ? null : state.hardCap === 'APRON1' ? nsf.lf.apron1 : nsf.lf.apron2;
  const books = { salary, committedSalary, deadMoney, holdsTotal, holds, incompleteRosterCharge: salary - committedSalary - deadMoney - holdsTotal,
    capRoom: Math.max(0, nsf.lf.cap - salary), overCap: Math.max(0, salary - nsf.lf.cap), hardCap: state.hardCap, hardCapLine,
    standardContracts: state.books.contracts.filter(c => c.type !== 'TWO_WAY' && capHit(c, ctx.nextSeason) > 0).length,
    twoWayContracts: state.books.contracts.filter(c => c.type === 'TWO_WAY' && c.years.some(y => y.season === ctx.nextSeason && y.baseSalary > 0)).length,
    exceptions: MLE.map(mechanism => { const rule = exceptionRules(mechanism, nsf.lf); return { mechanism, maximum: rule.amount, remaining: Math.max(0, rule.amount - (state.exceptionUsed?.[mechanism] ?? 0)), maxYears: rule.maxYears }; }),
  };
  return { ctx, nsf, books };
}

export function capPlanView(save: SaveHandle) {
  const { ctx, nsf, books } = readBooks(save);
  const fa = freeAgencyView(save, ctx), rights = draftRights(save, ctx.nextSeason).rights.filter(r => r.isUser && r.status !== 'SIGNED');
  return { date: ctx.date, season: ctx.nextSeason, teamId: ctx.userTeamId!, source: nsf.source, marketOpen: fa.open,
    financials: { cap: nsf.lf.cap, tax: nsf.lf.tax, apron1: nsf.lf.apron1, apron2: nsf.lf.apron2 }, books,
    renounce: [...fa.freeAgents.filter(f => f.priorTeamId === ctx.userTeamId && !f.signedTeamId && f.capHold && !f.capHold.renounced).map(f => ({ playerId: f.playerId, kind: 'FREE_AGENT' as const, name: f.name, capHold: f.capHold!.amount })),
      ...rights.map(r => ({ playerId: r.playerId, kind: 'DRAFT_RIGHTS' as const, name: r.playerName, capHold: r.capHold }))],
    options: listOffseasonOptions(save).filter(o => o.teamId === ctx.userTeamId && o.decider === 'USER' && o.actionable).map(o => ({ contractYearId: o.contractYearId, name: o.playerName, salary: o.baseSalary, deadline: o.deadline })),
    secondRound: rights.filter(r => r.round === 2).map(r => ({ playerId: r.playerId, name: r.playerName, reason: r.signBlockedReason })),
    freeAgents: fa.freeAgents.filter(f => !f.signedTeamId).map(f => ({ playerId: f.playerId, name: f.name })),
  };
}

/** Only the isolated in-memory database can be mutated; the live connection is never passed to an action. */
export function calculateCapPlan(save: SaveHandle, raw: unknown) {
  const input = parse(raw), baseline = readBooks(save);
  const copy = openSaveDb(save.sqlite.serialize());
  try {
    return copy.sqlite.transaction(() => {
      for (const option of input.options) decideTeamOption(copy, option);
      for (const right of input.renounce) {
        if (right.kind === 'DRAFT_RIGHTS') renounceDraftRights(copy, right);
        else renounceHold(copy, right.playerId);
      }
      if (input.secondRound) {
        const right = draftRights(copy, baseline.ctx.nextSeason).rights.find(r => r.playerId === input.secondRound!.playerId && r.isUser && r.round === 2 && r.status !== 'SIGNED');
        if (!right) throw new OffseasonError(409, 'INVALID_CAP_PLAN', 'Choose an unsigned second-round prospect owned by your franchise.');
        signRookieScale(copy, { ...input.secondRound, mechanism: 'SECOND_ROUND_EXCEPTION' });
      }
      if (input.mle) {
        const offered = createOffer(copy, { ...input.mle, years: 1, raisePct: 0 });
        if (!offered.validation.legal) throw new OffseasonError(409, 'CAP_PLAN_BLOCKED', offered.validation.violations.map(v => v.detail).join(' '));
        commitSigning(copy, baseline.nsf, offered.offer, offered.validation, baseline.ctx.date);
      }
      return { readOnly: true as const, date: baseline.ctx.date, season: baseline.ctx.nextSeason, before: baseline.books, after: readBooks(copy).books,
        conditionalPlayerAcceptance: input.mle ? 'Not evaluated. This scenario assumes the free agent signs; no offer or contract is saved to your franchise.' : null,
        timingNote: baseline.ctx.date < `${baseline.ctx.nextSeason}-07-01` ? 'Current-clock projection: July 1 expirations may add free-agent holds. These figures do not establish spendable July cap room.' : null };
    }).immediate();
  } finally { copy.close(); }
}
