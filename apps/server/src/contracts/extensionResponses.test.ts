import { syntheticExtensionLeague, seededWindowPredecessor } from './syntheticExtensionLeague.fixture.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addDays } from '@nba/core';
import { contractYear, openSaveDb, playoffSeries, saveMeta, season, type EvidenceContractYear, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { createSaveFromLeague } from '../save/newSave.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { cleanup, financialsRowFor, tempPath, track } from '../draft/testFixture.js';
import { advance } from '../season/loop.js';
import { advanceOffseason } from '../offseason/calendar.js';
import { SaveReader } from '../save/readModel.js';
import { readAcceptedCommitments } from '../save/extensionCommitments.js';
import { extensionClock } from './extensionClock.js';
import { buildLeagueCalendar } from '@nba/cba';
import { contractPromises, pendingExtensionPromise } from './contractPromises.js';
import { importTrustedExtensionEvidence } from './extensionEvidence.js';
import { checkExtensionContinuity, listTrackedExtensionCheckpoints } from './extensionContinuity.js';
import { noteExtensionMutationInTransaction } from './extensionLifecycle.js';
import * as lifecycle from './extensionLifecycle.js';
import { readEffectiveExtensionEvidence } from './extensionEvidence.js';
import { submitExtensionOffer } from './extensionOfferService.js';
import { previewExtension, readExtensions } from './extensionReadService.js';
import { decideExtensionOfferInTransaction, evaluateExtensionWillingness } from './extensionDecisions.js';

afterEach(cleanup);
const league = syntheticExtensionLeague(JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')));
const SOURCE = 'SYNTHETIC TEST SOURCE: extension response fixture, not real League facts.';
const PRIOR = 5_000_000;
const year = (season: number, salary = PRIOR): EvidenceContractYear => ({ season, baseSalary: salary, capHit: salary, taxHit: salary, guaranteeType: 'FULL', guaranteeAmount: salary, optionType: 'NONE', optionExercised: null, likelyBonus: 0, unlikelyBonus: 0 });
const meta = (s: SaveHandle) => s.db.select().from(saveMeta).get()!;
const count = (s: SaveHandle, table: string) => (s.sqlite.prepare(`SELECT count(*) n FROM ${table}`).get() as { n: number }).n;
const offerRow = (s: SaveHandle, id: string) => s.sqlite.prepare('SELECT * FROM extension_offer WHERE id=?').get(id) as Record<string, any>;
const effects = (s: SaveHandle) => ({ decision: count(s, 'extension_decision'), extension: count(s, 'contract_extension'), restriction: count(s, 'contract_trade_restriction'),
  ledger: (s.sqlite.prepare("SELECT count(*) n FROM transaction_ledger WHERE type='EXTEND'").get() as { n: number }).n,
  inbox: (s.sqlite.prepare("SELECT count(*) n FROM inbox_message WHERE id LIKE 'extension-accepted:%'").get() as { n: number }).n });

/**
 * Real league save; trusted evidence covers exactly today's noon (never tomorrow). The estimated average is
 * chosen relative to the player's deterministic willingness threshold at tomorrow's noon so terms are legal.
 */
function world(opts: { path?: string; offseason?: boolean; restricted?: boolean } = {}) {
  const save = track(createSaveFromLeague(opts.path ?? ':memory:', league, { name: 'responses', saveSeed: 41, userTeamId: 'CHI' }));
  if (opts.offseason) {
    save.db.update(saveMeta).set({ currentDate: '2027-06-20' }).run();
    save.db.insert(playoffSeries).values({ id: '2026-FINALS', season: 2026, round: 'FINALS', conference: null, highSeedTeamId: 'OKC', lowSeedTeamId: 'BOS', highSeed: 1, lowSeed: 1, bestOf: 7, format: '2-2-1-1-1', gameIds: [], highWins: 4, lowWins: 2, winnerTeamId: 'OKC' }).run();
    save.db.update(season).set({ phase: 'POST_FINALS_PRE_DRAFT' }).where(eq(season.season, 2026)).run();
  }
  const today = meta(save).currentDate, clock = extensionClock(today), cs = clock.signingCapYear, tomorrow = extensionClock(addDays(today, 1));
  // Future cap years: saved offseason projections (no future season rows, which would move the season loop).
  const settings = meta(save).settings as any, off = settings.offseason ?? {};
  const financials = { ...(off.financials ?? {}) };
  for (const y of [cs, cs + 1, cs + 2, cs + 3])
    if (!save.sqlite.prepare('SELECT 1 FROM league_financials WHERE season=?').get(y) && !financials[String(y)]) financials[String(y)] = { ...financialsRowFor(y, []), isProjection: true };
  save.db.update(saveMeta).set({ settings: { ...settings, offseason: { ...off, financials } } }).run();
  const c = save.sqlite.prepare(`SELECT c.id,c.player_id FROM contract c JOIN roster_slot r ON r.player_id=c.player_id
    WHERE c.team_id='CHI' AND c.type='STANDARD' AND c.terminated_date IS NULL AND c.is_designated=0 AND c.conditional_max_clause=0 AND c.over38_adjust=0 AND c.offer_sheet_arenas_averaging=0
    AND r.slot_type='STANDARD' AND (SELECT count(*) FROM roster_slot x WHERE x.player_id=c.player_id)=1 ORDER BY c.id LIMIT 1`).get() as { id: string; player_id: string };
  save.db.delete(contractYear).where(eq(contractYear.contractId, c.id)).run();
  save.db.insert(contractYear).values({ id: 'response-year', contractId: c.id, teamId: 'CHI', ...year(cs), isReimbursedMin: false }).run();
  // Read-only deterministic threshold at the response noon (salary-independent).
  const threshold = evaluateExtensionWillingness(save, { playerId: c.player_id, contractId: c.id, salaries: [1], clock: tomorrow }).draw.threshold;
  // restricted: first year 130% of the trade-safe basis (six-month lock); otherwise inside 120% (no lock).
  const average = opts.restricted ? Math.max(PRIOR, Math.ceil(threshold / 1.25 / 1000) * 1000) : Math.max(PRIOR, Math.ceil(threshold * 1.1 / 1000) * 1000);
  const through = clock.evidenceAsOf, seasons = [cs - 2, cs - 1, cs];
  const history = { playerId: c.player_id, teamId: 'CHI', originalExecutedOn: `${cs - 2}-07-01`, originalTermSeasons: seasons, latestExtension: null, latestRenegotiation: null, etoExercised: false, optionResolution: { kind: 'NO_OPTION' }, firstContractTeamId: 'CHI', firstContractSeason: cs - 2, movements: [], completionBird: 'FULL_BIRD', isCurrentUnterminatedContract: true, priorSeasonOpeners: [], coverage: { firstSeason: cs - 2, through, originalTerm: true, latestExtendedTerm: true, movements: true, renegotiations: true, options: true }, termYears: seasons.map(s => year(s)) };
  const service = { playerId: c.player_id, yosAtSigning: 2, yosAtExtensionStart: 5, completionBird: 'FULL_BIRD', firstSeason: cs - 2, through, creditPolicyRef: 'fixture:service' };
  const row = (id: string, kind: string, payload: unknown, subjectId: string = c.player_id, contractId: string | null = c.id, s: number | null = null) => ({ id, kind, subjectId, contractId, season: s, effectiveAt: through, supersedesId: seededWindowPredecessor(save,kind,s), status: 'KNOWN', payload, reason: null });
  importTrustedExtensionEvidence(save, { version: 1, source: { ref: 'fixture:responses', content: SOURCE, digest: createHash('sha256').update(SOURCE).digest('hex') }, recordedAt: through, accolades: [], evidence: [
    row('H', 'CONTRACT_HISTORY', history), row('S', 'SERVICE_HISTORY', service),
    row('AVG', 'ESTIMATED_AVERAGE', { season: cs, amount: average }, 'LEAGUE', null, cs),
    row('WIN', 'EXTENSION_WINDOWS', { offseasonStartAt: `${cs}-07-01T04:00:00.000Z`, regularSeasonStartAt: `${cs}-10-20T23:00:00.000Z`, rookieExtensionOpenAt: `${cs}-07-01T16:01:00.000Z`, rookieExtensionCloseAt: `${cs}-10-19T22:00:00.000Z`, lastCompletedRegularSeason: cs - 1, calendarVersion: 'fixture:calendar' }, 'LEAGUE', null, cs),
    row('MIN', 'MINIMUM_SALARY', { contractFirstSeason: cs - 2, payableSeason: cs + 1, contractYear: 4, yos: 5, amount: 2_000_000, scaleRef: 'fixture:minimum' }, c.player_id, c.id, cs + 1),
  ] as any });
  const high = opts.restricted ? Math.round(average * 1.3 / 1000) * 1000 : Math.ceil(threshold * 1.05 / 1000) * 1000;
  return { save, c, today, cs, clock, tomorrow, threshold, average, high };
}
function submit(save: SaveHandle, w: { c: { id: string; player_id: string }; cs: number }, salary: number, key = 'k1', years = 2) {
  return submitExtensionOffer(save, { playerId: w.c.player_id, contractId: w.c.id, expectedVersion: readExtensions(save).stateVersion, firstSeason: w.cs + 1, salaries: Array(years).fill(salary), idempotencyKey: key });
}

describe('next-day veteran extension responses through the real day loop', () => {
  it('publishes incoming calendar authority before the July 1 boundary consumes an arranged pending offer',()=>{
    const w=world({offseason:true}),{save}=w;
    const {offer}=submit(save,w,w.high);
    // Explicitly arranged persisted offer: ordinary public submission cannot naturally cross this term-end.
    // Its continuity may legitimately fail after the fixture date jump; calendar call order must still hold.
    const at=extensionClock('2027-07-01').evidenceAsOf;
    save.sqlite.prepare('UPDATE extension_offer SET respond_on=?,expires_at=? WHERE id=?').run(at,at,offer.id);
    save.db.update(saveMeta).set({currentDate:'2027-06-30'}).run();
    const original=lifecycle.runExtensionDayBoundaryInTransaction;
    let observed=false;
    const spy=vi.spyOn(lifecycle,'runExtensionDayBoundaryInTransaction').mockImplementation((s,input)=>{
      observed=true;
      expect(input.toDate).toBe('2027-07-01');
      expect(offerRow(s,offer.id).status).toBe('PENDING');
      expect(readEffectiveExtensionEvidence(s,{kind:'EXTENSION_WINDOWS',subjectId:'LEAGUE',contractId:null,season:2027},at)).toMatchObject({status:'KNOWN'});
      return original(s,input);
    });
    try {
      const draftDone=(_s:SaveHandle,y:number)=>({year:y,complete:true,unresolvedPickIds:[]});
      expect(advanceOffseason(save,draftDone,'day')).toMatchObject({daysAdvanced:1,to:'2027-07-01'});
      expect(observed).toBe(true);
      expect(offerRow(save,offer.id).response_snapshot).not.toContain('EXTENSION_WINDOW_EVIDENCE_REQUIRED');
    } finally { spy.mockRestore(); }
  });
  it('accepts a well-above-market offer atomically, citing the simulation revision at execution', () => {
    const w = world(), { save, c, cs, tomorrow } = w;
    expect(w.high).toBeGreaterThanOrEqual(w.threshold);
    const { offer } = submit(save, w, w.high);
    expect(offer.status).toBe('PENDING');
    const payrollBefore = new SaveReader(save).teamContracts('CHI').find(k => k.id === c.id)!.years;
    expect(advance(save, 'day').daysAdvanced).toBe(1);
    const o = offerRow(save, offer.id);
    expect(o.status).toBe('ACCEPTED');
    expect(effects(save)).toEqual({ decision: 1, extension: 1, restriction: 0, ledger: 1, inbox: 1 });
    expect(readAcceptedCommitments(save, { contractId: c.id }).blockers).toEqual([]);
    const ext = save.sqlite.prepare('SELECT * FROM contract_extension').get() as Record<string, any>;
    const agreement = JSON.parse(ext.agreed_terms).data;
    const cited = save.sqlite.prepare('SELECT * FROM cba_evidence WHERE id=?').get(agreement.originalTerm.historyId) as Record<string, any>;
    expect(cited).toMatchObject({ source_kind: 'SIMULATION', kind: 'CONTRACT_HISTORY', effective_at: tomorrow.evidenceAsOf, recorded_at: tomorrow.evidenceAsOf });
    expect(JSON.parse(cited.payload).coverage.through).toBe(tomorrow.evidenceAsOf);
    expect(agreement.execution).toEqual({ at: tomorrow.evidenceAsOf, onET: tomorrow.executedOnET, clockPolicy: 'EXTENSION_NOON_ET_V1' });
    expect(ext).toMatchObject({ resolution_state: 'PENDING_START_YEAR', first_season: cs + 1, resolved_schedule: null });
    const receipt = JSON.parse(o.acceptance_receipt).data;
    expect(receipt).toMatchObject({ extensionId: ext.id, restrictionId: null, decisionId: expect.stringMatching(/^extdec:/) });
    const ledger = save.sqlite.prepare("SELECT * FROM transaction_ledger WHERE type='EXTEND'").get() as Record<string, any>;
    expect(ledger).toMatchObject({ id: receipt.ledgerId, salary_delta: 0, cash_delta: 0, contract_id: c.id });
    // Future year visible in canonical books; current-season payroll unchanged; no contract_year rows written.
    const after = new SaveReader(save).teamContracts('CHI').find(k => k.id === c.id)!.years;
    expect(after.filter(y => y.season <= cs)).toEqual(payrollBefore);
    expect(after.filter(y => y.season > cs).map(y => [y.season, y.baseSalary])).toEqual([[cs + 1, w.high], [cs + 2, w.high]]);
    expect(save.sqlite.prepare('SELECT season FROM contract_year WHERE contract_id=?').all(c.id)).toEqual([{ season: cs }]);
    // R1: tracking ends in the same transaction with the binding reason; no post-acceptance history revision.
    expect(listTrackedExtensionCheckpoints(save)).toHaveLength(0);
    expect(checkExtensionContinuity(save, c.id, tomorrow.evidenceAsOf)).toMatchObject({ ok: false, reason: expect.stringMatching(/^EXTENSION_ACCEPTED: tracking ends/) });
    expect((save.sqlite.prepare("SELECT count(*) n FROM cba_evidence WHERE source_kind='SIMULATION'").get() as { n: number }).n).toBe(2);
  });

  it('a six-month trade lock is written with the acceptance and never shortens a later lock', () => {
    const w = world({ restricted: true }), { save, c } = w;
    const { offer } = submit(save, w, w.high);
    advance(save, 'day');
    expect(offerRow(save, offer.id).status).toBe('ACCEPTED');
    const r = save.sqlite.prepare('SELECT * FROM contract_trade_restriction').get() as Record<string, any>;
    expect(r).toMatchObject({ kind: 'EXTENSION_SIX_MONTHS', contract_id: c.id, effective_at: w.tomorrow.evidenceAsOf });
    expect((save.sqlite.prepare('SELECT trade_eligible_date d FROM player WHERE person_id=?').get(c.player_id) as { d: string }).d).toBe(r.eligible_on_et);
    expect(JSON.parse(offerRow(save, offer.id).acceptance_receipt).data.restrictionId).toBe(r.id);
  });
  it('an existing later independent trade lock is preserved by the six-month lock', () => {
    const w = world({ restricted: true }), { save, c } = w;
    save.sqlite.prepare("UPDATE player SET trade_eligible_date='2099-01-01' WHERE person_id=?").run(c.player_id);
    const { offer } = submit(save, w, w.high);
    advance(save, 'day');
    expect(offerRow(save, offer.id).status).toBe('ACCEPTED');
    expect(count(save, 'contract_trade_restriction')).toBe(1);
    expect((save.sqlite.prepare('SELECT trade_eligible_date d FROM player WHERE person_id=?').get(c.player_id) as { d: string }).d).toBe('2099-01-01');
  });

  it('plan 2: a minutes promise travels with the offer and is saved with the agreement, its window in the first extension season', () => {
    const w = world(), { save, c, cs } = w;
    const promise = { kind: 'ROTATION_MINUTES' as const, minutes: 20 as const };
    const terms = { playerId: c.player_id, contractId: c.id, expectedVersion: readExtensions(save).stateVersion, firstSeason: cs + 1, salaries: [w.high, w.high] };
    const pv = previewExtension(save, { ...terms, promise }) as ReturnType<typeof previewExtension> & { promise?: { summary: string; windowStart: string; rules: string[] } };
    expect(pv.promise).toMatchObject({ windowStart: buildLeagueCalendar(cs + 1).keyDates.regularSeasonStart, summary: expect.stringMatching(/20 minutes/) });
    expect(() => previewExtension(save, { ...terms, promise: { kind: 'ROTATION_MINUTES', minutes: 21 } })).toThrow();
    const { offer } = submitExtensionOffer(save, { ...terms, idempotencyKey: 'pk', promise });
    expect(pendingExtensionPromise(save, offer.id)).toEqual(promise);
    expect(submitExtensionOffer(save, { ...terms, idempotencyKey: 'pk', promise }).applied).toBe(false);
    expect(() => submitExtensionOffer(save, { ...terms, idempotencyKey: 'pk', promise: { kind: 'ROTATION_MINUTES', minutes: 30 } })).toThrow(/different extension terms/);
    advance(save, 'day');
    expect(offerRow(save, offer.id).status).toBe('ACCEPTED');
    const saved = Object.values(contractPromises(save));
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ contractId: c.id, teamId: 'CHI', minutes: 20, status: 'ACTIVE', season: cs + 1, windowStart: buildLeagueCalendar(cs + 1).keyDates.regularSeasonStart });
    const decision = save.sqlite.prepare('SELECT willingness_inputs FROM extension_decision').get() as { willingness_inputs: string };
    expect(JSON.parse(decision.willingness_inputs).data.promise).toEqual(promise);
  });

  it('rejects a below-demand offer with a decision only, and reopen + advance never duplicates', () => {
    const path = tempPath();
    const w = world({ path }), { c } = w;
    let save = w.save;
    const low = w.threshold - 1_000_000;
    expect(low).toBeGreaterThan(2_000_000);
    const { offer } = submit(save, w, low);
    advance(save, 'day');
    const o = offerRow(save, offer.id);
    expect(o.status).toBe('REJECTED');
    expect(JSON.parse(o.response_snapshot).data).toMatchObject({ outcome: 'REJECTED', reasons: [ 'AVERAGE_SALARY_BELOW_DEMAND', expect.any(String) ] });
    expect(effects(save)).toEqual({ decision: 1, extension: 0, restriction: 0, ledger: 0, inbox: 0 });
    expect(o.acceptance_receipt).toBeNull();
    expect(Object.keys(contractPromises(save))).toHaveLength(0);
    // Rejection keeps continuity tracked (no world effect).
    expect(listTrackedExtensionCheckpoints(save).map(t => t.checkpoint.contractId)).toEqual([c.id]);
    const decision = save.sqlite.prepare('SELECT * FROM extension_decision').get();
    save.close();
    save = track(openSaveDb(path));
    advance(save, 'day');
    expect(effects(save)).toEqual({ decision: 1, extension: 0, restriction: 0, ledger: 0, inbox: 0 });
    expect(save.sqlite.prepare('SELECT * FROM extension_decision').get()).toEqual(decision);
  });

  it('reopening from disk and advancing again never duplicates an acceptance', () => {
    const path = tempPath();
    const w = world({ path });
    let save = w.save;
    const { offer } = submit(save, w, w.high);
    advance(save, 'day');
    const before = { effects: effects(save), offer: offerRow(save, offer.id), ext: save.sqlite.prepare('SELECT * FROM contract_extension').all() };
    expect(before.effects).toEqual({ decision: 1, extension: 1, restriction: 0, ledger: 1, inbox: 1 });
    save.close();
    save = track(openSaveDb(path));
    advance(save, 'day');
    expect(effects(save)).toEqual(before.effects);
    expect(offerRow(save, offer.id)).toEqual(before.offer);
    expect(save.sqlite.prepare('SELECT * FROM contract_extension').all()).toEqual(before.ext);
    expect(readAcceptedCommitments(save, { contractId: w.c.id }).blockers).toEqual([]);
  });

  it('the real offseason calendar day responds before July 1 expiration', () => {
    const w = world({ offseason: true }), { save, c } = w;
    expect(w.today).toBe('2027-06-20');
    const { offer } = submit(save, w, w.high);
    const draftDone = (_s: SaveHandle, y: number) => ({ year: y, complete: true, unresolvedPickIds: [] });
    expect(advanceOffseason(save, draftDone, 'day')).toMatchObject({ daysAdvanced: 1 });
    expect(offerRow(save, offer.id).status).toBe('ACCEPTED');
    expect(readAcceptedCommitments(save, { contractId: c.id })).toMatchObject({ blockers: [], commitments: [{ firstSeason: 2027, resolutionState: 'PENDING_START_YEAR' }] });
  });

  it('invalidated continuity (instrumented mutation) VOIDs with its reason and no effects', () => {
    const w = world(), { save, c, today } = w;
    const { offer } = submit(save, w, w.high);
    save.sqlite.transaction(() => noteExtensionMutationInTransaction(save, { date: today, kind: 'TRADE', sourceId: 'fixture-aba', contractIds: [c.id] })).immediate();
    expect(advance(save, 'day').daysAdvanced).toBe(1);
    const o = offerRow(save, offer.id);
    expect(o.status).toBe('VOID');
    expect(JSON.parse(o.response_snapshot).data.reasons.join(' ')).toMatch(/EXTENSION_CONTINUITY_STATE_CHANGED: Unsupported mutation TRADE:fixture-aba/);
    expect(effects(save)).toEqual({ decision: 0, extension: 0, restriction: 0, ledger: 0, inbox: 0 });
  });

  it('an expired due offer LAPSES before any other check or draw', () => {
    const w = world(), { save } = w;
    const { offer } = submit(save, w, w.high);
    save.sqlite.prepare('UPDATE extension_offer SET expires_at=created_at WHERE id=?').run(offer.id);
    advance(save, 'day');
    expect(offerRow(save, offer.id).status).toBe('LAPSED');
    expect(JSON.parse(offerRow(save, offer.id).response_snapshot).data.reasons).toEqual(['EXTENSION_OFFER_EXPIRED']);
    expect(effects(save).decision).toBe(0);
  });

  it('a retirement (player no longer active) VOIDs before any decision is drawn', () => {
    const w = world(), { save, c } = w;
    const { offer } = submit(save, w, w.high);
    save.sqlite.prepare("UPDATE player SET retired_season=2000 WHERE person_id=?").run(c.player_id);
    advance(save, 'day');
    expect(offerRow(save, offer.id).status).toBe('VOID');
    expect(JSON.parse(offerRow(save, offer.id).response_snapshot).data.reasons[0]).toMatch(/^EXTENSION_PLAYER_RETIRED/);
    expect(effects(save).decision).toBe(0);
  });

  for (const table of ['inbox_message', 'transaction_ledger', 'contract_extension', 'extension_decision']) {
    it(`failure injection on ${table} insert rolls back every acceptance effect, VOIDs the offer and completes the day`, () => {
      const w = world(), { save, c } = w;
      const { offer } = submit(save, w, w.high);
      save.sqlite.exec(`CREATE TRIGGER inject_fail BEFORE INSERT ON ${table} WHEN ${table === 'inbox_message' ? "NEW.id LIKE 'extension-accepted:%'" : table === 'transaction_ledger' ? "NEW.type='EXTEND'" : '1'} BEGIN SELECT RAISE(ABORT,'injected ${table} failure'); END;`);
      const trackedBefore = listTrackedExtensionCheckpoints(save);
      expect(advance(save, 'day').daysAdvanced).toBe(1);
      const o = offerRow(save, offer.id);
      expect(o.status).toBe('VOID');
      expect(JSON.parse(o.response_snapshot).data.reasons.join(' ')).toMatch(new RegExp(`injected ${table} failure`));
      expect(o.acceptance_receipt).toBeNull();
      expect(effects(save)).toEqual({ decision: 0, extension: 0, restriction: 0, ledger: 0, inbox: 0 });
      expect((save.sqlite.prepare('SELECT trade_eligible_date d FROM player WHERE person_id=?').get(c.player_id) as { d: string | null }).d).toBeNull();
      // Continuity was not ended by a rolled-back acceptance.
      expect(listTrackedExtensionCheckpoints(save).map(t => t.checkpoint.contractId)).toEqual(trackedBefore.map(t => t.checkpoint.contractId));
      expect(meta(save).currentDate).toBe(addDays(w.today, 1));
    });
  }

  it('missing willingness inputs VOID with EXTENSION_WILLINGNESS_INPUTS_UNAVAILABLE, never a fabricated REJECT', () => {
    const w = world(), { save, c } = w;
    const { offer } = submit(save, w, w.high);
    // Remove the player's ratings so the market profile cannot be priced.
    save.sqlite.prepare('DELETE FROM player_attributes WHERE player_id=?').run(c.player_id);
    advance(save, 'day');
    const o = offerRow(save, offer.id);
    expect(o.status).toBe('VOID');
    expect(JSON.parse(o.response_snapshot).data.reasons.join(' ')).toMatch(/EXTENSION_WILLINGNESS_INPUTS_UNAVAILABLE/);
    expect(effects(save).decision).toBe(0);
  });

  it('an existing decision epoch is reused for its offer and never redrawn for another offer', () => {
    const w = world(), { save, c } = w;
    const { offer } = submit(save, w, w.high);
    save.sqlite.transaction(() => {
      const input = { id: offer.id, teamId: 'CHI', playerId: c.player_id, contractId: c.id, salaries: [w.high] };
      const first = decideExtensionOfferInTransaction(save, input, w.tomorrow);
      expect(first.reused).toBe(false);
      // Even with different terms, the same offer's epoch returns the persisted draw.
      expect(decideExtensionOfferInTransaction(save, { ...input, salaries: [1] }, w.tomorrow)).toEqual({ row: first.row, reused: true });
      expect(() => decideExtensionOfferInTransaction(save, { ...input, id: 'other-offer' }, w.tomorrow)).toThrow(/EXTENSION_DECISION_EPOCH_USED/);
      expect(count(save, 'extension_decision')).toBe(1);
    }).immediate();
  });

  it('willingness is deterministic for the same save and seed; GET/preview never write a decision', () => {
    const run = () => {
      const w = world(), { save, c } = w;
      const before = save.sqlite.prepare('SELECT total_changes() n').get();
      readExtensions(save);
      const v = readExtensions(save).stateVersion;
      previewExtension(save, { playerId: c.player_id, contractId: c.id, expectedVersion: v, firstSeason: w.cs + 1, salaries: [w.high, w.high] });
      expect(save.sqlite.prepare('SELECT total_changes() n').get()).toEqual(before);
      expect(count(save, 'extension_decision')).toBe(0);
      const e1 = evaluateExtensionWillingness(save, { playerId: c.player_id, contractId: c.id, salaries: [w.threshold], clock: w.tomorrow });
      const e2 = evaluateExtensionWillingness(save, { playerId: c.player_id, contractId: c.id, salaries: [w.threshold], clock: w.tomorrow });
      expect(e2).toEqual(e1);
      expect(count(save, 'extension_decision')).toBe(0);
      submit(save, w, w.threshold);
      advance(save, 'day');
      return save.sqlite.prepare('SELECT seed_key,input_hash,draw,decision FROM extension_decision').all();
    };
    const a = run(), b = run();
    expect(a).toHaveLength(1);
    expect(b).toEqual(a);
    expect((a[0] as any).decision).toBe('ACCEPT');
  });
  it('a transaction-level rollback during acceptance aborts the whole day instead of half-persisting it', () => {
    const path = tempPath();
    const w = world({ path }), { save } = w;
    const { offer } = submit(save, w, w.high);
    const snapshot = (s: SaveHandle) => ({ date: meta(s).currentDate, dayIndex: meta(s).dayIndex, finals: count(s, "game WHERE status='FINAL'"), simulation: count(s, "cba_evidence WHERE source_kind='SIMULATION'"), offer: offerRow(s, offer.id).status, ...effects(s) });
    const before = snapshot(save);
    save.sqlite.exec("CREATE TRIGGER inject_tx_rollback BEFORE INSERT ON inbox_message WHEN NEW.id LIKE 'extension-accepted:%' BEGIN SELECT RAISE(ROLLBACK,'injected transaction rollback'); END;");
    expect(() => advance(save, 'day')).toThrow(/injected transaction rollback/);
    expect(save.sqlite.inTransaction).toBe(false);
    // Committed state seen from a fresh handle is exactly the pre-advance save: nothing half-persisted.
    const reopened = track(openSaveDb(path));
    expect(snapshot(reopened)).toEqual(before);
    expect(before.offer).toBe('PENDING');
  });
  it('an offer whose expiry equals its response noon is answered, not lapsed', () => {
    const w = world(), { save } = w;
    const { offer } = submit(save, w, w.high);
    save.sqlite.prepare('UPDATE extension_offer SET expires_at=respond_on WHERE id=?').run(offer.id);
    advance(save, 'day');
    expect(offerRow(save, offer.id).status).toBe('ACCEPTED');
  });
  it.each([
    ['VOID-write fallback', "CREATE TRIGGER inject_tx_rollback BEFORE UPDATE ON extension_offer WHEN NEW.status='VOID' BEGIN SELECT RAISE(ROLLBACK,'injected void rollback'); END;", true, /injected void rollback/],
    ['coverage write', "CREATE TRIGGER inject_tx_rollback BEFORE INSERT ON cba_evidence WHEN NEW.source_kind='SIMULATION' BEGIN SELECT RAISE(ROLLBACK,'injected coverage rollback'); END;", false, /injected coverage rollback/],
  ] as const)('a transaction-level rollback in the %s aborts the whole day atomically', (_name, trigger, retire, message) => {
    const path = tempPath();
    const w = world({ path }), { save, c } = w;
    const { offer } = submit(save, w, w.high);
    if (retire) save.sqlite.prepare('UPDATE player SET retired_season=2000 WHERE person_id=?').run(c.player_id);
    const snapshot = (s: SaveHandle) => ({ date: meta(s).currentDate, dayIndex: meta(s).dayIndex, finals: count(s, "game WHERE status='FINAL'"), simulation: count(s, "cba_evidence WHERE source_kind='SIMULATION'"), offer: offerRow(s, offer.id).status, ...effects(s) });
    const before = snapshot(save);
    save.sqlite.exec(trigger);
    expect(() => advance(save, 'day')).toThrow(message);
    expect(snapshot(track(openSaveDb(path)))).toEqual(before);
  });
});
