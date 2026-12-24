import { createHash } from 'node:crypto';
import { birdMaxFirstYear, buildLeagueCalendar, minSalary, type SignAndTradeInputs, type SigningValidationResult, type Trade, type TradeValidationResult } from '@nba/cba';
import { capHold, contract, freeAgent, saveMeta, trade, type SaveHandle } from '@nba/schema';
import { and, eq } from 'drizzle-orm';
import { checkOwnerSpendingConstraint } from '../franchise/ownerService.js';
import { averageSalary, nextSeasonFinancials } from '../offseason/financials.js';
import { checkSigning, commitSigning, offerContract, scheduleFor, signingPlayer, teamSigningState, type FaOffer } from '../offseason/freeAgency.js';
import { askingSalary, buildMarketModel, marketSalary, offerValue, playerProfiles } from '../offseason/market.js';
import { offseasonContext } from '../offseason/options.js';
import { offseasonSettings, recordEvents } from '../offseason/store.js';
import { executeTrade, inspect, normalizeTradeProposal, TradeError, tradeStateVersion, type Inspection, type TradeCommitResult, type TradePreview } from './tradeService.js';
import { savedMetaColumns } from '../save/settingsMemo.js';

/**
 * Task 3 (P8-5): atomic sign-and-trade. The prior team signs its own free agent (Bird rights, or cap room when it holds
 * none) to a SIGN_AND_TRADE contract and immediately trades him. Both steps run in ONE immediate transaction: the
 * signing goes through the canonical signing validator and writer, then the trade is re-inspected with the server-built
 * sign-and-trade inputs (VII 8(e)(1): 48-hour window, BYC outgoing salary, receiving-team First Apron hard cap) and
 * executed by the shared trade writer. Any failure rolls the signing back. Preview runs the same steps and always
 * rolls back, so preview and commit cannot disagree.
 *
 * GAME_CONVENTION:SIGN_AND_TRADE_V1: the player answers immediately (his ask vs the offered value, the same acceptance
 * model as free agency); the prove-it one-year rule does not apply to these 3-4 year deals; restricted free agents
 * with a pending qualifying offer are refused (fail closed).
 */
export const SIGN_AND_TRADE_CONVENTION = 'GAME_CONVENTION:SIGN_AND_TRADE_V1';

export interface SignAndTradeRequest {
  playerId: string;
  years: number;
  firstYearSalary: number;
  raisePct: number;
  /** The trade; it must move `playerId` from his prior team (the signing team) to the other team. */
  trade: Trade;
}

export interface SignAndTradePreview {
  version: string;
  date: string;
  season: number;
  signing: {
    teamId: string;
    mechanism: string;
    salaries: number[];
    legal: boolean;
    violations: SigningValidationResult['violations'];
    playerAccepts: boolean | null;
    /** The player's ask (dollars per year) when known. */
    ask: number | null;
  };
  /** Outgoing (BYC-aware) vs incoming matching salary for the signed player, when the trade was inspected. */
  salaryMatching: { outgoing: number; incoming: number; baseYearCompensation: boolean } | null;
  trade: TradePreview | null;
  blockers: { code: string; assetId?: string; detail: string }[];
  committable: boolean;
}

function record(v: unknown): v is Record<string, unknown> { return !!v && typeof v === 'object' && !Array.isArray(v); }
function canonical(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (record(v)) return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  return JSON.stringify(v);
}
const hash = (v: unknown) => createHash('sha256').update(canonical(v)).digest('hex');

function parse(raw: unknown): SignAndTradeRequest {
  const bad = (m: string) => new TradeError(400, 'INVALID_SIGN_AND_TRADE', m);
  if (!record(raw)) throw bad('A sign-and-trade body is required.');
  if (typeof raw.playerId !== 'string' || !raw.playerId || raw.playerId.length > 64) throw bad('playerId is required.');
  if (!Number.isInteger(raw.years) || (raw.years as number) < 3 || (raw.years as number) > 4) throw bad('A sign-and-trade contract runs 3 or 4 seasons.');
  if (!Number.isInteger(raw.firstYearSalary) || (raw.firstYearSalary as number) < 1 || (raw.firstYearSalary as number) > 200_000_000) throw bad('firstYearSalary must be a whole number of dollars.');
  if (typeof raw.raisePct !== 'number' || !Number.isFinite(raw.raisePct) || raw.raisePct < 0 || raw.raisePct > 0.05) throw bad('raisePct must be between 0 and 0.05 (sign-and-trade raises are capped at 5%).');
  const proposal = normalizeTradeProposal(raw.trade);
  const legs = proposal.assets.filter(a => a.kind === 'PLAYER' && a.playerId === raw.playerId);
  if (legs.length !== 1) throw bad('The trade must move the signed player exactly once.');
  return { playerId: raw.playerId, years: raw.years as number, firstYearSalary: raw.firstYearSalary as number, raisePct: raw.raisePct, trade: proposal };
}

interface Staged { preview: Omit<SignAndTradePreview, 'version'>; inspection: Inspection | null; contractId: string | null; transactionAt: string }

/** Sign + inspect inside the caller's write transaction. Writes the signing; the caller commits or rolls back. */
function stage(save: SaveHandle, req: SignAndTradeRequest): Staged {
  const ctx = offseasonContext(save);
  const next = ctx.nextSeason, date = ctx.date;
  const leg = req.trade.assets.find(a => a.kind === 'PLAYER' && a.playerId === req.playerId)!;
  const from = leg.from;
  const cal = buildLeagueCalendar(next);
  const transactionAt = `${date}T17:00:00Z`;
  const blockers: SignAndTradePreview['blockers'] = [];
  const block = (code: string, detail: string) => blockers.push({ code, detail, assetId: req.playerId });
  const salaries = scheduleFor(req.firstYearSalary, req.years, req.raisePct);
  const base = { date, season: next, salaryMatching: null, trade: null };
  const signingOut = (mechanism: string, v: SigningValidationResult | null, playerAccepts: boolean | null, ask: number | null): Staged => ({
    preview: { ...base, signing: { teamId: from, mechanism, salaries, legal: v?.legal ?? false, violations: v?.violations ?? [], playerAccepts, ask }, blockers, committable: false },
    inspection: null, contractId: null, transactionAt });

  const nsf = nextSeasonFinancials(save, next);
  if (!ctx.seasonComplete || date < cal.keyDates.moratoriumEnd || date >= cal.keyDates.regularSeasonStart) {
    block('SIGN_AND_TRADE_WINDOW_CLOSED', `Sign-and-trades are executed after the moratorium (${cal.keyDates.moratoriumEnd}) and before opening day (${cal.keyDates.regularSeasonStart}).`);
  }
  if (!nsf) block('NEXT_SEASON_FINANCIALS_MISSING', `No ${next} financial figures to sign against.`);
  const fa = save.db.select().from(freeAgent).where(and(eq(freeAgent.playerId, req.playerId), eq(freeAgent.season, next))).get();
  if (!fa) block('NOT_A_FREE_AGENT', `${req.playerId} is not a ${next} free agent.`);
  else {
    if (fa.signedContractId) block('ALREADY_SIGNED', 'This player has already signed.');
    if (fa.priorTeamId !== from) block('SIGN_AND_TRADE_PRIOR_TEAM_REQUIRED', `Only the team he finished last season with (${fa.priorTeamId ?? 'none'}) can sign-and-trade him.`);
    if (offseasonSettings(save).qoHeld?.[next]?.includes(req.playerId)) block('SIGN_AND_TRADE_RFA_UNSUPPORTED', `${SIGN_AND_TRADE_CONVENTION}: restricted free agents with a pending qualifying offer cannot be signed-and-traded here.`);
  }
  if (blockers.length || !fa || !nsf) return signingOut('NONE', null, null, null);

  const hold = fa.capHoldId ? save.db.select().from(capHold).where(eq(capHold.id, fa.capHoldId)).get() : undefined;
  const mechanism = fa.birdLevel !== 'NONE' && !hold?.renounced ? fa.birdLevel : 'CAP_ROOM';
  const offer: FaOffer = { id: `sign-and-trade-${next}-${from}-${req.playerId}`, season: next, playerId: req.playerId, teamId: from,
    mechanism: mechanism as FaOffer['mechanism'], salaries, raisePct: req.raisePct, status: 'ACCEPTED', createdDate: date, decidedDate: date, explanation: null, contractId: null };
  const k = { ...offerContract(save, offer), type: 'SIGN_AND_TRADE' as const };
  const sp = signingPlayer(save, ctx.season, req.playerId, from);
  const avg = averageSalary(save, ctx.season);
  const v = checkSigning(k, sp, teamSigningState(save, from, ctx.season), nsf, avg, date);
  const owner = checkOwnerSpendingConstraint(save, from, v.postSalary, next);
  if (!owner.allowed) { v.violations.push({ code: 'OWNER_SPENDING_LIMIT_EXCEEDED', detail: owner.reason! }); v.legal = false; }
  if (!v.legal) block('SIGNING_ILLEGAL', v.violations.map(x => x.detail).join(' '));

  const p = playerProfiles(save, [req.playerId], date).get(req.playerId);
  let ask: number | null = null, accepts: boolean | null = null;
  if (!p) block('PLAYER_PROFILE_UNAVAILABLE', `${req.playerId} has no decision profile (retired or missing).`);
  else {
    const seed = savedMetaColumns(save).saveSeed;
    const min = minSalary(p.nextYos, nsf.lf);
    const daysOpen = Math.max(0, Math.round((Date.parse(date) - Date.parse(cal.keyDates.moratoriumEnd)) / 86_400_000));
    ask = askingSalary(seed, next, p, marketSalary(buildMarketModel(save, ctx.season), p, nsf.lf), daysOpen, min, daysOpen >= 18 ? nsf.lf.ntMLE : undefined);
    accepts = offerValue(salaries, p.age) >= ask;
    if (!accepts) block('PLAYER_REJECTS_TERMS', `${p.name} is looking for about $${ask.toLocaleString('en-US')} a year; these terms are worth less to him.`);
  }
  if (blockers.length) return signingOut(mechanism, v, accepts, ask);

  // Sign (canonical writer), mark the contract as a sign-and-trade, then inspect the trade with server-built inputs.
  const contractId = commitSigning(save, nsf, offer, v, date, k);
  save.db.update(contract).set({ signedViaSignAndTrade: true }).where(eq(contract.id, contractId)).run();
  const inputs: SignAndTradeInputs = {
    signedAt: transactionAt, signingOpensAt: `${cal.keyDates.moratoriumEnd}T16:01:00Z`, regularSeasonStart: cal.keyDates.regularSeasonStart,
    finishedPriorSeasonOnRoster: fa.priorTeamId === from,
    priorSalary: sp.priorSalary ?? Number.NaN,
    nonBirdFirstYearLimit: sp.priorSalary === undefined ? Number.NaN : birdMaxFirstYear('NON_BIRD', { priorSalary: sp.priorSalary, yos: sp.yos, avgSalary: avg, lf: nsf.lf }),
    signingTeamSalaryAfterSigning: v.postSalary, fifthYearHigherMax: false,
  };
  const inspection = inspect(save, req.trade, { version: false, signAndTrade: { playerId: req.playerId, inputs, transactionAt } });
  const fig = inspection.preview.validation.playerSalaries?.[req.playerId];
  const preview = inspection.preview;
  return {
    preview: { ...base, trade: preview,
      signing: { teamId: from, mechanism, salaries, legal: true, violations: v.violations, playerAccepts: accepts, ask },
      salaryMatching: fig ? { outgoing: fig.outgoing, incoming: fig.incoming, baseYearCompensation: fig.outgoing !== fig.incoming } : null,
      blockers: [...preview.blockers], committable: preview.committable },
    inspection, contractId, transactionAt };
}

const ROLLBACK = Symbol('SIGN_AND_TRADE_PREVIEW_ROLLBACK');

/** Read-only: runs the real signing and trade inspection in a transaction that is always rolled back. */
export function previewSignAndTrade(save: SaveHandle, raw: unknown): SignAndTradePreview {
  const req = parse(raw);
  let out: SignAndTradePreview | undefined;
  try {
    save.sqlite.transaction(() => {
      const version = tradeStateVersion(save);
      out = { ...stage(save, req).preview, version };
      throw ROLLBACK;
    }).immediate();
  } catch (error) {
    if (error !== ROLLBACK) {
      if ((error as { code?: string }).code?.startsWith('SQLITE_BUSY')) throw new TradeError(409, 'SAVE_BUSY', 'Another writer holds this save; retry.');
      throw error;
    }
  }
  return out!;
}

/** Signing + trade in one immediate transaction; a rejected or stale request writes nothing. Idempotent by key. */
export function commitSignAndTrade(save: SaveHandle, raw: unknown): TradeCommitResult {
  if (!record(raw) || typeof raw.idempotencyKey !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(raw.idempotencyKey) ||
    typeof raw.expectedVersion !== 'string' || !/^[a-f0-9]{64}$/.test(raw.expectedVersion)) {
    throw new TradeError(400, 'INVALID_COMMAND', 'Commit needs an idempotency key and the preview version.');
  }
  const req = parse(raw.request);
  const tradeId = `trade-${raw.idempotencyKey}`;
  const requestHash = hash({ kind: 'SIGN_AND_TRADE', req, expectedVersion: raw.expectedVersion });
  try {
    return save.sqlite.transaction((): TradeCommitResult => {
      const prior = save.db.select().from(trade).where(eq(trade.id, tradeId)).get();
      if (prior) {
        const receipt = prior.matchingPlan._commit;
        if (prior.status !== 'EXECUTED' || !record(receipt) || receipt.requestHash !== requestHash) throw new TradeError(409, 'IDEMPOTENCY_CONFLICT', 'This request ID belongs to another command.');
        return { tradeId, applied: false };
      }
      if (tradeStateVersion(save) !== raw.expectedVersion) throw new TradeError(409, 'STALE_TRADE', 'Save state changed; preview the sign-and-trade again.');
      const s = stage(save, req);
      if (!s.preview.committable || !s.inspection) {
        const v: TradeValidationResult | undefined = s.preview.trade?.validation;
        const message = [...(v?.violations ?? []), ...s.preview.blockers].map(x => x.detail).join(' ') || 'Sign-and-trade is not committable.';
        throw new TradeError(422, 'SIGN_AND_TRADE_REJECTED', message, v, s.preview.blockers);
      }
      executeTrade(save, req.trade, s.inspection, { tradeId, timestamp: s.transactionAt,
        receipt: { version: 1, kind: 'SIGN_AND_TRADE', requestHash, expectedVersion: raw.expectedVersion, contractId: s.contractId },
        plan: { _signAndTrade: { playerId: req.playerId, contractId: s.contractId, signingTeamId: s.preview.signing.teamId, mechanism: s.preview.signing.mechanism,
          salaries: s.preview.signing.salaries, salaryMatching: s.preview.salaryMatching, convention: SIGN_AND_TRADE_CONVENTION } } });
      // The SIGN_AND_TRADE type marks the initial execution only. Once traded, the deal is an ordinary contract for later
      // trades (VII 8(e)); its origin stays in `signedViaSignAndTrade` + the receipt, and the recipient's hard cap persists.
      save.db.update(contract).set({ type: 'STANDARD' }).where(eq(contract.id, s.contractId!)).run();
      const to = req.trade.assets.find(a => a.kind === 'PLAYER' && a.playerId === req.playerId)!.to;
      const ctx = offseasonContext(save);
      recordEvents(save, [{ id: `${ctx.season}:SIGN_AND_TRADE:${req.playerId}`, season: ctx.season, date: ctx.date, kind: 'SIGN_AND_TRADE', entityId: req.playerId,
        summary: `${s.preview.signing.teamId} signed ${req.playerId} (${s.preview.signing.mechanism}, ${req.years} years from $${req.firstYearSalary.toLocaleString('en-US')}) and traded him to ${to} (${tradeId}).` }]);
      return { tradeId, applied: true };
    }).immediate();
  } catch (error) {
    if (record(error) && typeof error.code === 'string' && error.code.startsWith('SQLITE_BUSY')) throw new TradeError(409, 'SAVE_BUSY', 'Another writer holds this save; retry the same command.');
    throw error;
  }
}
