import { syntheticExtensionLeague, seededWindowPredecessor } from './syntheticExtensionLeague.fixture.js';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { addDays } from '@nba/core';
import { buildLeagueCalendar } from '@nba/cba';
import { contractYear, openSaveDb, saveMeta, type EvidenceContractYear, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { createSaveFromLeague } from '../save/newSave.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { cleanup, financialsRowFor, tempPath, track } from '../draft/testFixture.js';
import { advance } from '../season/loop.js';
import { SaveReader } from '../save/readModel.js';
import { parseDesignatedPercentExtensionAgreement, parseFixedExtensionAgreement, readAcceptedCommitments } from '../save/extensionCommitments.js';
import { seasonFinancials } from '../save/financials.js';
import { teamSigningState } from '../offseason/freeAgency.js';
import { finalizeSeasonAwardsInTransaction, seasonAwardInstant } from '../awards/seasonAwards.js';
import { inspect } from '../transactions/tradeService.js';
import { extensionClock } from './extensionClock.js';
import { importTrustedExtensionEvidence } from './extensionEvidence.js';
import { registerExtensionRoutes } from './extensionRoutes.js';
import { submitExtensionOffer } from './extensionOfferService.js';
import { inspectVeteranExtensionAt, previewExtension, readExtensions } from './extensionReadService.js';
import { EXTENSION_WILLINGNESS_MODEL, EXTENSION_WILLINGNESS_PERCENT_MODEL, evaluateExtensionWillingness, extensionDecisionId } from './extensionDecisions.js';
import { reconcileAcceptedExtensionsInTransaction } from './extensionSettlement.js';
import { compoundHorizonFinancials, extensionForecastFinancials, GAME_FINANCIAL_HORIZON_PROJECTION_V1, percentScheduleFromFirst, provisionalPercentSchedule } from './extensionForecast.js';

afterEach(cleanup);
const league = syntheticExtensionLeague(JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')));
const AW = 2025, CAL25 = buildLeagueCalendar(AW), AWARD_AT = seasonAwardInstant(CAL25.keyDates.regularSeasonEnd);
const RATIOS = [10000, 10800, 11600, 12400, 13200];
const vy = (season: number, salary = 10_000_000): EvidenceContractYear => ({ season, baseSalary: salary, capHit: salary, taxHit: salary, guaranteeType: 'FULL', guaranteeAmount: salary, optionType: 'NONE', optionExercised: null, likelyBonus: 0, unlikelyBonus: 0 });
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
type Line = { pts: number; fgm: number; fga: number; ftm: number; fta: number; orb: number; drb: number; ast: number; stl: number; blk: number; tov: number; pf: number; against: number };
const BASE: Line = { pts: 10, fgm: 4, fga: 9, ftm: 2, fta: 2, orb: 1, drb: 4, ast: 3, stl: 1, blk: 0, tov: 1, pf: 2, against: 50 };
const BIG: Line = { pts: 40, fgm: 15, fga: 25, ftm: 10, fta: 10, orb: 2, drb: 10, ast: 10, stl: 3, blk: 3, tov: 1, pf: 1, against: 30 };
const LOW: Line = { pts: 1, fgm: 0, fga: 1, ftm: 1, fta: 1, orb: 0, drb: 0, ast: 0, stl: 0, blk: 0, tov: 4, pf: 4, against: 100 };

/** TEST-ONLY: a fully FINAL synthetic 2025 regular season of 70 CHI-BOS games, finalized by the REAL 1C1 award run. */
function seasonAwards2025(save: SaveHandle, playerId: string, role: 'winner' | 'loser') {
  const game = save.sqlite.prepare(`INSERT INTO game(id,season,season_type,date,home_team_id,away_team_id,neutral_site,status,is_playoffs,is_cup_game,home_score,away_score,user_involved) VALUES (?,?,'REGULAR_SEASON',?,'CHI','BOS',0,'FINAL',0,0,110,100,0)`);
  for (let i = 1; i <= 70; i++) game.run(`dv25-${i}`, AW, addDays(CAL25.keyDates.regularSeasonStart, i - 1));
  const log = save.sqlite.prepare(`INSERT INTO player_game_log(game_id,player_id,season,team_id,opponent_id,is_home,started,role,seconds_played_ds,dnp_reason,pts,fgm,fga,fg3m,fg3a,ftm,fta,orb,drb,ast,stl,blk,tov,pf,plus_minus,on_court_team_poss,on_court_opp_poss,on_court_pts_for,on_court_pts_against,fouled_out,injured_in_game,game_score)
    VALUES (?,?,?,'CHI','BOS',1,1,'STARTER',15000,NULL,?,?,?,0,0,?,?,?,?,?,?,?,?,?,0,50,50,?,?,0,0,?)`);
  const people: [string, Line][] = [[role === 'winner' ? playerId : 'dv-top', BIG], ...Array.from({ length: 15 }, (_, i) => [`dv-fill-${i}`, BASE] as [string, Line]), [role === 'winner' ? 'dv-low' : playerId, LOW]];
  for (const [id, l] of people) {
    save.sqlite.prepare(`INSERT OR IGNORE INTO person(id,first_name,last_name,nationality,kind) VALUES (?,'Test',?,'[]','PLAYER')`).run(id, id);
    save.sqlite.prepare(`INSERT OR IGNORE INTO player(person_id,positions,yos,no_trade_clause,injury_status) VALUES (?,'["SF"]',7,0,'HEALTHY')`).run(id);
    const gs = l.pts + 0.4 * l.fgm - 0.7 * l.fga - 0.4 * (l.fta - l.ftm) + 0.7 * l.orb + 0.3 * l.drb + l.stl + 0.7 * l.ast + 0.7 * l.blk - 0.4 * l.pf - l.tov;
    for (let i = 1; i <= 70; i++) log.run(`dv25-${i}`, id, AW, l.pts, l.fgm, l.fga, l.ftm, l.fta, l.orb, l.drb, l.ast, l.stl, l.blk, l.tov, l.pf, l.pts * 5, l.against, gs);
  }
  expect(save.sqlite.transaction(() => finalizeSeasonAwardsInTransaction(save, AW, { processedDate: CAL25.keyDates.regularSeasonEnd }))()).toMatchObject({ outcome: 'RECOGNIZED' });
}

interface WorldOpts { path?: string; date?: string; role?: 'winner' | 'loser'; priorCoverage?: boolean; yos?: number; movements?: unknown[]; firstTeam?: string; minimum?: number | null; anchor?: boolean }
function world(opts: WorldOpts = {}) {
  const save = track(createSaveFromLeague(opts.path ?? ':memory:', league, { name: 'designated veteran', saveSeed: 41, userTeamId: 'CHI' }));
  const today = opts.date ?? '2026-10-15';
  // The save predates the 2025 opener so the synthetic 2025 season is fully recognized (R4).
  save.db.update(saveMeta).set({ currentDate: today, createdAt: '2025-09-01' }).run();
  const c = save.sqlite.prepare(`SELECT c.id,c.player_id FROM contract c JOIN roster_slot r ON r.player_id=c.player_id WHERE c.team_id='CHI' AND c.terminated_date IS NULL AND r.slot_type='STANDARD' ORDER BY c.id LIMIT 1`).get() as { id: string; player_id: string };
  const yos = opts.yos ?? 7;
  save.sqlite.prepare("UPDATE contract SET type='STANDARD',mechanism='CAP_ROOM',signed_date='2023-07-10',start_season=2023,is_designated=0,conditional_max_clause=0,over38_adjust=0,offer_sheet_arenas_averaging=0,trade_kicker_pct=NULL WHERE id=?").run(c.id);
  save.sqlite.prepare('UPDATE player SET yos=?,trade_eligible_date=NULL WHERE person_id=?').run(yos, c.player_id);
  save.sqlite.prepare("UPDATE owner SET spending_authority='NO_LIMIT',budget_tolerance=1000000000 WHERE team_id='CHI'").run();
  save.db.delete(contractYear).where(eq(contractYear.contractId, c.id)).run();
  for (const y of [2023, 2024, 2025, 2026]) save.db.insert(contractYear).values({ id: `dv-y-${y}`, contractId: c.id, teamId: 'CHI', ...vy(y), isReimbursedMin: false }).run();
  const m = save.db.select().from(saveMeta).get()!, settings = m.settings as any;
  const financials: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(settings.offseason?.financials ?? {})) if (Number(k) <= 2026) financials[k] = v;
  // Only the franchise's next-season (2027) anchor is saved; 2028+ comes from the U7 horizon.
  if (opts.anchor !== false) financials['2027'] = { ...financialsRowFor(2027, []), isProjection: true };
  save.db.update(saveMeta).set({ settings: { ...settings, offseason: { ...settings.offseason, financials } } }).run();
  if (opts.priorCoverage) {
    const content = 'SYNTHETIC TEST prior award coverage (no awards), not actual League history';
    importTrustedExtensionEvidence(save, { version: 1, source: { ref: 'fixture:dv-prior-coverage', content, digest: sha(content) }, recordedAt: '2025-09-01T16:01:00.000Z', accolades: [],
      evidence: [{ id: 'DV-PRIOR-COV', kind: 'AWARD_HISTORY_COVERAGE', subjectId: c.player_id, contractId: null, season: null, effectiveAt: '2025-09-01T16:01:00.000Z', supersedesId: null, status: 'KNOWN', payload: { playerId: c.player_id, completeSeasons: [2023, 2024] }, reason: null }] } as any);
  }
  seasonAwards2025(save, c.player_id, opts.role ?? 'winner');
  const clock = extensionClock(today), through = clock.evidenceAsOf;
  const history = { playerId: c.player_id, teamId: 'CHI', originalExecutedOn: '2023-07-10', originalTermSeasons: [2023, 2024, 2025, 2026], latestExtension: null, latestRenegotiation: null, etoExercised: false, optionResolution: { kind: 'NO_OPTION' },
    firstContractTeamId: opts.firstTeam ?? 'CHI', firstContractSeason: 2019, movements: opts.movements ?? [], completionBird: 'FULL_BIRD', isCurrentUnterminatedContract: true, priorSeasonOpeners: [],
    coverage: { firstSeason: 2019, through, originalTerm: true, latestExtendedTerm: true, movements: true, renegotiations: true, options: true }, termYears: [2023, 2024, 2025, 2026].map(s => vy(s)) };
  const service = { playerId: c.player_id, yosAtSigning: yos, yosAtExtensionStart: yos + 1, completionBird: 'FULL_BIRD', firstSeason: 2019, through, creditPolicyRef: 'fixture:dv-service' };
  const row = (id: string, kind: string, payload: unknown, subjectId = c.player_id, contractId: string | null = c.id, season: number | null = null) => ({ id, kind, payload, subjectId, contractId, season, effectiveAt: through, supersedesId: seededWindowPredecessor(save,kind,season), status: 'KNOWN', reason: null });
  const content = 'SYNTHETIC TEST designated veteran original term, not actual League history';
  importTrustedExtensionEvidence(save, { version: 1, source: { ref: 'fixture:dv', content, digest: sha(content) }, recordedAt: through, accolades: [], evidence: [
    row('DVH', 'CONTRACT_HISTORY', history), row('DVS', 'SERVICE_HISTORY', service),
    row('DVA', 'ESTIMATED_AVERAGE', { season: 2026, amount: 10_000_000 }, 'LEAGUE', null, 2026),
    row('DVW', 'EXTENSION_WINDOWS', { offseasonStartAt: '2026-07-01T04:00:00.000Z', regularSeasonStartAt: '2026-10-20T23:00:00.000Z', rookieExtensionOpenAt: '2026-07-06T16:01:00.000Z', rookieExtensionCloseAt: '2026-10-19T22:00:00.000Z', lastCompletedRegularSeason: 2025, calendarVersion: 'fixture:dv-windows' }, 'LEAGUE', null, 2026),
    ...(opts.minimum === null ? [] : [row('DVM', 'MINIMUM_SALARY', { contractFirstSeason: 2023, payableSeason: 2027, contractYear: 5, yos: yos + 1, amount: opts.minimum ?? 3_000_000, scaleRef: 'fixture:2023-matrix' }, c.player_id, c.id, 2027)]),
  ] } as any);
  const terms = (over: Record<string, unknown> = {}) => ({ playerId: c.player_id, contractId: c.id, expectedVersion: readExtensions(save).stateVersion, firstSeason: 2027, clause: { kind: 'CAP_PERCENT', basisPoints: 3000 }, relativeBasisPoints: RATIOS, ...over });
  return { save, c, clock, tomorrow: extensionClock(addDays(today, 1)), terms };
}
const forecastSchedule = (cap: number, bp = 3000, ratios = RATIOS) => { const first = Math.floor(cap * bp / 10000); return ratios.map(r => Math.floor(first * r / 10000)); };
const CAP27 = financialsRowFor(2027, []).cap;
function accepted(opts: WorldOpts = {}) {
  const w = world(opts);
  const r = submitExtensionOffer(w.save, { ...w.terms(), idempotencyKey: 'dv' });
  expect(r.offer).toMatchObject({ kind: 'DESIGNATED', status: 'PENDING' });
  expect(advance(w.save, 'day').daysAdvanced).toBe(1);
  expect(w.save.sqlite.prepare('SELECT status,response_snapshot FROM extension_offer').get()).toMatchObject({ status: 'ACCEPTED' });
  return w;
}
const settle = (save: SaveHandle, opts: { rollover?: boolean } = {}) => {
  const locked = seasonFinancials(save, 2027);
  if (!locked.ok) throw new Error('fixture');
  return save.sqlite.transaction(() => reconcileAcceptedExtensionsInTransaction(save, 2027, { asOf: extensionClock('2027-07-01').evidenceAsOf, ...(opts.rollover === false ? {} : { rollover: { endingSeason: 2026, lockedFinancials: locked } }) }))();
};
const futureRows = (save: SaveHandle, contractId: string) => save.sqlite.prepare('SELECT season,team_id,base_salary,cap_hit,tax_hit,guarantee_type,guarantee_amount,option_type FROM contract_year WHERE contract_id=? AND season>=2027 ORDER BY season').all(contractId) as Record<string, unknown>[];

describe('designated veteran percentage extension live path (1C3)', () => {
  it('real 1C1 award -> public preview/submit -> next-noon ACCEPT -> DESIGNATED lock -> reopen -> U1/U2 settlement of exact percentage years', async () => {
    const path = tempPath(), w = world({ path }), { save, c } = w, app = Fastify();
    registerExtensionRoutes(app, save);
    // An independent later lock must survive the max-merge.
    save.sqlite.prepare("UPDATE player SET trade_eligible_date='2028-01-05' WHERE person_id=?").run(c.player_id);
    try {
      const before = save.sqlite.serialize();
      const preview = (await app.inject({ method: 'POST', url: '/api/contracts/extensions/preview', payload: w.terms() })).json();
      expect(preview.blockers).toEqual([]); expect(preview.legal).toBe(true); expect(preview.kind).toBe('DESIGNATED');
      expect(preview.validation.derived.higherMaxAwardIds).toEqual([`award:v1:${AW}:MVP:${c.player_id}`]);
      expect(preview.forecast).toMatchObject({ provisional: true, firstYearSalary: Math.floor(CAP27 * 3000 / 10000), startFinancials: { kind: 'SAVED', targetSeason: 2027 } });
      expect(preview.forecast.schedule.map((y: EvidenceContractYear) => y.baseSalary)).toEqual(forecastSchedule(CAP27));
      expect(preview.books.map((b: any) => [b.season, b.financials?.kind])).toEqual([[2026, 'SAVED'], [2027, 'SAVED'], [2028, 'GAME_HORIZON'], [2029, 'GAME_HORIZON'], [2030, 'GAME_HORIZON'], [2031, 'GAME_HORIZON']]);
      expect(preview.books.every((b: any) => b.available && b.scheduleBasis === 'ACCEPTANCE_FORECAST_PROVISIONAL')).toBe(true);
      expect(save.sqlite.serialize()).toEqual(before);
      const r = await app.inject({ method: 'POST', url: '/api/contracts/extensions/offers', payload: { ...w.terms(), idempotencyKey: 'dv-http' } });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().offer).toMatchObject({ kind: 'DESIGNATED', modelVersion: 'PENDING_EXTENSION_OFFER_V2' });
      const payroll = new SaveReader(save).teamContracts('CHI').map(k => k.years.find(y => y.season === 2026)?.baseSalary ?? 0).reduce((a, b) => a + b, 0);
      expect(advance(save, 'day').daysAdvanced).toBe(1);
      expect(save.sqlite.prepare('SELECT status FROM extension_offer').get()).toEqual({ status: 'ACCEPTED' });
      expect(save.sqlite.prepare('SELECT kind,resolution_state FROM contract_extension').get()).toEqual({ kind: 'DESIGNATED', resolution_state: 'PENDING_START_YEAR' });
      expect(save.sqlite.prepare('SELECT kind,eligible_on_et FROM contract_trade_restriction').all()).toEqual([{ kind: 'DESIGNATED_ONE_YEAR', eligible_on_et: '2027-10-16' }]);
      expect(save.sqlite.prepare('SELECT trade_eligible_date d FROM player WHERE person_id=?').get(c.player_id)).toEqual({ d: '2028-01-05' });
      expect(save.sqlite.prepare("SELECT salary_delta FROM transaction_ledger WHERE type='EXTEND'").all()).toEqual([{ salary_delta: 0 }]);
      expect(save.sqlite.prepare("SELECT count(*) n FROM inbox_message WHERE id LIKE 'extension-accepted:%'").get()).toEqual({ n: 1 });
      expect(futureRows(save, c.id)).toEqual([]);
      expect(new SaveReader(save).teamContracts('CHI').map(k => k.years.find(y => y.season === 2026)?.baseSalary ?? 0).reduce((a, b) => a + b, 0)).toBe(payroll);
      const read = readAcceptedCommitments(save, { contractId: c.id });
      expect(read.blockers).toEqual([]);
      const cm = read.commitments[0]!;
      expect(cm).toMatchObject({ scheduleBasis: 'ACCEPTANCE_FORECAST_PROVISIONAL', resolutionState: 'PENDING_START_YEAR' });
      expect(cm.agreement.data).toMatchObject({ kind: 'DESIGNATED_VETERAN_PERCENT', firstYearTerms: { kind: 'DV_PERCENT', basisPoints: 3000 }, qualifyingAwardIds: [`award:v1:${AW}:MVP:${c.player_id}`] });
      expect('agreedYears' in cm.agreement.data).toBe(false);
      expect(cm.schedule.map(y => y.baseSalary)).toEqual(forecastSchedule(CAP27));
      const decision = save.sqlite.prepare('SELECT id,model_version,willingness_inputs FROM extension_decision').get() as { id: string; model_version: string; willingness_inputs: string };
      expect(decision.model_version).toBe(EXTENSION_WILLINGNESS_PERCENT_MODEL);
      expect(decision.id).toBe(extensionDecisionId(c.player_id, c.id, w.tomorrow.executedOnET, EXTENSION_WILLINGNESS_PERCENT_MODEL));
      expect(JSON.parse(decision.willingness_inputs).data.salaries).toEqual(forecastSchedule(CAP27));
      expect(new SaveReader(save).teamContracts('CHI').find(k => k.id === c.id)!.years.map(y => y.baseSalary)).toEqual([...[2023, 2024, 2025, 2026].map(() => 10_000_000), ...forecastSchedule(CAP27)]);
      expect(teamSigningState(save, 'CHI', 2026).books.contracts.find(k => k.id === c.id)!.years.at(-1)!.season).toBe(2031);
    } finally { await app.close(); }
    writeFileSync(path, save.sqlite.serialize());
    const reopened = track(openSaveDb(path));
    expect(readAcceptedCommitments(reopened).blockers).toEqual([]);
    expect(settle(reopened)).toMatchObject([{ outcome: 'RESOLVED', after: 'RESOLVED' }]);
    const first = Math.floor(CAP27 * 3000 / 10000);
    expect(futureRows(reopened, c.id)).toEqual(RATIOS.map((r, i) => { const s = Math.floor(first * r / 10000); return { season: 2027 + i, team_id: 'CHI', base_salary: s, cap_hit: s, tax_hit: s, guarantee_type: 'FULL', guarantee_amount: s, option_type: 'NONE' }; }));
    const resolved = readAcceptedCommitments(reopened);
    expect(resolved.blockers).toEqual([]);
    expect(resolved.commitments[0]).toMatchObject({ scheduleBasis: 'RESOLVED', resolutionState: 'RESOLVED' });
    // U3: final.
    expect(settle(reopened)).toMatchObject([{ outcome: 'ALREADY_RESOLVED' }]);
  });

  it('an eligible non-winner is INELIGIBLE with full coverage and UNAVAILABLE with a coverage gap; never a client-declared award', () => {
    const full = world({ role: 'loser', priorCoverage: true });
    const a = previewExtension(full.save, full.terms());
    expect(a.legal).toBe(false); expect(a.blockers.map(b => b.code)).toContain('EXTENSION_HIGHER_MAX_AWARDS');
    const gap = world({ role: 'loser' });
    const b = previewExtension(gap.save, gap.terms());
    expect(b.blockers).toContainEqual(expect.objectContaining({ code: 'EXTENSION_AWARD_EVIDENCE_REQUIRED', kind: 'UNAVAILABLE' }));
  });

  it('enforces DV service, movement, percentage, raise and total-term rules through the pure validator', () => {
    const codes = (w: ReturnType<typeof world>, over: Record<string, unknown> = {}) => previewExtension(w.save, w.terms(over)).blockers.map(b => b.code);
    expect(codes(world({ yos: 9 }))).toContain('EXTENSION_DV_SERVICE');
    expect(codes(world({ firstTeam: 'BOS', movements: [{ at: '2020-01-15T17:00:00.000Z', season: 2019, fromTeamId: 'BOS', toTeamId: 'CHI', kind: 'WAIVER_CLAIM' }] }))).toContain('EXTENSION_DV_TEAM_HISTORY');
    const w = world();
    expect(codes(w, { clause: { kind: 'CAP_PERCENT', basisPoints: 2999 } })).toContain('EXTENSION_DV_PERCENTAGE');
    expect(codes(w, { clause: { kind: 'CAP_PERCENT', basisPoints: 3501 } })).toContain('EXTENSION_DV_PERCENTAGE');
    expect(codes(w, { relativeBasisPoints: RATIOS.slice(0, 4) })).toContain('EXTENSION_TERM');
    expect(codes(w, { relativeBasisPoints: [10000, 10801, 11600, 12400, 13200] })).toContain('EXTENSION_ANNUAL_CHANGE');
    expect(codes(w, { clause: { kind: 'CAP_PERCENT', basisPoints: 3500 } })).toEqual([]);
  });

  it('strict public shape: extra/declared fields, malformed clause or ratios and mixed shapes are 400 without writes; rookie and CPU stay isolated', async () => {
    const w = world(), app = Fastify(); registerExtensionRoutes(app, w.save);
    try {
      const bad = [{ designated: true }, { awards: [] }, { qualification: 'MVP' }, { evidenceIds: ['x'] }, { incentives: 1 }, { kind: 'DESIGNATED' }, { salaries: [1] },
        { clause: { kind: 'CAP_PERCENT', basisPoints: 3000.5 } }, { clause: { kind: 'DV_PERCENT', basisPoints: 3000 } }, { clause: { kind: 'CAP_PERCENT', basisPoints: 3000, award: 'MVP' } },
        { clause: { kind: 'CAP_PERCENT', basisPoints: 3000 }, relativeBasisPoints: [9999, 10000] }, { relativeBasisPoints: [10000, 10800, 11600, 12400, 13200, 14000] }, { relativeBasisPoints: [10000, 10800.5] }];
      const base = w.terms(), before = w.save.sqlite.serialize();
      for (const extra of bad) {
        for (const url of ['/api/contracts/extensions/preview', '/api/contracts/extensions/offers']) {
          const res = await app.inject({ method: 'POST', url, payload: { ...base, ...extra, ...(url.endsWith('offers') ? { idempotencyKey: 'bad' } : {}) } });
          expect(res.statusCode, JSON.stringify(extra)).toBe(400);
        }
      }
      expect(w.save.sqlite.serialize()).toEqual(before);
    } finally { await app.close(); }
    const { expectedVersion: _v, ...internal } = w.terms();
    expect(() => inspectVeteranExtensionAt(w.save, internal as any, { teamId: 'CHI', clock: w.clock })).toThrow(/fixed|veteran/i);
    w.save.sqlite.prepare("UPDATE contract SET type='ROOKIE_SCALE',mechanism='ROOKIE_EXCEPTION' WHERE id=?").run(w.c.id);
    expect(previewExtension(w.save, w.terms()).blockers.map(b => b.code)).toContain('EXTENSION_TYPE');
  });

  it('response re-gathers awards at its own noon: a revocation before the response VOIDs with no effects', () => {
    const w = world();
    submitExtensionOffer(w.save, { ...w.terms(), idempotencyKey: 'revoke' });
    const content = 'SYNTHETIC TEST revocation', at = '2026-10-15T20:00:00.000Z';
    importTrustedExtensionEvidence(w.save, { version: 1, source: { ref: 'fixture:dv-revoke', content, digest: sha(content) }, recordedAt: at,
      evidence: [{ id: 'DV-REVOKE-COV', kind: 'AWARD_HISTORY_COVERAGE', subjectId: w.c.player_id, contractId: null, season: null, effectiveAt: at, supersedesId: `award-coverage:v1:${AW}:${w.c.player_id}`, status: 'KNOWN', payload: { playerId: w.c.player_id, completeSeasons: [2025] }, reason: null }],
      // Every 2025 qualifier (MVP, DPOY, All-League) is revoked before the response noon.
      accolades: ['MVP', 'DPOY', 'ALL_NBA_1'].map(type => ({ id: `revoked-${type}`, playerId: w.c.player_id, season: AW, type, awardedAt: at, recognition: 'REVOKED', evidenceId: 'DV-REVOKE-COV', eligibility: { kind: 'OFFICIAL_FINAL_AWARD' }, supersedesId: `award:v1:${AW}:${type}:${w.c.player_id}` })) } as any);
    advance(w.save, 'day');
    const offer = w.save.sqlite.prepare('SELECT status,response_snapshot FROM extension_offer').get() as { status: string; response_snapshot: string };
    expect(offer.status).toBe('VOID');
    expect(JSON.parse(offer.response_snapshot).data.reasons.join(' ')).toMatch(/EXTENSION_AWARD_EVIDENCE_REQUIRED|EXTENSION_HIGHER_MAX_AWARDS/);
    for (const t of ['contract_extension', 'contract_trade_restriction', 'extension_decision']) expect(w.save.sqlite.prepare(`SELECT count(*) n FROM ${t}`).get()).toEqual({ n: 0 });
  });

  it('accepted execution-time award snapshot, not later awards, is replayed at settlement', () => {
    const w = accepted();
    const snapshot = readAcceptedCommitments(w.save).commitments[0]!.agreement.data as any;
    expect(snapshot.awardSnapshot.awards.map((a: any) => a.id).sort()).toEqual(['ALL_NBA_1', 'DPOY', 'MVP'].map(t => `award:v1:${AW}:${t}:${w.c.player_id}`));
    expect(snapshot.awardSnapshot.asOf).toBe(w.tomorrow.evidenceAsOf);
    // A post-execution revocation does not reopen the accepted, legal execution snapshot.
    const content = 'SYNTHETIC TEST late revocation', at = '2027-01-10T16:01:00.000Z';
    importTrustedExtensionEvidence(w.save, { version: 1, source: { ref: 'fixture:dv-late', content, digest: sha(content) }, recordedAt: at,
      evidence: [{ id: 'DV-LATE-COV', kind: 'AWARD_HISTORY_COVERAGE', subjectId: w.c.player_id, contractId: null, season: null, effectiveAt: at, supersedesId: `award-coverage:v1:${AW}:${w.c.player_id}`, status: 'KNOWN', payload: { playerId: w.c.player_id, completeSeasons: [2025] }, reason: null }],
      accolades: [{ id: 'late-revoked', playerId: w.c.player_id, season: AW, type: 'MVP', awardedAt: at, recognition: 'REVOKED', evidenceId: 'DV-LATE-COV', eligibility: { kind: 'OFFICIAL_FINAL_AWARD' }, supersedesId: `award:v1:${AW}:MVP:${w.c.player_id}` }] } as any);
    expect(readAcceptedCommitments(w.save).blockers).toEqual([]);
    expect(settle(w.save)).toMatchObject([{ outcome: 'RESOLVED' }]);
  });
});

describe('U7 horizon forecast financials (GAME_FINANCIAL_HORIZON_PROJECTION_V1)', () => {
  it('exact integer compounding, labels, saved-anchor provenance and no writes', () => {
    const w = world();
    const before = w.save.sqlite.prepare('SELECT total_changes() n').get();
    const saved = extensionForecastFinancials(w.save, 2027);
    expect(saved).toMatchObject({ ok: true, kind: 'SAVED', targetSeason: 2027, isProjection: true });
    const h = extensionForecastFinancials(w.save, 2029);
    if (!h.ok || h.kind !== 'GAME_HORIZON') throw new Error('horizon');
    expect(h).toMatchObject({ model: GAME_FINANCIAL_HORIZON_PROJECTION_V1, provenance: 'SECONDARY_USER_APPROVED', convention: 'GAME_CONVENTION', growthBasisPoints: 500, steps: 2, isProjection: true, anchor: { season: 2027 } });
    const one = Math.floor((CAP27 * 10500 + 5000) / 10000), two = Math.floor((one * 10500 + 5000) / 10000);
    expect(h.lf.cap).toBe(two);
    expect(h.lf.taxRatesStandard).toEqual(h.anchor.figures.taxRatesStandard);
    expect(h.lf.minSalaryByYOS.every(Number.isSafeInteger)).toBe(true);
    expect(compoundHorizonFinancials({ ...h.anchor.figures, cap: 10 }, 2028).cap).toBe(11);
    expect(compoundHorizonFinancials({ ...h.anchor.figures, cap: 100_000_001 }, 2028).cap).toBe(105_000_001);
    expect(() => compoundHorizonFinancials({ ...h.anchor.figures, cap: 10.5 }, 2028)).toThrow();
    // R8/R9 floors on non-divisible amounts (the fixture caps divide evenly, so pin the rounding directly).
    expect(percentScheduleFromFirst(33_333_333, 2027, [10000, 10800, 11599]).map(y => y.baseSalary)).toEqual([33_333_333, 35_999_999, 38_663_332]);
    expect(provisionalPercentSchedule(140_588_889, 3001, 2027, [10000, 10799]).map(y => y.baseSalary)).toEqual([42_190_725, 45_561_763]);
    expect(w.save.sqlite.prepare('SELECT total_changes() n').get()).toEqual(before);
    expect(seasonFinancials(w.save, 2029).ok).toBe(false);
    expect(w.save.sqlite.prepare('SELECT season FROM league_financials WHERE season>2026').all()).toEqual([]);
  });

  it('anchors on the franchise next season, not signingCapYear+1, across the July pre-rollover split', () => {
    const w = world({ date: '2027-07-15' });
    expect(extensionClock('2027-07-15').signingCapYear).toBe(2027);
    expect(seasonFinancials(w.save, 2028).ok).toBe(false);
    const h = extensionForecastFinancials(w.save, 2028);
    expect(h).toMatchObject({ ok: true, kind: 'GAME_HORIZON', anchor: { season: 2027 }, steps: 1 });
    // After the 2027 season row exists the anchor moves to 2028, which is not saved: fail closed.
    w.save.sqlite.prepare("INSERT INTO season(season,phase) VALUES (2027,'TRAINING_CAMP_PRESEASON')").run();
    expect(extensionForecastFinancials(w.save, 2029)).toMatchObject({ ok: false, code: 'EXTENSION_BOOK_AUTHORITY_REQUIRED' });
  });

  it('a malformed saved target fails closed and a missing anchor blocks the preview with EXTENSION_BOOK_AUTHORITY_REQUIRED', () => {
    const w = world();
    const m = w.save.db.select().from(saveMeta).get()!, s = m.settings as any;
    w.save.db.update(saveMeta).set({ settings: { ...s, offseason: { ...s.offseason, financials: { ...s.offseason.financials, '2029': { garbage: true } } } } }).run();
    expect(extensionForecastFinancials(w.save, 2029)).toMatchObject({ ok: false, reason: expect.stringContaining('MALFORMED') });
    expect(previewExtension(w.save, w.terms()).blockers.map(b => b.code)).toContain('EXTENSION_BOOK_AUTHORITY_REQUIRED');
    const none = world({ anchor: false });
    const p = previewExtension(none.save, none.terms());
    expect(p.blockers.map(b => b.code)).toContain('EXTENSION_BOOK_AUTHORITY_REQUIRED');
    expect(p.submission.available).toBe(false);
  });

  it('a fractional saved cap fails closed as a book-authority blocker instead of throwing (review L1)', () => {
    const w = world();
    const m = w.save.db.select().from(saveMeta).get()!, s = m.settings as any;
    w.save.db.update(saveMeta).set({ settings: { ...s, offseason: { ...s.offseason, financials: { ...s.offseason.financials, '2027': { ...s.offseason.financials['2027'], cap: 170_000_000.5 } } } } }).run();
    expect(extensionForecastFinancials(w.save, 2027)).toMatchObject({ ok: false, code: 'EXTENSION_BOOK_AUTHORITY_REQUIRED' });
    const p = previewExtension(w.save, w.terms());
    expect(p.blockers.map(b => b.code)).toContain('EXTENSION_BOOK_AUTHORITY_REQUIRED');
    expect(p.submission.available).toBe(false);
  });

  it('owner tolerance and saved hard caps bind against the same envelope used by the books', () => {
    const w = world();
    w.save.sqlite.prepare("UPDATE owner SET spending_authority='BELOW_CAP' WHERE team_id='CHI'").run();
    w.save.sqlite.prepare("INSERT INTO dead_money(id,team_id,player_id,contract_id,season,amount,is_stretched,source,set_off_applied) VALUES ('dv-dead','CHI',?,NULL,2029,250000000,0,'WAIVE',0)").run(w.c.player_id);
    const p = previewExtension(w.save, w.terms());
    const owner = p.blockers.filter(b => b.code === 'EXTENSION_OWNER_POLICY');
    expect(owner.length).toBeGreaterThan(0);
    const b29 = p.books.find((b: any) => b.season === 2029) as any;
    expect(b29.financials).toMatchObject({ kind: 'GAME_HORIZON', targetSeason: 2029 });
    expect(b29.owner.allowed).toBe(false);
    expect(b29.owner.limit).toBe(extensionForecastFinancials(w.save, 2029).ok && (extensionForecastFinancials(w.save, 2029) as any).lf.cap);
    const hc = world();
    hc.save.sqlite.prepare("INSERT INTO team_season_snapshot(id,team_id,season,hard_cap_level,cap_status,used_room_this_season,is_repeater,apron2_above) VALUES ('dv-hc','CHI',2027,'APRON1',NULL,0,0,0)").run();
    hc.save.sqlite.prepare("INSERT INTO dead_money(id,team_id,player_id,contract_id,season,amount,is_stretched,source,set_off_applied) VALUES ('dv-dead2','CHI',?,NULL,2027,200000000,0,'WAIVE',0)").run(hc.c.player_id);
    expect(previewExtension(hc.save, hc.terms()).blockers.map(b => b.code)).toContain('EXTENSION_HARD_CAP');
  });
});

describe('percentage settlement authority (R8, U1/U2/U3/U4)', () => {
  it('the acceptance forecast is never settlement authority and stays bookable when later anchors disappear', () => {
    const w = accepted();
    // Outside the rollover the saved 2027 row is a projection (and no U2 service credit exists): never authority.
    expect(settle(w.save, { rollover: false })).toMatchObject([{ outcome: 'UNRESOLVED', diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'EXTENSION_START_YEAR_FINANCIALS_PROJECTION' })]) }]);
    const m = w.save.db.select().from(saveMeta).get()!, s = m.settings as any, { '2027': _drop, ...rest } = s.offseason.financials;
    w.save.db.update(saveMeta).set({ settings: { ...s, offseason: { ...s.offseason, financials: rest } } }).run();
    const read = readAcceptedCommitments(w.save);
    expect(read.blockers).toEqual([]);
    expect(read.commitments[0]!.schedule.map(y => y.baseSalary)).toEqual(forecastSchedule(CAP27));
    expect(w.save.sqlite.transaction(() => reconcileAcceptedExtensionsInTransaction(w.save, 2027, { asOf: extensionClock('2027-07-01').evidenceAsOf, rollover: { endingSeason: 2026 } }))())
      .toMatchObject([{ outcome: 'UNRESOLVED', diagnostics: [expect.objectContaining({ code: 'EXTENSION_START_YEAR_FINANCIALS_UNAVAILABLE' })] }]);
    expect(futureRows(w.save, w.c.id)).toEqual([]);
  });

  it('settles on the actual locked cap when it differs from the forecast, with the applicable minimum clamp', () => {
    const w = accepted({ minimum: 55_000_000 });
    const m = w.save.db.select().from(saveMeta).get()!, s = m.settings as any;
    w.save.db.update(saveMeta).set({ settings: { ...s, offseason: { ...s.offseason, financials: { ...s.offseason.financials, '2027': { ...s.offseason.financials['2027'], cap: 175_000_000 } } } } }).run();
    expect(readAcceptedCommitments(w.save).commitments[0]!.schedule.map(y => y.baseSalary)).toEqual(forecastSchedule(CAP27));
    expect(settle(w.save)).toMatchObject([{ outcome: 'RESOLVED' }]);
    // floor(175M*30%) = 52.5M < cited minimum 55M -> clamp; later years from the resolved first year.
    expect(futureRows(w.save, w.c.id).map(r => r.base_salary)).toEqual(RATIOS.map(r => Math.floor(55_000_000 * r / 10000)));
  });

  it('settles on the actual locked cap, not the forecast, when no minimum clamp applies (review M1)', () => {
    const w = accepted({ minimum: 3_000_000 });
    const m = w.save.db.select().from(saveMeta).get()!, s = m.settings as any;
    w.save.db.update(saveMeta).set({ settings: { ...s, offseason: { ...s.offseason, financials: { ...s.offseason.financials, '2027': { ...s.offseason.financials['2027'], cap: 175_000_000 } } } } }).run();
    const booked = readAcceptedCommitments(w.save).commitments[0]!.schedule.map(y => y.baseSalary);
    expect(booked).toEqual(forecastSchedule(CAP27));
    expect(settle(w.save)).toMatchObject([{ outcome: 'RESOLVED' }]);
    // floor(175M*3000/10000) = 52.5M from the locked cap; the forecast first year differs.
    const first = Math.floor(175_000_000 * 3000 / 10000);
    expect(first).not.toBe(booked[0]);
    expect(futureRows(w.save, w.c.id).map(r => r.base_salary)).toEqual(RATIOS.map(r => Math.floor(first * r / 10000)));
  });

  it('a missing cited minimum stays unresolved outside the rollover, never a generic free agent; U9 settles it at the rollover', () => {
    const w = accepted({ minimum: null });
    expect(settle(w.save, { rollover: false })).toMatchObject([{ outcome: 'UNRESOLVED', diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'EXTENSION_START_YEAR_MINIMUM_UNAVAILABLE', detail: expect.stringContaining('ROLLOVER_MINIMUM_AUTHORITY_V1') })]) }]);
    expect(futureRows(w.save, w.c.id)).toEqual([]);
    expect(w.save.sqlite.prepare('SELECT terminated_date FROM contract WHERE id=?').get(w.c.id)).toEqual({ terminated_date: null });
    expect(w.save.sqlite.prepare('SELECT count(*) n FROM free_agent WHERE player_id=?').get(w.c.player_id)).toEqual({ n: 0 });
    // U9: the U1-locked rollover minimum at the U2 rollover YOS replaces the unavailable original-scale cell.
    expect(settle(w.save)).toMatchObject([{ outcome: 'RESOLVED' }]);
    const first = Math.floor(CAP27 * 3000 / 10000);
    expect(futureRows(w.save, w.c.id).map(r => r.base_salary)).toEqual(RATIOS.map(r => Math.floor(first * r / 10000)));
  });

  it('I3: settlement replays the execution signing-financials snapshot after the saved signing-year figures change', () => {
    const w = accepted();
    const c = readAcceptedCommitments(w.save).commitments[0]!;
    expect(c.signingFinancials).toMatchObject({ status: 'KNOWN', value: { season: 2026 } });
    w.save.sqlite.exec('DELETE FROM league_financials WHERE season=2026');
    expect(settle(w.save)).toMatchObject([{ outcome: 'RESOLVED' }]);
  });

  it('a missing cited minimum outside the rollover never frees the player', () => {
    const w = accepted({ minimum: null });
    expect(settle(w.save, { rollover: false })).toMatchObject([{ outcome: 'UNRESOLVED' }]);
    expect(futureRows(w.save, w.c.id)).toEqual([]);
    expect(w.save.sqlite.prepare('SELECT terminated_date FROM contract WHERE id=?').get(w.c.id)).toEqual({ terminated_date: null });
    expect(w.save.sqlite.prepare('SELECT count(*) n FROM free_agent WHERE player_id=?').get(w.c.player_id)).toEqual({ n: 0 });
  });

  it('insert failure rolls the whole schedule back, then a retry settles once; U4 materializes under the current owner', () => {
    const w = accepted();
    w.save.sqlite.exec("CREATE TRIGGER dv_fail BEFORE INSERT ON contract_year WHEN NEW.season=2029 BEGIN SELECT RAISE(ABORT,'fixture-fail'); END;");
    expect(settle(w.save)).toMatchObject([{ outcome: 'ERROR', after: 'PENDING_START_YEAR' }]);
    expect(futureRows(w.save, w.c.id)).toEqual([]);
    w.save.sqlite.exec('DROP TRIGGER dv_fail');
    // U4: the obligation follows the player to the current contract owner.
    w.save.sqlite.prepare("UPDATE contract SET team_id='BOS' WHERE id=?").run(w.c.id);
    w.save.sqlite.prepare("UPDATE contract_year SET team_id='BOS' WHERE contract_id=? AND season>=2026").run(w.c.id);
    w.save.sqlite.prepare("UPDATE roster_slot SET team_id='BOS' WHERE player_id=?").run(w.c.player_id);
    expect(settle(w.save)).toMatchObject([{ outcome: 'RESOLVED' }]);
    expect(new Set(futureRows(w.save, w.c.id).map(r => r.team_id))).toEqual(new Set(['BOS']));
    const read = readAcceptedCommitments(w.save);
    expect(read.blockers).toEqual([]);
    expect(read.commitments[0]!.agreement.data.negotiatingTeamId).toBe('CHI');
  });

  it('the DESIGNATED_ONE_YEAR lock holds until the exact ET twelve-calendar-month boundary; unresolved first season blocks trades', () => {
    const w = accepted(), { save, c } = w;
    const proposal = { teams: ['CHI', 'BOS'], assets: [{ kind: 'PLAYER' as const, playerId: c.player_id, from: 'CHI', to: 'BOS' }] };
    const at = (date: string) => { const p = inspect(save, proposal, { clock: { date, dayIndex: 999, phase: 'REGULAR_SEASON_PRE_DEADLINE' } }).preview; return [...p.blockers, ...p.validation.violations].map(b => b.code); };
    expect(at('2027-10-16')).toContain('EXTENSION_ACTIVATION_UNRESOLVED');
    expect(settle(save)).toMatchObject([{ outcome: 'RESOLVED' }]);
    expect(at('2027-10-15')).toContain('NEWLY_SIGNED_RESTRICTION');
    expect(at('2027-10-16')).not.toContain('NEWLY_SIGNED_RESTRICTION');
  });
});

describe('canonical books with mixed fixed and percentage obligations; envelope integrity', () => {
  it('a fixed veteran and a DV acceptance coexist in every book reader', () => {
    const w = world(), { save } = w;
    // Deterministic pick: the first CHI teammate whose (seeded, read-only) demand fits under the fixed 140% ceiling.
    const priced = (k: { id: string; player_id: string }) => Math.max(3_000_000, Math.ceil(evaluateExtensionWillingness(save, { playerId: k.player_id, contractId: k.id, salaries: [1], clock: w.tomorrow }).draw.threshold * 1.05 / 1000) * 1000);
    const other = (save.sqlite.prepare(`SELECT c.id,c.player_id FROM contract c JOIN roster_slot r ON r.player_id=c.player_id WHERE c.team_id='CHI' AND c.terminated_date IS NULL AND r.slot_type='STANDARD' AND c.id<>? ORDER BY c.id`).all(w.c.id) as { id: string; player_id: string }[])
      .find(k => priced(k) <= 13_900_000)!;
    expect(other).toBeDefined();
    save.sqlite.prepare("UPDATE contract SET type='STANDARD',mechanism='CAP_ROOM',signed_date='2024-07-01',start_season=2024,is_designated=0,conditional_max_clause=0,over38_adjust=0,offer_sheet_arenas_averaging=0,trade_kicker_pct=NULL WHERE id=?").run(other.id);
    save.sqlite.prepare('UPDATE player SET yos=4,trade_eligible_date=NULL WHERE person_id=?').run(other.player_id);
    save.db.delete(contractYear).where(eq(contractYear.contractId, other.id)).run();
    for (const y of [2024, 2025, 2026]) save.db.insert(contractYear).values({ id: `fx-y-${y}`, contractId: other.id, teamId: 'CHI', ...vy(y, 3_000_000), isReimbursedMin: false }).run();
    const through = w.clock.evidenceAsOf, content = 'SYNTHETIC TEST fixed veteran, not actual League history';
    const row = (id: string, kind: string, payload: unknown, season: number | null = null) => ({ id, kind, payload, subjectId: other.player_id, contractId: other.id, season, effectiveAt: through, supersedesId: null, status: 'KNOWN', reason: null });
    importTrustedExtensionEvidence(save, { version: 1, source: { ref: 'fixture:fx', content, digest: sha(content) }, recordedAt: through, accolades: [], evidence: [
      row('FXH', 'CONTRACT_HISTORY', { playerId: other.player_id, teamId: 'CHI', originalExecutedOn: '2024-07-01', originalTermSeasons: [2024, 2025, 2026], latestExtension: null, latestRenegotiation: null, etoExercised: false, optionResolution: { kind: 'NO_OPTION' }, firstContractTeamId: 'CHI', firstContractSeason: 2022, movements: [], completionBird: 'FULL_BIRD', isCurrentUnterminatedContract: true, priorSeasonOpeners: [], coverage: { firstSeason: 2022, through, originalTerm: true, latestExtendedTerm: true, movements: true, renegotiations: true, options: true }, termYears: [2024, 2025, 2026].map(s => vy(s, 3_000_000)) }),
      row('FXS', 'SERVICE_HISTORY', { playerId: other.player_id, yosAtSigning: 4, yosAtExtensionStart: 5, completionBird: 'FULL_BIRD', firstSeason: 2022, through, creditPolicyRef: 'fixture:fx-service' }),
      row('FXM', 'MINIMUM_SALARY', { contractFirstSeason: 2024, payableSeason: 2027, contractYear: 4, yos: 5, amount: 2_000_000, scaleRef: 'fixture:fx-min' }, 2027),
    ] } as any);
    const salary = priced(other);
    submitExtensionOffer(save, { playerId: other.player_id, contractId: other.id, expectedVersion: readExtensions(save).stateVersion, firstSeason: 2027, salaries: [salary], idempotencyKey: 'fixed' });
    submitExtensionOffer(save, { ...w.terms(), idempotencyKey: 'dv' });
    advance(save, 'day');
    expect(save.sqlite.prepare('SELECT kind,status FROM extension_offer ORDER BY kind').all()).toEqual([{ kind: 'DESIGNATED', status: 'ACCEPTED' }, { kind: 'VETERAN', status: 'ACCEPTED' }]);
    const read = readAcceptedCommitments(save);
    expect(read.blockers).toEqual([]);
    expect(read.commitments.map(c => [c.agreement.data.kind, c.scheduleBasis]).sort()).toEqual([['DESIGNATED_VETERAN_PERCENT', 'ACCEPTANCE_FORECAST_PROVISIONAL'], ['STANDARD_VETERAN_FIXED', 'AGREED_FIXED_PROVISIONAL']]);
    const books = new SaveReader(save).teamContracts('CHI');
    expect(books.find(k => k.id === other.id)!.years.at(-1)).toMatchObject({ season: 2027, baseSalary: salary });
    expect(books.find(k => k.id === w.c.id)!.years.at(-1)).toMatchObject({ season: 2031 });
    expect(() => teamSigningState(save, 'CHI', 2026)).not.toThrow();
    // Both settle at the same rollover authority.
    expect(settle(save).map(r => r.outcome).sort()).toEqual(['RESOLVED', 'RESOLVED']);
  });

  it('corrupt percent agreement, award snapshot or forecast receipt surfaces EXTENSION_COMMITMENT_INVALID; restore re-validates', () => {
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
    expect(mutate('agreed_terms', v => { v.data.firstYearTerms.basisPoints = 3600; })).toContain('EXTENSION_COMMITMENT_INVALID');
    expect(mutate('agreed_terms', v => { v.data.awardSnapshot.awards[0].awardedAt = '2026-01-01T00:00:00.000Z'; })).toContain('EXTENSION_COMMITMENT_INVALID');
    expect(mutate('agreed_terms', v => { v.data.qualifyingAwardIds = ['not-an-award']; })).toContain('EXTENSION_COMMITMENT_INVALID');
    expect(mutate('agreed_terms', v => { v.data.agreedYears = []; })).toContain('EXTENSION_COMMITMENT_INVALID');
    expect(mutate('validation_snapshot', v => { v.data.acceptanceForecast.schedule[2].baseSalary += 1; })).toContain('EXTENSION_COMMITMENT_INVALID');
    expect(mutate('validation_snapshot', v => { v.data.acceptanceForecast.startFinancials.lf.cap += 1; })).toContain('EXTENSION_COMMITMENT_INVALID');
    expect(mutate('validation_snapshot', v => { delete v.data.acceptanceForecast; })).toContain('EXTENSION_COMMITMENT_INVALID');
    expect(readAcceptedCommitments(save).blockers).toEqual([]);
    // The fixed parser stays strict and refuses the percentage envelope.
    expect(() => parseFixedExtensionAgreement(JSON.parse(row.agreed_terms))).toThrow();
    expect(parseDesignatedPercentExtensionAgreement(JSON.parse(row.agreed_terms)).data.kind).toBe('DESIGNATED_VETERAN_PERCENT');
  });

  it('versioned willingness: percent decisions use their own model id and identical projected dollars; reads draw no RNG writes', () => {
    const w = world();
    const before = w.save.sqlite.prepare('SELECT total_changes() n').get();
    const input = { playerId: w.c.player_id, contractId: w.c.id, salaries: forecastSchedule(CAP27), clock: w.tomorrow };
    const a = evaluateExtensionWillingness(w.save, { ...input, model: EXTENSION_WILLINGNESS_PERCENT_MODEL });
    const b = evaluateExtensionWillingness(w.save, { ...input, model: EXTENSION_WILLINGNESS_PERCENT_MODEL });
    expect(a).toEqual(b);
    expect(a.seedKey).toContain(EXTENSION_WILLINGNESS_PERCENT_MODEL);
    expect(evaluateExtensionWillingness(w.save, input).seedKey).toContain(EXTENSION_WILLINGNESS_MODEL);
    expect(extensionDecisionId('p', 'c', '2026-10-16')).toBe(`extdec:p:c:2026-10-16:${EXTENSION_WILLINGNESS_MODEL}`);
    expect(w.save.sqlite.prepare('SELECT total_changes() n').get()).toEqual(before);
  });
});
