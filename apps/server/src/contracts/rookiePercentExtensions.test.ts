import { syntheticExtensionLeague, seededWindowPredecessor } from './syntheticExtensionLeague.fixture.js';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { addDays } from '@nba/core';
import { buildLeagueCalendar } from '@nba/cba';
import { contractYear, leagueFinancials, openSaveDb, saveMeta, season, type EvidenceContractYear, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { createSaveFromLeague } from '../save/newSave.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { cleanup, financialsRowFor, tempPath, track } from '../draft/testFixture.js';
import { advance } from '../season/loop.js';
import { SaveReader } from '../save/readModel.js';
import { parseDesignatedPercentExtensionAgreement, parseExtensionAgreement, parseFixedExtensionAgreement, readAcceptedCommitments } from '../save/extensionCommitments.js';
import { seasonFinancials } from '../save/financials.js';
import { teamSigningState } from '../offseason/freeAgency.js';
import { expiringContracts } from '../offseason/qualifyingOffers.js';
import { finalizeSeasonAwardsInTransaction } from '../awards/seasonAwards.js';
import { inspect } from '../transactions/tradeService.js';
import { extensionClock } from './extensionClock.js';
import { importTrustedExtensionEvidence, readEffectiveExtensionEvidence } from './extensionEvidence.js';
import { registerExtensionRoutes } from './extensionRoutes.js';
import { submitExtensionOffer } from './extensionOfferService.js';
import { inspectVeteranExtensionAt, previewExtension, readExtensions } from './extensionReadService.js';
import { EXTENSION_WILLINGNESS_PERCENT_MODEL } from './extensionDecisions.js';
import { reconcileAcceptedExtensionsInTransaction } from './extensionSettlement.js';

afterEach(cleanup);
const league = syntheticExtensionLeague(JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')));
const S4 = 2026, CAL26 = buildLeagueCalendar(S4);
// Uneven ratios and an uneven locked cap make floor/round mutants and forecast-vs-actual differences visible.
const RATIOS = [10000, 10800, 11550, 12300, 13050];
const LOCKED_CAP = 171_234_567;
const CAP27 = financialsRowFor(2027, []).cap;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const sched = (first: number, ratios = RATIOS) => ratios.map(r => Math.floor(first * r / 10000));
const ry = (season: number): EvidenceContractYear => ({ season, baseSalary: 5_000_000, capHit: 5_000_000, taxHit: 5_000_000, guaranteeType: 'FULL', guaranteeAmount: 5_000_000, optionType: season >= 2025 ? 'ROOKIE_TEAM_OPTION' : 'NONE', optionExercised: season >= 2025 ? true : null, likelyBonus: 0, unlikelyBonus: 0 });
type Line = { pts: number; fgm: number; fga: number; ftm: number; fta: number; orb: number; drb: number; ast: number; stl: number; blk: number; tov: number; pf: number; against: number };
const BASE: Line = { pts: 10, fgm: 4, fga: 9, ftm: 2, fta: 2, orb: 1, drb: 4, ast: 3, stl: 1, blk: 0, tov: 1, pf: 2, against: 50 };
const BIG: Line = { pts: 40, fgm: 15, fga: 25, ftm: 10, fta: 10, orb: 2, drb: 10, ast: 10, stl: 3, blk: 3, tov: 1, pf: 1, against: 30 };
const LOW: Line = { pts: 1, fgm: 0, fga: 1, ftm: 1, fta: 1, orb: 0, drb: 0, ast: 0, stl: 0, blk: 0, tov: 4, pf: 4, against: 100 };

/** TEST-ONLY: the rookie's fourth (2026) regular season, 70 FINAL CHI-BOS games, finalized by the REAL 1C1 award run. */
function fourthSeasonAwards(save: SaveHandle, playerId: string, role: 'winner' | 'loser') {
  save.sqlite.prepare("DELETE FROM game WHERE season=? AND status<>'FINAL'").run(S4);
  const game = save.sqlite.prepare(`INSERT INTO game(id,season,season_type,date,home_team_id,away_team_id,neutral_site,status,is_playoffs,is_cup_game,home_score,away_score,user_involved) VALUES (?,?,'REGULAR_SEASON',?,'CHI','BOS',0,'FINAL',0,0,110,100,0)`);
  for (let i = 1; i <= 70; i++) game.run(`rk26-${i}`, S4, addDays(CAL26.keyDates.regularSeasonStart, i - 1));
  const log = save.sqlite.prepare(`INSERT INTO player_game_log(game_id,player_id,season,team_id,opponent_id,is_home,started,role,seconds_played_ds,dnp_reason,pts,fgm,fga,fg3m,fg3a,ftm,fta,orb,drb,ast,stl,blk,tov,pf,plus_minus,on_court_team_poss,on_court_opp_poss,on_court_pts_for,on_court_pts_against,fouled_out,injured_in_game,game_score)
    VALUES (?,?,?,'CHI','BOS',1,1,'STARTER',15000,NULL,?,?,?,0,0,?,?,?,?,?,?,?,?,?,0,50,50,?,?,0,0,?)`);
  const people: [string, Line][] = [[role === 'winner' ? playerId : 'rk-top', BIG], ...Array.from({ length: 15 }, (_, i) => [`rk-fill-${i}`, BASE] as [string, Line]), [role === 'winner' ? 'rk-low' : playerId, LOW]];
  for (const [id, l] of people) {
    save.sqlite.prepare(`INSERT OR IGNORE INTO person(id,first_name,last_name,nationality,kind) VALUES (?,'Test',?,'[]','PLAYER')`).run(id, id);
    save.sqlite.prepare(`INSERT OR IGNORE INTO player(person_id,positions,yos,no_trade_clause,injury_status) VALUES (?,'["SF"]',4,0,'HEALTHY')`).run(id);
    const gs = l.pts + 0.4 * l.fgm - 0.7 * l.fga - 0.4 * (l.fta - l.ftm) + 0.7 * l.orb + 0.3 * l.drb + l.stl + 0.7 * l.ast + 0.7 * l.blk - 0.4 * l.pf - l.tov;
    for (let i = 1; i <= 70; i++) log.run(`rk26-${i}`, id, S4, l.pts, l.fgm, l.fga, l.ftm, l.fta, l.orb, l.drb, l.ast, l.stl, l.blk, l.tov, l.pf, l.pts * 5, l.against, gs);
  }
  expect(save.sqlite.transaction(() => finalizeSeasonAwardsInTransaction(save, S4, { processedDate: CAL26.keyDates.regularSeasonEnd }))()).toMatchObject({ outcome: 'RECOGNIZED' });
}

interface WorldOpts { path?: string; date?: string; coverage?: number[] | null; type?: 'ROOKIE_SCALE' | 'STANDARD' }
function world(opts: WorldOpts = {}) {
  const save = track(createSaveFromLeague(opts.path ?? ':memory:', league, { name: 'rookie percent', saveSeed: 41, userTeamId: 'CHI' }));
  const today = opts.date ?? '2026-10-15';
  // Created before the 2026 opener: the fourth season is fully recognized (R4) and U2-simulated in this save.
  save.db.update(saveMeta).set({ currentDate: today, createdAt: '2026-09-01' }).run();
  const c = save.sqlite.prepare(`SELECT c.id,c.player_id FROM contract c JOIN roster_slot r ON r.player_id=c.player_id WHERE c.team_id='CHI' AND c.terminated_date IS NULL AND r.slot_type='STANDARD' ORDER BY c.id LIMIT 1`).get() as { id: string; player_id: string };
  const type = opts.type ?? 'ROOKIE_SCALE';
  save.sqlite.prepare("UPDATE contract SET type=?,mechanism=?,signed_date='2023-07-10',start_season=2023,is_designated=0,conditional_max_clause=0,over38_adjust=0,offer_sheet_arenas_averaging=0,trade_kicker_pct=NULL WHERE id=?").run(type, type === 'ROOKIE_SCALE' ? 'ROOKIE_EXCEPTION' : 'CAP_ROOM', c.id);
  save.sqlite.prepare('UPDATE player SET yos=3,trade_eligible_date=NULL WHERE person_id=?').run(c.player_id);
  save.sqlite.prepare("UPDATE owner SET spending_authority='NO_LIMIT',budget_tolerance=1000000000 WHERE team_id='CHI'").run();
  save.db.delete(contractYear).where(eq(contractYear.contractId, c.id)).run();
  const yr = (s: number) => type === 'ROOKIE_SCALE' ? ry(s) : { ...ry(s), optionType: 'NONE' as const, optionExercised: null };
  for (const y of [2023, 2024, 2025, 2026]) save.db.insert(contractYear).values({ id: `rk-y-${y}`, contractId: c.id, teamId: 'CHI', ...yr(y), isReimbursedMin: false }).run();
  const m = save.db.select().from(saveMeta).get()!, settings = m.settings as any;
  const financials: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(settings.offseason?.financials ?? {})) if (Number(k) <= 2026) financials[k] = v;
  // Only the franchise next-season (2027) anchor is saved; 2028+ books come from the U7 horizon.
  financials['2027'] = { ...financialsRowFor(2027, []), isProjection: true };
  save.db.update(saveMeta).set({ settings: { ...settings, offseason: { ...settings.offseason, financials } } }).run();
  const clock = extensionClock(today), through = clock.evidenceAsOf;
  const optionResolution = type === 'ROOKIE_SCALE' ? { kind: 'EXERCISED', season: 2026, decidedAt: '2025-10-01T16:01:00.000Z', ref: 'fixture:option' } : { kind: 'NO_OPTION' };
  const history = { playerId: c.player_id, teamId: 'CHI', originalExecutedOn: '2023-07-10', originalTermSeasons: [2023, 2024, 2025, 2026], latestExtension: null, latestRenegotiation: null, etoExercised: false, optionResolution, firstContractTeamId: 'CHI', firstContractSeason: 2023, movements: [], completionBird: 'FULL_BIRD', isCurrentUnterminatedContract: true, priorSeasonOpeners: [], coverage: { firstSeason: 2023, through, originalTerm: true, latestExtendedTerm: true, movements: true, renegotiations: true, options: true }, termYears: [2023, 2024, 2025, 2026].map(yr) };
  const service = { playerId: c.player_id, yosAtSigning: 3, yosAtExtensionStart: 4, completionBird: 'FULL_BIRD', firstSeason: 2023, through, creditPolicyRef: 'fixture:rookie-service' };
  const row = (id: string, kind: string, payload: unknown, subjectId = c.player_id, contractId: string | null = c.id, season: number | null = null) => ({ id, kind, payload, subjectId, contractId, season, effectiveAt: through, supersedesId: seededWindowPredecessor(save,kind,season), status: 'KNOWN', reason: null });
  const coverage = opts.coverage === undefined ? [2024, 2025] : opts.coverage;
  const content = 'SYNTHETIC TEST rookie original term, exercised option and prior award coverage, not actual League history';
  importTrustedExtensionEvidence(save, { version: 1, source: { ref: 'fixture:rookie-percent', content, digest: sha(content) }, recordedAt: through, accolades: [], evidence: [
    row('RH', 'CONTRACT_HISTORY', history), row('RS', 'SERVICE_HISTORY', service),
    row('RA', 'ESTIMATED_AVERAGE', { season: 2026, amount: 10_000_000 }, 'LEAGUE', null, 2026),
    row('RW', 'EXTENSION_WINDOWS', { offseasonStartAt: '2026-07-01T04:00:00.000Z', regularSeasonStartAt: '2026-10-20T23:00:00.000Z', rookieExtensionOpenAt: '2026-07-06T16:01:00.000Z', rookieExtensionCloseAt: '2026-10-19T22:00:00.000Z', lastCompletedRegularSeason: 2025, calendarVersion: 'fixture:rookie-windows' }, 'LEAGUE', null, 2026),
    row('RM', 'MINIMUM_SALARY', { contractFirstSeason: 2023, payableSeason: 2027, contractYear: 5, yos: 4, amount: 2_000_000, scaleRef: 'fixture:2023-matrix' }, c.player_id, c.id, 2027),
    ...(coverage === null ? [] : [row('RCOV', 'AWARD_HISTORY_COVERAGE', { playerId: c.player_id, completeSeasons: coverage }, c.player_id, null)]),
  ] } as any);
  const terms = (over: Record<string, unknown> = {}) => ({ playerId: c.player_id, contractId: c.id, expectedVersion: readExtensions(save).stateVersion, firstSeason: 2027, clause: { kind: 'CAP_PERCENT_ROOKIE', higherBasisPoints: 3000 }, relativeBasisPoints: RATIOS, ...over });
  return { save, c, clock, tomorrow: extensionClock(addDays(today, 1)), terms };
}
function accepted(opts: WorldOpts = {}, over: Record<string, unknown> = {}) {
  const w = world(opts);
  const r = submitExtensionOffer(w.save, { ...w.terms(over), idempotencyKey: 'rookie-percent' });
  expect(r.offer).toMatchObject({ kind: 'ROOKIE', status: 'PENDING', modelVersion: 'PENDING_EXTENSION_OFFER_V2' });
  expect(advance(w.save, 'day').daysAdvanced).toBe(1);
  expect(w.save.sqlite.prepare('SELECT status FROM extension_offer').get()).toEqual({ status: 'ACCEPTED' });
  return w;
}
/** U1 rollover settlement: the locked 2027 cap differs from the acceptance forecast (CAP27). */
const settle = (save: SaveHandle, opts: { cap?: number; rollover?: boolean } = {}) => {
  const m = save.db.select().from(saveMeta).get()!, s = m.settings as any;
  save.db.update(saveMeta).set({ settings: { ...s, offseason: { ...s.offseason, financials: { ...s.offseason.financials, '2027': { ...s.offseason.financials['2027'], cap: opts.cap ?? LOCKED_CAP } } } } }).run();
  const locked = seasonFinancials(save, 2027);
  if (!locked.ok) throw new Error('fixture');
  return save.sqlite.transaction(() => reconcileAcceptedExtensionsInTransaction(save, 2027, { asOf: extensionClock('2027-10-04').evidenceAsOf, ...(opts.rollover === false ? {} : { rollover: { endingSeason: S4, lockedFinancials: locked } }) }))();
};
const futureRows = (save: SaveHandle, contractId: string) => save.sqlite.prepare('SELECT season,team_id,base_salary,cap_hit,tax_hit,guarantee_type,guarantee_amount,option_type FROM contract_year WHERE contract_id=? AND season>=2027 ORDER BY season').all(contractId) as Record<string, unknown>[];
const rowsFor = (first: number) => sched(first).map((s, i) => ({ season: 2027 + i, team_id: 'CHI', base_salary: s, cap_hit: s, tax_hit: s, guarantee_type: 'FULL', guarantee_amount: s, option_type: 'NONE' }));

describe('rookie higher-max percentage extension live path (1C4)', () => {
  it('public preview/submit -> next-noon ACCEPT -> provisional R9 books -> real 4th-season award -> reopen -> rollover settles 30% of the U1 cap', async () => {
    const path = tempPath(), w = world({ path }), { save, c } = w, app = Fastify();
    registerExtensionRoutes(app, save);
    try {
      const before = save.sqlite.serialize();
      const preview = (await app.inject({ method: 'POST', url: '/api/contracts/extensions/preview', payload: w.terms() })).json();
      expect(preview.blockers).toEqual([]); expect(preview.legal).toBe(true); expect(preview.kind).toBe('ROOKIE');
      expect(preview.validation.derived.startYearResolution).toMatchObject({ state: 'PENDING_OFFICIAL_START_YEAR', basis: { kind: 'ROOKIE_PERCENT', baseBasisPoints: 2500, higherBasisPoints: 3000 } });
      expect(preview.validation.derived.higherMaxAwardIds).toEqual([]);
      // R9: the higher branch x projected start cap, labelled provisional.
      expect(preview.forecast).toMatchObject({ provisional: true, firstYearSalary: Math.floor(CAP27 * 3000 / 10000), startFinancials: { kind: 'SAVED', targetSeason: 2027 } });
      expect(preview.forecast.schedule.map((y: EvidenceContractYear) => y.baseSalary)).toEqual(sched(Math.floor(CAP27 * 3000 / 10000)));
      expect(preview.books.map((b: any) => [b.season, b.financials?.kind])).toEqual([[2026, 'SAVED'], [2027, 'SAVED'], [2028, 'GAME_HORIZON'], [2029, 'GAME_HORIZON'], [2030, 'GAME_HORIZON'], [2031, 'GAME_HORIZON']]);
      expect(preview.books.every((b: any) => b.available && b.scheduleBasis === 'ACCEPTANCE_FORECAST_PROVISIONAL')).toBe(true);
      expect(save.sqlite.serialize()).toEqual(before);
      const r = await app.inject({ method: 'POST', url: '/api/contracts/extensions/offers', payload: { ...w.terms(), idempotencyKey: 'rookie-http' } });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().offer).toMatchObject({ kind: 'ROOKIE', modelVersion: 'PENDING_EXTENSION_OFFER_V2' });
      expect(JSON.parse(save.sqlite.prepare('SELECT proposal FROM extension_offer').pluck().get() as string).data.kind).toBe('ROOKIE_PERCENT_PROPOSAL');
      expect(advance(save, 'day').daysAdvanced).toBe(1);
      expect(save.sqlite.prepare('SELECT status FROM extension_offer').get()).toEqual({ status: 'ACCEPTED' });
      expect(save.sqlite.prepare('SELECT kind,resolution_state FROM contract_extension').get()).toEqual({ kind: 'ROOKIE', resolution_state: 'PENDING_START_YEAR' });
      expect(save.sqlite.prepare('SELECT * FROM contract_trade_restriction').all()).toEqual([]);
      expect(save.sqlite.prepare("SELECT salary_delta FROM transaction_ledger WHERE type='EXTEND'").all()).toEqual([{ salary_delta: 0 }]);
      expect(save.sqlite.prepare("SELECT count(*) n FROM inbox_message WHERE id LIKE 'extension-accepted:%'").get()).toEqual({ n: 1 });
      expect(futureRows(save, c.id)).toEqual([]);
      const read = readAcceptedCommitments(save, { contractId: c.id });
      expect(read.blockers).toEqual([]);
      const cm = read.commitments[0]!;
      expect(cm).toMatchObject({ scheduleBasis: 'ACCEPTANCE_FORECAST_PROVISIONAL', resolutionState: 'PENDING_START_YEAR' });
      expect(cm.agreement.data).toMatchObject({ kind: 'ROOKIE_SCALE_PERCENT', firstYearTerms: { kind: 'ROOKIE_PERCENT', baseBasisPoints: 2500, higherBasisPoints: 3000, qualification: 'ANY_HIGHER_MAX_CRITERION' } });
      expect('agreedYears' in cm.agreement.data).toBe(false);
      expect(cm.schedule.map(y => y.baseSalary)).toEqual(sched(Math.floor(CAP27 * 3000 / 10000)));
      const decision = save.sqlite.prepare('SELECT model_version,willingness_inputs FROM extension_decision').get() as { model_version: string; willingness_inputs: string };
      expect(decision.model_version).toBe(EXTENSION_WILLINGNESS_PERCENT_MODEL);
      expect(JSON.parse(decision.willingness_inputs).data.salaries).toEqual(sched(Math.floor(CAP27 * 3000 / 10000)));
      expect(new SaveReader(save).teamContracts('CHI').find(k => k.id === c.id)!.years.at(-1)).toMatchObject({ season: 2031 });
      expect(teamSigningState(save, 'CHI', 2026).books.contracts.find(k => k.id === c.id)!.years.at(-1)!.season).toBe(2031);
      // The original Y4 term is protected from QO/expiry classification.
      expect(expiringContracts(save, 2026).some(e => e.c.id === c.id)).toBe(false);
      // Poison pill keyed on the accepted ROOKIE extension, not contract.type.
      const trade = inspect(save, { teams: ['CHI', 'NYK'], assets: [{ kind: 'PLAYER' as const, playerId: c.player_id, from: 'CHI', to: 'NYK' }] });
      expect(trade.preview.blockers).toContainEqual(expect.objectContaining({ code: 'SPECIAL_SALARY_INPUTS_REQUIRED', assetId: c.player_id }));
    } finally { await app.close(); }
    fourthSeasonAwards(save, c.player_id, 'winner');
    writeFileSync(path, save.sqlite.serialize());
    const reopened = track(openSaveDb(path));
    expect(readAcceptedCommitments(reopened).blockers).toEqual([]);
    expect(settle(reopened)).toMatchObject([{ outcome: 'RESOLVED', after: 'RESOLVED' }]);
    const first = Math.floor(LOCKED_CAP * 3000 / 10000);
    expect(first).toBe(51_370_370);
    expect(first).not.toBe(Math.floor(CAP27 * 3000 / 10000));
    expect(futureRows(reopened, c.id)).toEqual(rowsFor(first));
    const resolved = readAcceptedCommitments(reopened);
    expect(resolved.blockers).toEqual([]);
    expect(resolved.commitments[0]).toMatchObject({ scheduleBasis: 'RESOLVED', resolutionState: 'RESOLVED' });
    // After the extension's final season the ordinary expiry applies, never the initial Rookie Scale QO path.
    reopened.sqlite.prepare('UPDATE player SET yos=8 WHERE person_id=?').run(c.player_id);
    expect(expiringContracts(reopened, 2031).find(e => e.c.id === c.id)).toMatchObject({ rookieScaleExpiration: false, qoEligible: false });
    // U3: final.
    expect(settle(reopened, { cap: 200_000_001 })).toMatchObject([{ outcome: 'ALREADY_RESOLVED' }]);
    expect(futureRows(reopened, c.id)).toEqual(rowsFor(first));
  });

  it('an eligible fourth-season non-winner settles at 25 percent of the locked cap', () => {
    const w = accepted();
    fourthSeasonAwards(w.save, w.c.player_id, 'loser');
    expect(w.save.sqlite.prepare("SELECT count(*) n FROM player_accolade WHERE player_id=?").get(w.c.player_id)).toEqual({ n: 0 });
    expect(settle(w.save)).toMatchObject([{ outcome: 'RESOLVED' }]);
    expect(futureRows(w.save, w.c.id)).toEqual(rowsFor(42_808_641));
  });

  it('an unavailable coverage window at rollover is BLOCKED (no guess, no generic FA) and later coverage settles it', () => {
    const w = accepted(), { save, c } = w;
    const blocked = settle(save);
    expect(blocked).toMatchObject([{ outcome: 'BLOCKED', after: 'BLOCKED', diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'EXTENSION_AWARD_EVIDENCE_REQUIRED' })]) }]);
    expect(save.sqlite.prepare('SELECT resolution_state FROM contract_extension').get()).toEqual({ resolution_state: 'BLOCKED' });
    expect(futureRows(save, c.id)).toEqual([]);
    expect(save.sqlite.prepare('SELECT terminated_date FROM contract WHERE id=?').get(c.id)).toEqual({ terminated_date: null });
    expect(save.sqlite.prepare('SELECT count(*) n FROM free_agent WHERE player_id=?').get(c.player_id)).toEqual({ n: 0 });
    // Still booked (provisional) while blocked; never silently 25%.
    const read = readAcceptedCommitments(save);
    expect(read.blockers).toEqual([]);
    expect(read.commitments[0]).toMatchObject({ resolutionState: 'BLOCKED', scheduleBasis: 'ACCEPTANCE_FORECAST_PROVISIONAL' });
    // The rollover safety net: BLOCKED remains retryable once real coverage exists.
    fourthSeasonAwards(save, c.player_id, 'winner');
    expect(settle(save)).toMatchObject([{ outcome: 'RESOLVED', before: 'BLOCKED', after: 'RESOLVED' }]);
    expect(futureRows(save, c.id)).toEqual(rowsFor(51_370_370));
  });

  it('blocked fixed-dollar rookie terms name the missing years and point to the open percentage path', () => {
    const { save, c } = world();
    const p = previewExtension(save, { playerId: c.player_id, contractId: c.id, expectedVersion: readExtensions(save).stateVersion, firstSeason: 2027, salaries: sched(10_000_000) });
    const summary = p.blockers.find(b => b.code === 'EXTENSION_FIXED_TERMS_AUTHORITY');
    expect(summary?.detail).toMatch(/2028-29, 2029-30, 2030-31, 2031-32 are not saved yet\. A percentage-of-cap rookie extension is available instead/);
  });
  it('outside the start-year rollover the projected start cap is never authority', () => {
    const w = accepted();
    fourthSeasonAwards(w.save, w.c.player_id, 'winner');
    expect(settle(w.save, { rollover: false })).toMatchObject([{ outcome: 'UNRESOLVED', after: 'PENDING_START_YEAR' }]);
    expect(futureRows(w.save, w.c.id)).toEqual([]);
  });

  it('official cap and post-start service still require rollover to resolve the rookie award contingency', () => {
    const w = accepted(), { save, c } = w, at = extensionClock('2027-07-02').evidenceAsOf;
    save.db.insert(season).values({ season: 2027, phase: 'OFFSEASON_LATE' }).run();
    save.db.insert(leagueFinancials).values({ ...financialsRowFor(2027, []), cap: LOCKED_CAP, isProjection: false }).run();
    const content = 'SYNTHETIC TEST post-start service authority, not actual League history';
    const service = readEffectiveExtensionEvidence(save, { kind: 'SERVICE_HISTORY', subjectId: c.player_id, contractId: c.id, season: null }, at);
    if (service.status !== 'KNOWN') throw new Error('Expected accepted service head');
    importTrustedExtensionEvidence(save, { version: 1, source: { ref: 'fixture:rookie-post-start', content, digest: sha(content) }, recordedAt: at, accolades: [], evidence: [
      { id: 'RS-START', kind: 'SERVICE_HISTORY', subjectId: c.player_id, contractId: c.id, season: null, effectiveAt: at, supersedesId: service.ref, status: 'KNOWN', reason: null, payload: { playerId: c.player_id, yosAtSigning: 3, yosAtExtensionStart: 4, completionBird: 'FULL_BIRD', firstSeason: 2023, through: at, creditPolicyRef: 'fixture:post-start-service' } },
    ] } as any);
    const fin = seasonFinancials(save, 2027);
    expect(fin).toMatchObject({ ok: true, projected: false });
    const before = save.sqlite.serialize();
    const result = save.sqlite.transaction(() => reconcileAcceptedExtensionsInTransaction(save, 2027, { asOf: extensionClock('2027-10-04').evidenceAsOf }))();
    expect(result).toMatchObject([{ outcome: 'UNRESOLVED', after: 'PENDING_START_YEAR' }]);
    expect(result[0]!.diagnostics.map(d => d.code)).toEqual(['EXTENSION_START_YEAR_AWARD_RESOLUTION_REQUIRES_ROLLOVER']);
    expect(futureRows(save, c.id)).toEqual([]);
    expect(save.sqlite.serialize()).toEqual(before);
  });

  it('R13: submit refuses a higher clause when a completed resolution-window season has no coverage; the 25% clause needs none', () => {
    for (const coverage of [null, [2025], [2024]]) {
      const w = world({ coverage });
      const p = previewExtension(w.save, w.terms());
      expect(p.legal).toBe(false);
      expect(p.blockers).toContainEqual(expect.objectContaining({ code: 'EXTENSION_ROOKIE_HIGHER_COVERAGE_REQUIRED', kind: 'UNAVAILABLE' }));
      const before = w.save.sqlite.serialize();
      expect(() => submitExtensionOffer(w.save, { ...w.terms(), idempotencyKey: 'no-coverage' })).toThrow(/blockers/);
      expect(w.save.sqlite.serialize()).toEqual(before);
    }
    const base = world({ coverage: null });
    const p = previewExtension(base.save, base.terms({ clause: { kind: 'CAP_PERCENT_ROOKIE', higherBasisPoints: 2500 }, relativeBasisPoints: [10000, 10800] }));
    expect(p.blockers).toEqual([]);
  });

  it('a 25% clause accepts and settles at 25% of the locked cap without any award lookup', () => {
    const w = accepted({ coverage: null }, { clause: { kind: 'CAP_PERCENT_ROOKIE', higherBasisPoints: 2500 }, relativeBasisPoints: [10000, 10800] });
    expect(readAcceptedCommitments(w.save).commitments[0]!.schedule.map(y => y.baseSalary)).toEqual(sched(Math.floor(CAP27 * 2500 / 10000), [10000, 10800]));
    expect(settle(w.save)).toMatchObject([{ outcome: 'RESOLVED' }]);
    expect(futureRows(w.save, w.c.id).map(r => r.base_salary)).toEqual(sched(42_808_641, [10000, 10800]));
  });

  it('strict clause shape and server-derived kind: CAP_PERCENT stays refused on rookies, CAP_PERCENT_ROOKIE on veterans; pure term/percent rules apply', async () => {
    const w = world(), app = Fastify(); registerExtensionRoutes(app, w.save);
    try {
      const bad = [{ clause: { kind: 'CAP_PERCENT_ROOKIE', higherBasisPoints: 3000, basisPoints: 2500 } }, { clause: { kind: 'CAP_PERCENT_ROOKIE', basisPoints: 3000 } },
        { clause: { kind: 'CAP_PERCENT_ROOKIE', higherBasisPoints: 3000.5 } }, { clause: { kind: 'ROOKIE_PERCENT', higherBasisPoints: 3000 } }, { kind: 'ROOKIE' }, { awards: [] }, { qualification: 'DPOY' }, { salaries: [1] }];
      const base = w.terms(), before = w.save.sqlite.serialize();
      for (const extra of bad) for (const url of ['/api/contracts/extensions/preview', '/api/contracts/extensions/offers']) {
        const res = await app.inject({ method: 'POST', url, payload: { ...base, ...extra, ...(url.endsWith('offers') ? { idempotencyKey: 'bad' } : {}) } });
        expect(res.statusCode, JSON.stringify(extra)).toBe(400);
      }
      expect(w.save.sqlite.serialize()).toEqual(before);
    } finally { await app.close(); }
    const codes = (over: Record<string, unknown>) => previewExtension(w.save, w.terms(over)).blockers.map(b => b.code);
    expect(codes({ clause: { kind: 'CAP_PERCENT', basisPoints: 3000 } })).toContain('EXTENSION_TYPE');
    expect(codes({ clause: { kind: 'CAP_PERCENT_ROOKIE', higherBasisPoints: 3001 } })).toContain('EXTENSION_ROOKIE_PERCENTAGE');
    expect(codes({ relativeBasisPoints: RATIOS.slice(0, 3) })).toContain('EXTENSION_ROOKIE_HIGHER_TERM');
    expect(codes({})).toEqual([]);
    const vet = world({ type: 'STANDARD' });
    expect(previewExtension(vet.save, vet.terms()).blockers.map(b => b.code)).toContain('EXTENSION_TYPE');
    expect(() => submitExtensionOffer(vet.save, { ...vet.terms(), idempotencyKey: 'vet-rookie-clause' })).toThrow();
    const { expectedVersion: _v, ...internal } = w.terms();
    expect(() => inspectVeteranExtensionAt(w.save, internal as any, { teamId: 'CHI', clock: w.clock })).toThrow(/fixed|veteran/i);
  });

  it('strict rookie percent agreement envelope: corrupt fields surface EXTENSION_COMMITMENT_INVALID; other parsers refuse it', () => {
    const w = accepted(), { save } = w;
    const row = save.sqlite.prepare('SELECT id,agreed_terms,validation_snapshot FROM contract_extension').get() as { id: string; agreed_terms: string; validation_snapshot: string };
    const mutate = (column: 'agreed_terms' | 'validation_snapshot', fn: (v: any) => void) => {
      const original = column === 'agreed_terms' ? row.agreed_terms : row.validation_snapshot;
      const v = JSON.parse(original); fn(v);
      save.sqlite.prepare(`UPDATE contract_extension SET ${column}=? WHERE id=?`).run(JSON.stringify(v), row.id);
      const codes = readAcceptedCommitments(save).blockers.map(b => b.code);
      save.sqlite.prepare(`UPDATE contract_extension SET ${column}=? WHERE id=?`).run(original, row.id);
      return codes;
    };
    expect(mutate('agreed_terms', v => { v.data.firstYearTerms.higherBasisPoints = 3100; })).toContain('EXTENSION_COMMITMENT_INVALID');
    expect(mutate('agreed_terms', v => { v.data.firstYearTerms.baseBasisPoints = 2600; })).toContain('EXTENSION_COMMITMENT_INVALID');
    expect(mutate('agreed_terms', v => { v.data.percentageYears = v.data.percentageYears.slice(0, 3); })).toContain('EXTENSION_COMMITMENT_INVALID');
    expect(mutate('agreed_terms', v => { v.data.percentageYears[4].option = 'PLAYER'; })).toContain('EXTENSION_COMMITMENT_INVALID');
    expect(mutate('agreed_terms', v => { v.data.originalTerm.years[3].optionExercised = false; })).toContain('EXTENSION_COMMITMENT_INVALID');
    expect(mutate('agreed_terms', v => { v.data.kind = 'DESIGNATED_VETERAN_PERCENT'; })).toContain('EXTENSION_COMMITMENT_INVALID');
    expect(mutate('validation_snapshot', v => { v.data.acceptanceForecast.schedule[1].baseSalary += 1; })).toContain('EXTENSION_COMMITMENT_INVALID');
    expect(mutate('validation_snapshot', v => { delete v.data.acceptanceForecast; })).toContain('EXTENSION_COMMITMENT_INVALID');
    save.sqlite.prepare("UPDATE contract SET type='STANDARD' WHERE id=?").run(w.c.id);
    expect(readAcceptedCommitments(save).blockers.map(b => b.code)).toContain('EXTENSION_COMMITMENT_INVALID');
    save.sqlite.prepare("UPDATE contract SET type='ROOKIE_SCALE' WHERE id=?").run(w.c.id);
    expect(readAcceptedCommitments(save).blockers).toEqual([]);
    expect(() => parseFixedExtensionAgreement(JSON.parse(row.agreed_terms))).toThrow();
    expect(() => parseDesignatedPercentExtensionAgreement(JSON.parse(row.agreed_terms))).toThrow();
    expect(parseExtensionAgreement(JSON.parse(row.agreed_terms)).data.kind).toBe('ROOKIE_SCALE_PERCENT');
  });
});
