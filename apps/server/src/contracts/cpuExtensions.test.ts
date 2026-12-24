import { syntheticExtensionLeague, seededWindowPredecessor } from './syntheticExtensionLeague.fixture.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { addDays } from '@nba/core';
import { contractYear, openSaveDb, playoffSeries, saveMeta, season, type EvidenceContractYear, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { createSaveFromLeague } from '../save/newSave.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { cleanup, financialsRowFor, tempPath, track } from '../draft/testFixture.js';
import { advance } from '../season/loop.js';
import { advanceOffseason } from '../offseason/calendar.js';
import { SaveReader } from '../save/readModel.js';
import { extensionClock } from './extensionClock.js';
import { importTrustedExtensionEvidence } from './extensionEvidence.js';
import { registerExtensionBaselineInTransaction, verifiedExtensionCheckpointAt } from './extensionContinuity.js';
import { readNamespace } from '../save/namespaceStore.js';
import { EXTENSION_WILLINGNESS_MODEL, extensionDecisionId } from './extensionDecisions.js';
import { submitExtensionOfferInTransaction } from './extensionOfferService.js';
import { extensionFingerprintCount } from './extensionReadService.js';
import {
  CPU_EXTENSION_GENERATION_LABEL, CPU_EXTENSION_GENERATION_MODEL, CPU_EXTENSION_POLICY,
  cpuExtensionSchedule, runCpuExtensionGenerationInTransaction, selectCpuExtensionCandidates,
} from './cpuExtensions.js';

/**
 * Task1B3J: bounded CPU extension generation through the shared extension service.
 * Positive candidates are SYNTHETIC fictional sourced fixtures (labelled), never production eligibility.
 */
afterEach(cleanup);
const league = syntheticExtensionLeague(JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')));
const SOURCE = 'SYNTHETIC TEST SOURCE: CPU extension generation fixture, not real League facts.';
const PRIOR = 5_000_000;
const year = (season: number, salary = PRIOR): EvidenceContractYear => ({ season, baseSalary: salary, capHit: salary, taxHit: salary, guaranteeType: 'FULL', guaranteeAmount: salary, optionType: 'NONE', optionExercised: null, likelyBonus: 0, unlikelyBonus: 0 });
const meta = (s: SaveHandle) => s.db.select().from(saveMeta).get()!;
const n = (s: SaveHandle, sql: string, ...args: unknown[]) => (s.sqlite.prepare(`SELECT count(*) n FROM ${sql}`).get(...args) as { n: number }).n;
const changes = (s: SaveHandle) => (s.sqlite.prepare('SELECT total_changes() n').get() as { n: number }).n;
const teamIds = (s: SaveHandle) => (s.sqlite.prepare('SELECT id FROM team ORDER BY id').all() as { id: string }[]).map(r => r.id);
const genRows = (s: SaveHandle) => s.sqlite.prepare('SELECT * FROM extension_decision WHERE model_version=? ORDER BY id').all(CPU_EXTENSION_GENERATION_MODEL) as Record<string, any>[];
const offers = (s: SaveHandle) => s.sqlite.prepare('SELECT * FROM extension_offer ORDER BY id').all() as Record<string, any>[];
const gen = (s: SaveHandle, date: string, extra: { allowOffers?: boolean } = {}) => s.sqlite.transaction(() => runCpuExtensionGenerationInTransaction(s, { clock: extensionClock(date), ...extra })).immediate();
const settings = (s: SaveHandle) => JSON.parse((s.sqlite.prepare("SELECT settings FROM save_meta WHERE id='save'").get() as { settings: string }).settings);

function leagueSave(o: { path?: string; seed?: number; startDate?: string; userTeamId?: string } = {}) {
  const save = track(createSaveFromLeague(o.path ?? ':memory:', league, { name: 'cpu-ext', saveSeed: o.seed ?? 41, userTeamId: o.userTeamId ?? 'CHI', startDate: o.startDate ?? '2027-02-01' }));
  const cs = extensionClock(meta(save).currentDate).signingCapYear;
  // Future cap years: saved offseason projections (no future season rows, which would move the season loop).
  const st = meta(save).settings as any, off = st.offseason ?? {}, financials = { ...(off.financials ?? {}) };
  for (const y of [cs, cs + 1, cs + 2, cs + 3])
    // Fixture figures replace the save's own season-start projection too, so every future year uses one basis.
    if (!save.sqlite.prepare('SELECT 1 FROM league_financials WHERE season=?').get(y)) financials[String(y)] = { ...financialsRowFor(y, []), isProjection: true };
  save.db.update(saveMeta).set({ settings: { ...st, offseason: { ...off, financials } } }).run();
  return save;
}

/** SYNTHETIC fictional sourced candidate: the team's first frozen candidate gets complete trusted evidence
 * covering exactly the saved current noon (never a future day), optionally registered by the operator. */
function sourced(save: SaveHandle, team: string, assignedDate: string, o: { average?: number; prior?: number; minimum?: boolean; register?: boolean } = {}) {
  const today = meta(save).currentDate, clock = extensionClock(today), cs = clock.signingCapYear;
  const c = selectCpuExtensionCandidates(save, team, extensionClock(assignedDate))[0]!;
  save.db.delete(contractYear).where(eq(contractYear.contractId, c.contractId)).run();
  save.db.insert(contractYear).values({ id: `cpu-ext-year-${c.contractId}`, contractId: c.contractId, teamId: team, ...year(cs, o.prior), isReimbursedMin: false }).run();
  const through = clock.evidenceAsOf, seasons = [cs - 2, cs - 1, cs];
  const history = { playerId: c.playerId, teamId: team, originalExecutedOn: `${cs - 2}-07-01`, originalTermSeasons: seasons, latestExtension: null, latestRenegotiation: null, etoExercised: false, optionResolution: { kind: 'NO_OPTION' }, firstContractTeamId: team, firstContractSeason: cs - 2, movements: [], completionBird: 'FULL_BIRD', isCurrentUnterminatedContract: true, priorSeasonOpeners: [], coverage: { firstSeason: cs - 2, through, originalTerm: true, latestExtendedTerm: true, movements: true, renegotiations: true, options: true }, termYears: seasons.map(s => year(s, o.prior)) };
  const service = { playerId: c.playerId, yosAtSigning: 2, yosAtExtensionStart: 5, completionBird: 'FULL_BIRD', firstSeason: cs - 2, through, creditPolicyRef: 'fixture:service' };
  const row = (id: string, kind: string, payload: unknown, subjectId: string = c.playerId, contractId: string | null = c.contractId, s: number | null = null) => ({ id, kind, subjectId, contractId, season: s, effectiveAt: through, supersedesId: seededWindowPredecessor(save,kind,s), status: 'KNOWN', payload, reason: null });
  importTrustedExtensionEvidence(save, { version: 1, source: { ref: 'fixture:cpu-extensions', content: SOURCE, digest: createHash('sha256').update(SOURCE).digest('hex') }, recordedAt: through, accolades: [], evidence: [
    row('H', 'CONTRACT_HISTORY', history), row('S', 'SERVICE_HISTORY', service),
    row('AVG', 'ESTIMATED_AVERAGE', { season: cs, amount: o.average ?? 30_000_000 }, 'LEAGUE', null, cs),
    row('WIN', 'EXTENSION_WINDOWS', { offseasonStartAt: `${cs}-07-01T04:00:00.000Z`, regularSeasonStartAt: `${cs}-10-20T23:00:00.000Z`, rookieExtensionOpenAt: `${cs}-07-01T16:01:00.000Z`, rookieExtensionCloseAt: `${cs}-10-19T22:00:00.000Z`, lastCompletedRegularSeason: cs - 1, calendarVersion: 'fixture:calendar' }, 'LEAGUE', null, cs),
    ...(o.minimum === false ? [] : [row('MIN', 'MINIMUM_SALARY', { contractFirstSeason: cs - 2, payableSeason: cs + 1, contractYear: 4, yos: 5, amount: 2_000_000, scaleRef: 'fixture:minimum' }, c.playerId, c.contractId, cs + 1)]),
  ] as any });
  // Operator registration at the actual initial noon (existing internal mechanism); only the day loop advances it.
  if (o.register !== false) save.sqlite.transaction(() => registerExtensionBaselineInTransaction(save, c.contractId, { teamId: team, clock })).immediate();
  return { c, cs, clock };
}

describe('J3 bounded schedule (pure, GAME policy)', () => {
  it('labels the provisional model and bounds a 30-team year to <=116 evaluations with max two teams/day', () => {
    expect(CPU_EXTENSION_GENERATION_MODEL).toBe('GAME_CPU_VETERAN_EXTENSION_GENERATION_V1');
    expect(CPU_EXTENSION_GENERATION_LABEL).toBe('GAME_CPU_VETERAN_EXTENSION_GENERATION_V1 (PROVISIONAL, needs user review)');
    expect(CPU_EXTENSION_POLICY).toMatchObject({ candidatesPerTeam: 2, maxTeamsPerDay: 2, offerFactor: { min: 0.95, max: 1.05 } });
    const ids = Array.from({ length: 30 }, (_, i) => `T${String(i).padStart(2, '0')}`);
    let slots = 0;
    const perWindow = new Map<string, number>();
    for (let d = '2027-01-01'; d <= '2027-12-31'; d = addDays(d, 1)) {
      const s = cpuExtensionSchedule(ids, d, 'T05');
      expect(s.teams.length).toBeLessThanOrEqual(2);
      if (!s.scheduled) { expect(s.teams).toEqual([]); continue; }
      expect(['02', '08']).toContain(d.slice(5, 7));
      expect(Number(d.slice(8))).toBeLessThanOrEqual(28);
      slots += s.teams.length;
      for (const t of s.teams) perWindow.set(`${s.windowId}:${t}`, (perWindow.get(`${s.windowId}:${t}`) ?? 0) + 1);
    }
    expect(slots).toBe(58);
    expect(slots * CPU_EXTENSION_POLICY.candidatesPerTeam).toBeLessThanOrEqual(116);
    expect([...perWindow.values()].every(v => v === 1)).toBe(true);
    expect(cpuExtensionSchedule(ids, '2027-03-01', 'T05').scheduled).toBe(false);
    expect(cpuExtensionSchedule(ids, '2028-02-29', 'T05').scheduled).toBe(false);
  });
  it('managed-team exclusion never shifts other teams, and overflow beyond the capped slots is reported', () => {
    const ids = Array.from({ length: 30 }, (_, i) => `T${String(i).padStart(2, '0')}`);
    expect(cpuExtensionSchedule(ids, '2027-02-01', null).teams).toEqual(['T00', 'T28']);
    expect(cpuExtensionSchedule(ids, '2027-02-01', 'T00').teams).toEqual(['T28']);
    expect(cpuExtensionSchedule(ids, '2027-02-03', 'T00').teams).toEqual(['T02']);
    const big = Array.from({ length: 60 }, (_, i) => `X${String(i).padStart(2, '0')}`);
    const s = cpuExtensionSchedule(big, '2027-08-01', null);
    expect(s.teams).toEqual(['X00', 'X28']);
    expect(s.overflow).toEqual(['X56', 'X57', 'X58', 'X59']);
  });
});

describe('J3 imported all-missing authority: bounded explicit NO_OFFER receipts', () => {
  it('a scheduled day writes <=2 NO_OFFER rows per assigned CPU team, no evidence/offers/market/fingerprint', () => {
    const save = leagueSave();
    const ids = teamIds(save);
    const before = { evidence: n(save, 'cba_evidence'), fp: extensionFingerprintCount() };
    const r = gen(save, '2027-02-01');
    expect(r).toMatchObject({ scheduled: true, windowId: '2027-02', teams: [ids[0], ids[28]], marketModelBuilds: 0 });
    expect(r.candidates.length).toBeGreaterThan(0);
    expect(r.candidates.length).toBeLessThanOrEqual(4);
    for (const t of r.teams) expect(r.candidates.filter(c => c.teamId === t).length).toBeLessThanOrEqual(2);
    // The cheap selector itself is capped (real rosters have more than two qualifying contracts).
    expect(Math.max(...ids.map(t => selectCpuExtensionCandidates(save, t, extensionClock('2027-02-01')).length))).toBe(2);
    expect(r.candidates.every(c => c.outcome === 'NO_OFFER' && c.reasons[0] === 'CPU_EXTENSION_HISTORY_UNAVAILABLE')).toBe(true);
    const rows = genRows(save);
    expect(rows).toHaveLength(r.candidates.length);
    for (const row of rows) {
      expect(row).toMatchObject({ decision: 'NO_OFFER', offer_id: null, decision_date: '2027-02-01', model_version: CPU_EXTENSION_GENERATION_MODEL });
      expect(JSON.parse(row.draw).data).toEqual({ phase: 'CPU_GENERATION', sampled: false });
      const inputs = JSON.parse(row.willingness_inputs).data;
      expect(inputs).toMatchObject({ phase: 'CPU_GENERATION', model: CPU_EXTENSION_GENERATION_LABEL, windowId: '2027-02' });
      expect(JSON.stringify(inputs)).not.toMatch(/demand|threshold/i);
      expect(JSON.parse(row.seed_key)).toEqual([41, 'cpu-veteran-extension-generation', CPU_EXTENSION_GENERATION_MODEL, 2026, '2027-02', row.team_id, row.player_id, row.contract_id]);
    }
    expect(offers(save)).toEqual([]);
    expect(n(save, 'cba_evidence')).toBe(before.evidence);
    expect(n(save, 'extension_decision WHERE model_version=?', EXTENSION_WILLINGNESS_MODEL)).toBe(0);
    expect(extensionFingerprintCount()).toBe(before.fp);
    expect(settings(save).extensionContinuityV1).toBeUndefined();
    expect(readNamespace(save, 'cpuExtensionGenerationV1')).toMatchObject({ version: 1, model: CPU_EXTENSION_GENERATION_MODEL, date: '2027-02-01' });
  });
  it('unscheduled dates and managed-only slots read/write nothing', () => {
    const save = leagueSave({ userTeamId: 'BOS' });
    const c0 = changes(save);
    expect(gen(save, '2027-03-01')).toMatchObject({ scheduled: false, candidates: [] });
    expect(gen(save, '2027-08-29')).toMatchObject({ scheduled: false, candidates: [] });
    // BOS is ordinal 2 (Feb 3) and managed: nothing to do, nothing written, no settings churn.
    expect(gen(save, '2027-02-03')).toMatchObject({ scheduled: true, teams: [], candidates: [] });
    expect(changes(save)).toBe(c0);
    expect(readNamespace(save, 'cpuExtensionGenerationV1')).toBeUndefined();
    expect(gen(save, '2027-02-04', { allowOffers: false })).toMatchObject({ candidates: [] });
    expect(changes(save)).toBe(c0);
  });
  it('same-day repeat and reopen return frozen results; ownership/evidence changes never reroll or add rows', () => {
    const path = tempPath();
    let save = leagueSave({ path });
    const first = gen(save, '2027-02-01');
    const rows = genRows(save), c0 = changes(save);
    const again = gen(save, '2027-02-01');
    expect(again.candidates.map(({ replayed, ...c }) => c)).toEqual(first.candidates.map(({ replayed, ...c }) => c));
    expect(again.candidates.every(c => c.replayed)).toBe(true);
    expect(changes(save)).toBe(c0);
    // Evidence appears and a frozen candidate is traded away: still the same receipts, no new selection.
    const moved = first.candidates[0]!;
    save.sqlite.prepare('UPDATE contract SET team_id=? WHERE id=?').run(first.teams[1], moved.contractId);
    expect(gen(save, '2027-02-01').candidates.map(c => [c.contractId, c.outcome])).toEqual(first.candidates.map(c => [c.contractId, c.outcome]));
    expect(genRows(save)).toEqual(rows);
    save.close();
    save = track(openSaveDb(path));
    // Summary cache missing: durable receipts alone reconstruct the frozen candidates.
    save.sqlite.prepare("DELETE FROM save_namespace WHERE key='cpuExtensionGenerationV1'").run();
    expect(gen(save, '2027-02-01').candidates.map(c => [c.teamId, c.contractId, c.outcome])).toEqual(first.candidates.map(c => [c.teamId, c.contractId, c.outcome]));
    expect(genRows(save)).toEqual(rows);
  });
  it('generation NO_OFFER never occupies the response willingness epoch', () => {
    const save = leagueSave();
    const r = gen(save, '2027-02-01'), c = r.candidates[0]!;
    const row = genRows(save).find(x => x.contract_id === c.contractId)!;
    expect(row.id).not.toBe(extensionDecisionId(c.playerId, c.contractId, '2027-02-01'));
    // The response model's unique epoch for the same player/contract/date is still free.
    save.sqlite.prepare("INSERT INTO extension_decision(id,player_id,team_id,contract_id,decision_date,model_version,seed_key,input_hash,willingness_inputs,draw,decision,offer_id,response_reasons) VALUES(?,?,?,?,?,?,'k','h','{}','{}','REJECT',NULL,'[]')")
      .run(extensionDecisionId(c.playerId, c.contractId, '2027-02-01'), c.playerId, c.teamId, c.contractId, '2027-02-01', EXTENSION_WILLINGNESS_MODEL);
    expect(n(save, 'extension_decision WHERE player_id=? AND contract_id=? AND decision_date=?', c.playerId, c.contractId, '2027-02-01')).toBe(2);
  });
  it('the generator never depends on private willingness, decisions, FA asks or the public fingerprint', () => {
    const source = readFileSync(join(__dirname, 'cpuExtensions.ts'), 'utf8');
    expect(source).not.toMatch(/extensionDecisions|evaluateExtensionWillingness|decideExtensionOfferInTransaction|askingSalary|previewExtension|readExtensions|respondToExtensionOffers/);
    expect(source).toMatch(/PROVISIONAL, needs user review/);
  });
});

describe('J1 shared internal submission', () => {
  it('refuses outside a transaction, refuses managed/foreign authority mixups and malformed terms', () => {
    const save = leagueSave();
    const team = teamIds(save)[2]!, { c, cs, clock } = sourced(save, team, '2027-02-03');
    const input = { terms: { playerId: c.playerId, contractId: c.contractId, firstSeason: cs + 1, salaries: [6_000_000, 6_000_000] }, idempotencyKey: 'cpu-ext-v1:test', actor: { teamId: team, clock }, authority: { kind: 'CPU_SIMULATION' as const, generationReceiptId: 'receipt-1' } };
    expect(() => submitExtensionOfferInTransaction(save, input)).toThrow(/transaction/);
    const tx = (fn: () => unknown) => save.sqlite.transaction(fn).immediate();
    expect(() => tx(() => submitExtensionOfferInTransaction(save, { ...input, actor: { teamId: 'CHI', clock } }))).toThrow(/managed/i);
    expect(() => tx(() => submitExtensionOfferInTransaction(save, { ...input, authority: { kind: 'MANAGED', expectedVersion: 'a'.repeat(64) } }))).toThrow(/managed/i);
    expect(() => tx(() => submitExtensionOfferInTransaction(save, { ...input, terms: { ...input.terms, salaries: [1.5] } }))).toThrow(/Malformed/);
    expect(() => tx(() => submitExtensionOfferInTransaction(save, { ...input, terms: { ...input.terms, consent: true } as any }))).toThrow(/Malformed/);
    expect(() => tx(() => submitExtensionOfferInTransaction(save, { ...input, idempotencyKey: '' }))).toThrow(/idempotencyKey/);
    expect(offers(save)).toEqual([]);
  });
  it('CPU submission persists PENDING without fingerprint/payroll effects; exact retry survives world changes', () => {
    const save = leagueSave();
    const team = teamIds(save)[2]!, { c, cs, clock } = sourced(save, team, '2027-02-03');
    const input = { terms: { playerId: c.playerId, contractId: c.contractId, firstSeason: cs + 1, salaries: [6_000_000, 6_000_000] }, idempotencyKey: 'cpu-ext-v1:test', actor: { teamId: team, clock }, authority: { kind: 'CPU_SIMULATION' as const, generationReceiptId: 'receipt-1' } };
    const fp = extensionFingerprintCount(), user = meta(save).userTeamId;
    const payroll = new SaveReader(save).teamContracts(team).find(k => k.id === c.contractId)!.years;
    const r = save.sqlite.transaction(() => submitExtensionOfferInTransaction(save, input)).immediate();
    expect(r.applied).toBe(true);
    expect(r.offer).toMatchObject({ status: 'PENDING', teamId: team, modelVersion: 'PENDING_VETERAN_OFFER_V1', createdAt: clock.evidenceAsOf });
    expect(r.offer.stateVersion).toMatch(/^cpu-local-v1:[a-f0-9]{64}$/);
    expect((r.offer.validationSnapshot!.data as any).authority).toEqual({ kind: 'CPU_SIMULATION', generationReceiptId: 'receipt-1' });
    expect(extensionFingerprintCount()).toBe(fp);
    expect(meta(save).userTeamId).toBe(user);
    expect(new SaveReader(save).teamContracts(team).find(k => k.id === c.contractId)!.years).toEqual(payroll);
    save.sqlite.prepare('UPDATE player SET retired_season=2000 WHERE person_id=?').run(c.playerId);
    expect(save.sqlite.transaction(() => submitExtensionOfferInTransaction(save, input)).immediate()).toEqual({ applied: false, offer: r.offer });
    expect(() => save.sqlite.transaction(() => submitExtensionOfferInTransaction(save, { ...input, terms: { ...input.terms, salaries: [7_000_000, 7_000_000] } })).immediate()).toThrow(/different extension terms/);
  });
  it('verified checkpoint reuse: missing is null; stale and foreign heads fail closed and are never repaired', () => {
    const save = leagueSave();
    const team = teamIds(save)[2]!, { c, clock } = sourced(save, team, '2027-02-03');
    const tx = <T>(fn: () => T) => save.sqlite.transaction(fn).immediate();
    expect(() => verifiedExtensionCheckpointAt(save, c.contractId, { teamId: team, clock })).toThrow(/transaction/);
    expect(tx(() => verifiedExtensionCheckpointAt(save, c.contractId, { teamId: team, clock }))).toMatchObject({ contractId: c.contractId, through: clock.evidenceAsOf, state: 'TRACKED' });
    expect(tx(() => verifiedExtensionCheckpointAt(save, 'no-such-contract', { teamId: team, clock }))).toBeNull();
    const before = settings(save).extensionContinuityV1;
    expect(() => tx(() => verifiedExtensionCheckpointAt(save, c.contractId, { teamId: team, clock: extensionClock(addDays(clock.executedOnET, 1)) }))).toThrow(/EXTENSION_CONTINUITY|covers|noon/i);
    expect(() => tx(() => verifiedExtensionCheckpointAt(save, c.contractId, { teamId: 'CHI', clock }))).toThrow(/actor/);
    expect(settings(save).extensionContinuityV1).toEqual(before);
  });
});

describe('J2/J4 positive SYNTHETIC sourced candidate through the real season loop', () => {
  // Outcomes come from the response's independent willingness seed (save seed), never from the generator reading it.
  it.skip.each([[41, 'REJECTED'], [5, 'ACCEPTED']] as const)('week advance (seed %i): generates at the assigned processed day while saveMeta lags, then the real next noon responds %s', (seed, outcome) => {
    const save = leagueSave({ seed });
    const ids = teamIds(save), team = ids[2]!;
    const { c, cs } = sourced(save, team, '2027-02-03');
    const fp = extensionFingerprintCount();
    const r = advance(save, 'week');
    expect(r.daysAdvanced).toBe(7);
    const [offer, ...rest] = offers(save);
    expect(rest).toEqual([]);
    expect(offer).toMatchObject({ team_id: team, contract_id: c.contractId, created_at: extensionClock('2027-02-03').evidenceAsOf, respond_on: extensionClock('2027-02-04').evidenceAsOf });
    expect(offer!.idempotency_key).toMatch(/^cpu-ext-v1:2027-02-03:[a-f0-9]+$/);
    expect(offer!.status).toBe(outcome);
    expect(n(save, 'contract_extension WHERE offer_id=?', offer!.id)).toBe(outcome === 'ACCEPTED' ? 1 : 0);
    expect(n(save, "transaction_ledger WHERE type='EXTEND' AND team_id=?", team)).toBe(outcome === 'ACCEPTED' ? 1 : 0);
    const salaries = JSON.parse(offer!.proposal).data.years.map((y: any) => y.baseSalary);
    expect(salaries).toHaveLength(2);
    expect(new Set(salaries).size).toBe(1);
    expect(JSON.parse(offer!.proposal).data.firstSeason).toBe(cs + 1);
    // The response owns ACCEPT/REJECT under the willingness model; generation wrote no NO_OFFER for it.
    const decision = save.sqlite.prepare('SELECT * FROM extension_decision WHERE offer_id=?').get(offer!.id) as Record<string, any>;
    expect(decision).toMatchObject({ model_version: EXTENSION_WILLINGNESS_MODEL, decision_date: '2027-02-04' });
    expect(decision.decision).toBe(salaries[0] >= JSON.parse(decision.draw).data.threshold ? 'ACCEPT' : 'REJECT');
    expect(genRows(save).filter(x => x.contract_id === c.contractId)).toEqual([]);
    // Market pricing within the declared public factor range.
    const summary = readNamespace(save, 'cpuExtensionGenerationV1') as any;
    expect(summary.date).not.toBe('2027-02-03'); // later scheduled days replace the bounded summary
    expect(extensionFingerprintCount()).toBe(fp);
    // Other teams scheduled during the week got bounded NO_OFFER receipts only.
    const days = new Set(genRows(save).map(x => x.decision_date));
    expect([...days].every(d => d >= '2027-02-01' && d <= '2027-02-07')).toBe(true);
    expect(genRows(save).length).toBeLessThanOrEqual(7 * 2 * 2);
  });
  it('day-by-day: PENDING only at submit (no payroll effect), public price in range, then REJECT when capped below demand', () => {
    const save = leagueSave();
    const team = teamIds(save)[2]!;
    // Fictional low prior salary/estimated average: the exact 140% ceiling (4.2M) caps the public price.
    const { c, cs } = sourced(save, team, '2027-02-03', { average: 1_000_000, prior: 3_000_000 });
    const payroll = () => new SaveReader(save).teamContracts(team).find(k => k.id === c.contractId)!.years.filter(y => y.season <= cs);
    const before = payroll();
    advance(save, 'day'); advance(save, 'day');
    expect(offers(save)).toEqual([]);
    expect(meta(save).currentDate).toBe('2027-02-03');
    // Start-of-day generation for the reached (not yet processed) date: PENDING only, no payroll/book effect.
    gen(save, '2027-02-03');
    const [offer] = offers(save);
    expect(offer).toMatchObject({ status: 'PENDING', team_id: team });
    expect(payroll()).toEqual(before);
    expect(n(save, 'extension_decision WHERE model_version=?', EXTENSION_WILLINGNESS_MODEL)).toBe(0);
    const summary = readNamespace(save, 'cpuExtensionGenerationV1') as any;
    const entry = summary.teams[team].candidates.find((x: any) => x.contractId === c.contractId);
    expect(entry).toMatchObject({ outcome: 'OFFERED', offerId: offer!.id });
    expect(entry.factor).toBeGreaterThanOrEqual(0.95);
    expect(entry.factor).toBeLessThanOrEqual(1.05);
    expect(entry.salary).toBe(4_200_000);
    expect(entry.salary).toBeLessThanOrEqual(entry.target);
    // The real loop processes 2027-02-03: its generation replays the frozen receipt (no duplicate), then the
    // existing next-noon response rejects the ceiling-capped price.
    advance(save, 'day');
    expect(offers(save)).toHaveLength(1);
    const decided = offers(save)[0]!;
    const threshold = JSON.parse((save.sqlite.prepare('SELECT draw FROM extension_decision WHERE offer_id=?').get(decided.id) as { draw: string }).draw).data.threshold;
    expect(threshold).toBeGreaterThan(4_200_000);
    expect(decided.status).toBe('REJECTED');
    expect(n(save, 'contract_extension')).toBe(0);
  });
  it('a missing cited minimum is UNAVAILABLE NO_OFFER before pricing', () => {
    const save = leagueSave({ startDate: '2027-02-03' });
    const team = teamIds(save)[2]!;
    const { c } = sourced(save, team, '2027-02-03', { minimum: false, register: false });
    const r = gen(save, '2027-02-03');
    const mine = r.candidates.find(x => x.contractId === c.contractId)!;
    expect(mine).toMatchObject({ outcome: 'NO_OFFER' });
    expect(mine.reasons).toContain('CPU_EXTENSION_MINIMUM_UNAVAILABLE');
    expect(r.marketModelBuilds).toBe(0);
    expect(offers(save)).toEqual([]);
  });
});

describe('J4 failure injection and the real offseason hook', () => {
  it.each([
    ['NO_OFFER insert abort', "CREATE TRIGGER inj BEFORE INSERT ON extension_decision WHEN NEW.model_version='GAME_CPU_VETERAN_EXTENSION_GENERATION_V1' BEGIN SELECT RAISE(ABORT,'injected no-offer failure'); END;", /injected no-offer failure/],
    ['NO_OFFER transaction rollback', "CREATE TRIGGER inj BEFORE INSERT ON extension_decision WHEN NEW.model_version='GAME_CPU_VETERAN_EXTENSION_GENERATION_V1' BEGIN SELECT RAISE(ROLLBACK,'injected no-offer rollback'); END;", /injected no-offer rollback/],
    ['summary settings write', "CREATE TRIGGER inj BEFORE INSERT ON save_namespace WHEN NEW.key = 'cpuExtensionGenerationV1' BEGIN SELECT RAISE(ABORT,'injected summary failure'); END;", /injected summary failure/],
  ] as const)('%s aborts the whole processed day with no partial effects', (_name, trigger, message) => {
    const path = tempPath();
    const save = leagueSave({ path });
    const snap = (s: SaveHandle) => ({ date: meta(s).currentDate, finals: n(s, "game WHERE status='FINAL'"), gen: genRows(s).length, offers: offers(s).length, settings: readNamespace(s, 'cpuExtensionGenerationV1') ?? null });
    const before = snap(save);
    save.sqlite.exec(trigger);
    expect(() => advance(save, 'day')).toThrow(message);
    expect(save.sqlite.inTransaction).toBe(false);
    expect(snap(track(openSaveDb(path)))).toEqual(before);
  });
  it('a positive offer insert failure rolls back offer, baseline/continuity and receipts together', () => {
    const path = tempPath();
    const save = leagueSave({ path, startDate: '2027-02-03' });
    const team = teamIds(save)[2]!;
    sourced(save, team, '2027-02-03', { register: false });
    const snap = (s: SaveHandle) => ({ date: meta(s).currentDate, gen: genRows(s).length, offers: offers(s).length, settings: settings(s), evidence: n(s, 'cba_evidence') });
    const before = snap(save);
    save.sqlite.exec("CREATE TRIGGER inj BEFORE INSERT ON extension_offer BEGIN SELECT RAISE(ABORT,'injected offer failure'); END;");
    expect(() => advance(save, 'day')).toThrow(/injected offer failure/);
    expect(snap(track(openSaveDb(path)))).toEqual(before);
  });
  it('fresh registration at the actual saved first noon creates the offer through the real loop', () => {
    const save = leagueSave({ startDate: '2027-02-03' });
    const team = teamIds(save)[2]!;
    const { c } = sourced(save, team, '2027-02-03', { register: false });
    expect(settings(save).extensionContinuityV1).toBeUndefined();
    advance(save, 'day');
    expect(offers(save)).toMatchObject([{ contract_id: c.contractId, created_at: extensionClock('2027-02-03').evidenceAsOf }]);
    expect(['ACCEPTED', 'REJECTED']).toContain(offers(save)[0]!.status);
    // Registered by the generating CPU team at the actual saved noon, then advanced only by the real boundary.
    expect(settings(save).extensionContinuityV1.checkpoints[c.contractId]).toMatchObject({ teamId: team, baselineHistoryId: 'H' });
  });
  it('the real offseason calendar generates at the start of an assigned August day (before world mutations)', () => {
    const save = leagueSave({ startDate: '2027-02-01' });
    save.db.update(saveMeta).set({ currentDate: '2027-07-31' }).run();
    save.db.insert(playoffSeries).values({ id: '2026-FINALS', season: 2026, round: 'FINALS', conference: null, highSeedTeamId: 'OKC', lowSeedTeamId: 'BOS', highSeed: 1, lowSeed: 1, bestOf: 7, format: '2-2-1-1-1', gameIds: [], highWins: 4, lowWins: 2, winnerTeamId: 'OKC' }).run();
    save.db.update(season).set({ phase: 'POST_FINALS_PRE_DRAFT' }).where(eq(season.season, 2026)).run();
    const draftDone = (_s: SaveHandle, y: number) => ({ year: y, complete: true, unresolvedPickIds: [] });
    expect(advanceOffseason(save, draftDone, 'day')).toMatchObject({ daysAdvanced: 1 });
    const rows = genRows(save);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every(r => r.decision_date === '2027-08-01')).toBe(true);
    const ids = teamIds(save);
    expect([...new Set(rows.map(r => r.team_id))].every(t => t === ids[0] || t === ids[28])).toBe(true);
    expect(JSON.parse(rows[0]!.seed_key)[3]).toBe(2027);
  });
});
