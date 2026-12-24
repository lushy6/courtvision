import { syntheticExtensionLeague, seededWindowPredecessor } from './syntheticExtensionLeague.fixture.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { addDays } from '@nba/core';
import { contractYear, leagueFinancials, openSaveDb, playoffSeries, saveMeta, season, type EvidenceContractYear, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { createSaveFromLeague } from '../save/newSave.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { cleanup, financialsRowFor, tempPath, track } from '../draft/testFixture.js';
import { advance } from '../season/loop.js';
import { advanceOffseason } from '../offseason/calendar.js';
import { offseasonSettings } from '../offseason/store.js';
import { SaveReader } from '../save/readModel.js';
import { seasonFinancials } from '../save/financials.js';
import { readAcceptedCommitments } from '../save/extensionCommitments.js';
import { extensionClock } from './extensionClock.js';
import { importTrustedExtensionEvidence, readEffectiveExtensionEvidence } from './extensionEvidence.js';
import { submitExtensionOffer } from './extensionOfferService.js';
import { readExtensions } from './extensionReadService.js';
import { evaluateExtensionWillingness } from './extensionDecisions.js';
import { reconcileAcceptedExtensionsInTransaction } from './extensionSettlement.js';
import { rosterCounts } from '../offseason/cpuFreeAgency.js';
import { cpuMinimumFill, cpuRosterTrim, rankTrimCandidates } from '../offseason/rosterTrim.js';
import { offseasonContext } from '../offseason/options.js';
import { executeTrade, inspect } from '../transactions/tradeService.js';

afterEach(cleanup);
const league = syntheticExtensionLeague(JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')));
const SOURCE = 'SYNTHETIC TEST SOURCE: extension settlement fixture, not real League facts.';
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const PRIOR = 5_000_000;
const year = (s: number, salary = PRIOR): EvidenceContractYear => ({ season: s, baseSalary: salary, capHit: salary, taxHit: salary, guaranteeType: 'FULL', guaranteeAmount: salary, optionType: 'NONE', optionExercised: null, likelyBonus: 0, unlikelyBonus: 0 });
const meta = (s: SaveHandle) => s.db.select().from(saveMeta).get()!;
const ext = (s: SaveHandle) => s.sqlite.prepare('SELECT * FROM contract_extension').get() as Record<string, any>;
const futureRows = (s: SaveHandle, contractId: string, from: number) => s.sqlite.prepare('SELECT id,season,team_id,base_salary FROM contract_year WHERE contract_id=? AND season>=? ORDER BY season').all(contractId, from) as Record<string, any>[];
const settle = (s: SaveHandle, seasonYear: number) => s.sqlite.transaction(() => reconcileAcceptedExtensionsInTransaction(s, seasonYear))();

/** Real league save; accepted through the real submit -> advance path (fixture adapted from extensionResponses.test.ts). */
function accepted(opts: { path?: string; offseason?: boolean; summer?: boolean } = {}) {
  const save = track(createSaveFromLeague(opts.path ?? ':memory:', league, { name: 'settlement', saveSeed: 41, userTeamId: 'CHI' }));
  if (opts.summer) save.db.update(saveMeta).set({ currentDate: '2026-07-10' }).run();
  if (opts.offseason) {
    save.db.update(saveMeta).set({ currentDate: '2027-06-20' }).run();
    save.db.insert(playoffSeries).values({ id: '2026-FINALS', season: 2026, round: 'FINALS', conference: null, highSeedTeamId: 'OKC', lowSeedTeamId: 'BOS', highSeed: 1, lowSeed: 1, bestOf: 7, format: '2-2-1-1-1', gameIds: [], highWins: 4, lowWins: 2, winnerTeamId: 'OKC' }).run();
    save.db.update(season).set({ phase: 'POST_FINALS_PRE_DRAFT' }).where(eq(season.season, 2026)).run();
  }
  const today = meta(save).currentDate, clock = extensionClock(today), cs = clock.signingCapYear, tomorrow = extensionClock(addDays(today, 1));
  const settings = meta(save).settings as any, off = settings.offseason ?? {};
  const financials = { ...(off.financials ?? {}) };
  for (const y of [cs, cs + 1, cs + 2, cs + 3])
    if (!save.sqlite.prepare('SELECT 1 FROM league_financials WHERE season=?').get(y) && !financials[String(y)]) financials[String(y)] = { ...financialsRowFor(y, []), isProjection: true };
  save.db.update(saveMeta).set({ settings: { ...settings, offseason: { ...off, financials } } }).run();
  const c = save.sqlite.prepare(`SELECT c.id,c.player_id FROM contract c JOIN roster_slot r ON r.player_id=c.player_id
    WHERE c.team_id='CHI' AND c.type='STANDARD' AND c.terminated_date IS NULL AND c.is_designated=0 AND c.conditional_max_clause=0 AND c.over38_adjust=0 AND c.offer_sheet_arenas_averaging=0
    AND r.slot_type='STANDARD' AND (SELECT count(*) FROM roster_slot x WHERE x.player_id=c.player_id)=1 ORDER BY c.id LIMIT 1`).get() as { id: string; player_id: string };
  save.db.delete(contractYear).where(eq(contractYear.contractId, c.id)).run();
  save.db.insert(contractYear).values({ id: 'settle-year', contractId: c.id, teamId: 'CHI', ...year(cs), isReimbursedMin: false }).run();
  const threshold = evaluateExtensionWillingness(save, { playerId: c.player_id, contractId: c.id, salaries: [1], clock: tomorrow }).draw.threshold;
  const average = Math.max(PRIOR, Math.ceil(threshold * 1.1 / 1000) * 1000);
  const through = clock.evidenceAsOf, seasons = [cs - 2, cs - 1, cs];
  const history = { playerId: c.player_id, teamId: 'CHI', originalExecutedOn: `${cs - 2}-07-01`, originalTermSeasons: seasons, latestExtension: null, latestRenegotiation: null, etoExercised: false, optionResolution: { kind: 'NO_OPTION' }, firstContractTeamId: 'CHI', firstContractSeason: cs - 2, movements: [], completionBird: 'FULL_BIRD', isCurrentUnterminatedContract: true, priorSeasonOpeners: [], coverage: { firstSeason: cs - 2, through, originalTerm: true, latestExtendedTerm: true, movements: true, renegotiations: true, options: true }, termYears: seasons.map(s => year(s)) };
  const service = { playerId: c.player_id, yosAtSigning: 2, yosAtExtensionStart: 5, completionBird: 'FULL_BIRD', firstSeason: cs - 2, through, creditPolicyRef: 'fixture:service' };
  const row = (id: string, kind: string, payload: unknown, subjectId: string = c.player_id, contractId: string | null = c.id, s: number | null = null) => ({ id, kind, subjectId, contractId, season: s, effectiveAt: through, supersedesId: seededWindowPredecessor(save,kind,s), status: 'KNOWN', payload, reason: null });
  importTrustedExtensionEvidence(save, { version: 1, source: { ref: 'fixture:settlement', content: SOURCE, digest: digest(SOURCE) }, recordedAt: through, accolades: [], evidence: [
    row('H', 'CONTRACT_HISTORY', history), row('S', 'SERVICE_HISTORY', service),
    row('AVG', 'ESTIMATED_AVERAGE', { season: cs, amount: average }, 'LEAGUE', null, cs),
    row('WIN', 'EXTENSION_WINDOWS', { offseasonStartAt: `${cs}-07-01T04:00:00.000Z`, regularSeasonStartAt: `${cs}-10-20T23:00:00.000Z`, rookieExtensionOpenAt: `${cs}-07-01T16:01:00.000Z`, rookieExtensionCloseAt: `${cs}-10-19T22:00:00.000Z`, lastCompletedRegularSeason: cs - 1, calendarVersion: 'fixture:calendar' }, 'LEAGUE', null, cs),
    row('MIN', 'MINIMUM_SALARY', { contractFirstSeason: cs - 2, payableSeason: cs + 1, contractYear: 4, yos: 5, amount: 2_000_000, scaleRef: 'fixture:minimum' }, c.player_id, c.id, cs + 1),
  ] as any });
  const high = Math.ceil(threshold * 1.05 / 1000) * 1000;
  submitExtensionOffer(save, { playerId: c.player_id, contractId: c.id, expectedVersion: readExtensions(save).stateVersion, firstSeason: cs + 1, salaries: [high, high], idempotencyKey: 'settle' });
  const draftDone = (_s: SaveHandle, y: number) => ({ year: y, complete: true, unresolvedPickIds: [] });
  if (opts.offseason) advanceOffseason(save, draftDone, 'day'); else advance(save, 'day');
  expect((save.sqlite.prepare('SELECT status FROM extension_offer').get() as { status: string }).status).toBe('ACCEPTED');
  expect(ext(save).resolution_state).toBe('PENDING_START_YEAR');
  return { save, c, cs, high, draftDone };
}

/** Move the save into the start season and add start-year authority (all synthetic fixture facts). */
function startYearAuthority(w: ReturnType<typeof accepted>, opts: { financials?: 'official' | 'projection' | 'lowMax'; service?: 'postStart' | 'forecastOnly' }) {
  const { save, c, cs } = w, first = cs + 1, date = `${first}-07-02`, at = extensionClock(date).evidenceAsOf;
  save.db.update(saveMeta).set({ currentDate: date }).run();
  if (opts.financials && opts.financials !== 'projection') {
    save.db.insert(season).values({ season: first, phase: 'TRAINING_CAMP_PRESEASON' }).run();
    const r = { ...financialsRowFor(first, []), isProjection: false };
    // lowMax: an official start-year maximum below the agreed first-year salary (salary must change => rebase rule).
    if (opts.financials === 'lowMax') r.maxPct = { '25': Math.floor(w.high / 2) / r.cap, '30': 0.3, '35': 0.35 };
    save.db.insert(leagueFinancials).values(r as any).run();
  }
  // postStart: trusted revision effective after the start season's offseason start (actual credit).
  // forecastOnly: a TRUSTED_IMPORT revision recorded BEFORE the start season asserting the start YOS (a forecast).
  const when = opts.service === 'postStart' ? at : opts.service === 'forecastOnly' ? extensionClock(`${first}-06-25`).evidenceAsOf : null;
  if (when) {
    const head = readEffectiveExtensionEvidence(save, { kind: 'SERVICE_HISTORY', subjectId: c.player_id, contractId: c.id, season: null }, when);
    expect(head.status).toBe('KNOWN');
    const content = `${SOURCE} ${opts.service} service`;
    importTrustedExtensionEvidence(save, { version: 1, source: { ref: `fixture:${opts.service}-service`, content, digest: digest(content) }, recordedAt: when, accolades: [], evidence: [
      { id: `S-${opts.service}`, kind: 'SERVICE_HISTORY', subjectId: c.player_id, contractId: c.id, season: null, effectiveAt: when, supersedesId: head.ref!, status: 'KNOWN', reason: null,
        payload: { playerId: c.player_id, yosAtSigning: 2, yosAtExtensionStart: 5, completionBird: 'FULL_BIRD', firstSeason: cs - 2, through: when, creditPolicyRef: 'fixture:official-service' } },
    ] } as any);
  }
}

describe('start-year settlement of accepted extensions (1B3G)', { timeout: 60_000 }, () => {
  it('SETTLEMENT_FINAL_V1: resolved agreements skip changed or unavailable authority and retain row integrity checks', () => {
    const w = accepted(), { save, c, cs } = w;
    startYearAuthority(w, { financials: 'official', service: 'postStart' });
    expect(settle(save, cs + 1)).toMatchObject([{ outcome: 'RESOLVED' }]);
    const before = { e: ext(save), rows: futureRows(save, c.id, cs + 1) };
    save.sqlite.prepare('UPDATE league_financials SET cap=cap+1000000 WHERE season=?').run(cs + 1);
    expect(settle(save, cs + 2)).toMatchObject([{ outcome: 'ALREADY_RESOLVED', diagnostics: [] }]);
    // An invalid authority instant would throw if the resolved agreement were replayed at all.
    expect(save.sqlite.transaction(() => reconcileAcceptedExtensionsInTransaction(save, cs + 2, { asOf: 'no-longer-needed' }))()).toMatchObject([{ outcome: 'ALREADY_RESOLVED', diagnostics: [] }]);
    expect({ e: ext(save), rows: futureRows(save, c.id, cs + 1) }).toEqual(before);
    save.sqlite.prepare('UPDATE contract_year SET cap_hit=cap_hit+1 WHERE contract_id=? AND season=?').run(c.id, cs + 1);
    expect(readAcceptedCommitments(save).blockers).toContainEqual(expect.objectContaining({ code: 'EXTENSION_COMMITMENT_INVALID' }));
  });

  it.each(['pending', 'resolved', 'resolved-historical'] as const)('EXTENSION_FOLLOWS_PLAYER_V1: real %s trade moves future books to the acquiring team only', state => {
    const w = accepted({ summer: true }), { save, c, cs, high } = w;
    if (state !== 'pending') {
      startYearAuthority(w, { financials: 'official', service: 'postStart' });
      expect(settle(save, cs + 1)).toMatchObject([{ outcome: 'RESOLVED' }]);
    }
    const capSeason = state === 'pending' ? cs : state === 'resolved' ? cs + 1 : cs + 2;
    if (state === 'resolved-historical') {
      save.db.insert(season).values({ season: capSeason, phase: 'REGULAR_SEASON_PRE_DEADLINE' }).run();
      save.db.insert(leagueFinancials).values({ ...financialsRowFor(capSeason, []), isProjection: false }).run();
    }
    save.db.update(saveMeta).set({ currentDate: `${capSeason + 1}-01-12` }).run();
    // SQLite's unqualified CURRENT_DATE is a clock keyword, even beside a same-named column.
    save.sqlite.function('current_date', () => '1900-01-01');
    save.db.update(season).set({ phase: 'REGULAR_SEASON_PRE_DEADLINE' }).run();
    // A salary-balanced fictional swap; executeTrade still requires a legal real inspection.
    const other = save.sqlite.prepare("SELECT c.id,c.player_id FROM contract c JOIN roster_slot r ON r.player_id=c.player_id JOIN contract_year y ON y.contract_id=c.id WHERE c.team_id='BOS' AND c.type='STANDARD' AND c.terminated_date IS NULL AND y.season=? AND r.slot_type='STANDARD' ORDER BY c.id LIMIT 1").get(capSeason) as { id: string; player_id: string };
    expect(other).toBeTruthy();
    const salary = state === 'pending' ? PRIOR : high;
    // Keep both fictional teams below owner limits, and give BOS a clear basketball reason to accept.
    save.sqlite.prepare("UPDATE contract_year SET base_salary=1000000,cap_hit=1000000,tax_hit=1000000,guarantee_amount=1000000 WHERE season=? AND contract_id IN (SELECT id FROM contract WHERE team_id IN ('CHI','BOS') AND id NOT IN (?,?))").run(capSeason, c.id, other.id);
    save.sqlite.prepare('UPDATE player_attributes SET current=90,potential=90 WHERE player_id=?').run(c.player_id);
    save.sqlite.prepare('UPDATE player_attributes SET current=35,potential=35 WHERE player_id=?').run(other.player_id);
    save.sqlite.prepare('UPDATE contract_year SET base_salary=?,cap_hit=?,tax_hit=?,guarantee_amount=? WHERE contract_id=? AND season=?').run(salary, salary, salary, salary, other.id, capSeason);
    save.sqlite.prepare('UPDATE player SET no_trade_clause=0,trade_eligible_date=NULL,aggregation_eligible_date=NULL WHERE person_id=?').run(other.player_id);
    const proposal = { teams: ['CHI', 'BOS'], assets: [{ kind: 'PLAYER' as const, playerId: c.player_id, from: 'CHI', to: 'BOS' }, { kind: 'PLAYER' as const, playerId: other.player_id, from: 'BOS', to: 'CHI' }] };
    const agreement = ext(save);
    save.sqlite.transaction(() => {
      const inspection = inspect(save, proposal);
      expect(inspection.preview.blockers).toEqual([]);
      expect(inspection.preview.validation.legal).toBe(true);
      expect(inspection.preview.committable).toBe(true);
      expect(inspection.ctx.players[c.player_id]!.contract.id).toBe(c.id);
      executeTrade(save, proposal, inspection, { tradeId: `H-${state}`, receipt: { fixture: 'H-transfer' }, timestamp: `${capSeason + 1}-01-12T17:00:00.000Z` });
    })();
    expect(readAcceptedCommitments(save, { contractId: c.id }).blockers, JSON.stringify({ owner: save.sqlite.prepare('SELECT team_id FROM contract WHERE id=?').get(c.id), other, rows: futureRows(save, c.id, cs), meta: meta(save).currentDate, capSeason })).toEqual([]);
    expect(readAcceptedCommitments(save, { contractId: c.id }).commitments[0]).toMatchObject({ teamId: 'BOS' });
    const reader = new SaveReader(save);
    expect(reader.teamContracts('CHI').find(k => k.id === c.id)).toBeUndefined();
    const years = reader.teamContracts('BOS').find(k => k.id === c.id)!.years;
    for (const s of [cs + 1, cs + 2]) expect(years.filter(y => y.season === s)).toMatchObject([{ baseSalary: high }]);
    expect(ext(save)).toEqual(agreement);
    expect(futureRows(save, c.id, cs + 1).map(y => y.team_id)).toEqual(state === 'pending' ? [] : state === 'resolved' ? ['BOS', 'BOS'] : ['CHI', 'BOS']);
  });

  it.each(['pending', 'resolved'] as const)('CPU %s extension occupies one roster place: no extra minimum fill; trim preserves the obligation', state => {
    const w = accepted(), { save, c, cs } = w;
    if (state === 'resolved') {
      startYearAuthority(w, { financials: 'official', service: 'postStart' });
      expect(settle(save, cs + 1)).toMatchObject([{ outcome: 'RESOLVED' }]);
    }
    expect(rankTrimCandidates(save, 'CHI', cs + 1).ranked.some(k => k.contractId === c.id)).toBe(false);
    // Move this already-accepted fictional world to CPU management for the roster consumers.
    save.db.update(saveMeta).set({ userTeamId: 'BOS' }).run();
    const keep = save.sqlite.prepare("SELECT id,player_id FROM contract WHERE team_id='CHI' AND terminated_date IS NULL AND type!='TWO_WAY' AND id!=? ORDER BY id LIMIT 13").all(c.id) as { id: string; player_id: string }[];
    expect(keep).toHaveLength(13);
    save.sqlite.prepare("DELETE FROM contract_year WHERE season=? AND contract_id IN (SELECT id FROM contract WHERE team_id='CHI' AND id!=?)").run(cs + 1, c.id);
    for (const k of keep) save.db.insert(contractYear).values({ id: `H-count-${k.id}`, contractId: k.id, teamId: 'CHI', ...year(cs + 1), isReimbursedMin: false }).run();
    expect(rosterCounts(save, cs + 1).get('CHI')).toEqual({ standard: 14, twoWay: 0 });
    // A date inside the filled cap year: other short CPU teams now sign generated replacement free agents (ruling 2026-11-14 (b)).
    const ctx = { ...offseasonContext(save), season: cs, nextSeason: cs + 1, date: `${cs + 1}-09-30` };
    const filled = save.sqlite.transaction(() => cpuMinimumFill(save, ctx))();
    expect(filled.fills.filter(f => f.teamId === 'CHI')).toEqual([]);
    expect(filled.shortAfterFill.filter(f => f.teamId === 'CHI')).toEqual([]);
    // Extra contract identity for one player must never create an extra roster place.
    const duplicate = { ...save.sqlite.prepare('SELECT * FROM contract WHERE id=?').get(keep[0]!.id) as Record<string, any>, id: 'H-duplicate' };
    const cols = Object.keys(duplicate);
    save.sqlite.prepare(`INSERT INTO contract (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...Object.values(duplicate));
    save.db.insert(contractYear).values({ id: 'H-duplicate-year', contractId: 'H-duplicate', teamId: 'CHI', ...year(cs + 1), isReimbursedMin: false }).run();
    expect(rosterCounts(save, cs + 1).get('CHI')).toEqual({ standard: 14, twoWay: 0 });
    expect(rankTrimCandidates(save, 'CHI', cs + 1).standard).toBe(14);
    expect(rankTrimCandidates(save, 'CHI', cs + 1).ranked.some(k => k.contractId === c.id)).toBe(false);
    expect(save.sqlite.transaction(() => cpuRosterTrim(save, ctx))().cuts.filter(k => k.teamId === 'CHI')).toEqual([]);
    expect(readAcceptedCommitments(save).blockers).toEqual([]);
  });

  it.skip('CPU trim reports an over-limit roster when accepted guarantees and rookie protections prevent a safe cut', () => {
    const w = accepted(), { save, c, cs } = w;
    save.db.update(saveMeta).set({ userTeamId: 'BOS' }).run();
    const others = save.sqlite.prepare("SELECT id FROM contract WHERE team_id='CHI' AND terminated_date IS NULL AND type!='TWO_WAY' AND id!=? ORDER BY id LIMIT 15").all(c.id) as { id: string }[];
    for (const k of save.sqlite.prepare("SELECT id,player_id FROM contract WHERE team_id='BOS' AND terminated_date IS NULL AND type='STANDARD' ORDER BY id LIMIT 2").all() as { id: string; player_id: string }[]) {
      save.sqlite.prepare("UPDATE contract SET team_id='CHI' WHERE id=?").run(k.id);
      save.sqlite.prepare("UPDATE contract_year SET team_id='CHI' WHERE contract_id=?").run(k.id);
      save.sqlite.prepare("UPDATE roster_slot SET team_id='CHI' WHERE player_id=?").run(k.player_id);
      others.push({ id: k.id });
    }
    expect(others).toHaveLength(15);
    save.sqlite.prepare("DELETE FROM contract_year WHERE season=? AND contract_id IN (SELECT id FROM contract WHERE team_id='CHI' AND id!=?)").run(cs + 1, c.id);
    for (const k of others) {
      save.sqlite.prepare("UPDATE contract SET type='ROOKIE_SCALE',start_season=? WHERE id=?").run(cs + 1, k.id);
      save.db.insert(contractYear).values({ id: `H-protected-${k.id}`, contractId: k.id, teamId: 'CHI', ...year(cs + 1), isReimbursedMin: false }).run();
    }
    const before = ext(save);
    const result = save.sqlite.transaction(() => cpuRosterTrim(save, { ...offseasonContext(save), season: cs, nextSeason: cs + 1 }))();
    expect(result.cuts.filter(k => k.teamId === 'CHI')).toEqual([]);
    expect(result.overLimitAfterTrim).toContainEqual({ teamId: 'CHI', standard: 16, reason: expect.stringContaining('accepted extension') });
    expect(ext(save)).toEqual(before);
    expect(readAcceptedCommitments(save).blockers).toEqual([]);
  });

  it('official start-year financials + post-start trusted service + cited minimum => RESOLVED, rows once, idempotent across reopen', () => {
    const path = tempPath();
    const w = accepted({ path }), { c, cs, high } = w;
    let save = w.save;
    startYearAuthority(w, { financials: 'official', service: 'postStart' });
    const [r] = settle(save, cs + 1);
    expect(r).toMatchObject({ outcome: 'RESOLVED', before: 'PENDING_START_YEAR', after: 'RESOLVED', diagnostics: [] });
    const e = ext(save);
    expect(e.resolution_state).toBe('RESOLVED');
    expect(JSON.parse(e.resolved_schedule)).toEqual(JSON.parse(e.agreed_terms).data.agreedYears);
    expect(e.financial_authority_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(futureRows(save, c.id, cs + 1)).toEqual([cs + 1, cs + 2].map(s => ({ id: `${e.id}:year:${s}`, season: s, team_id: 'CHI', base_salary: high })));
    expect(readAcceptedCommitments(save, { contractId: c.id }).blockers).toEqual([]);
    const books = new SaveReader(save).teamContracts('CHI').find(k => k.id === c.id)!;
    for (const s of [cs + 1, cs + 2]) expect(books.years.filter(y => y.season === s)).toHaveLength(1);
    const snapshot = () => ({ e: ext(save), rows: futureRows(save, c.id, cs + 1) });
    const before = snapshot();
    expect(settle(save, cs + 1)).toMatchObject([{ outcome: 'ALREADY_RESOLVED', diagnostics: [] }]);
    expect(snapshot()).toEqual(before);
    save.close();
    save = track(openSaveDb(path));
    expect(settle(save, cs + 1)).toMatchObject([{ outcome: 'ALREADY_RESOLVED' }]);
    expect(snapshot()).toEqual(before);
    expect(readAcceptedCommitments(save, { contractId: c.id }).blockers).toEqual([]);
  });

  it('projection financials stay unresolved with an actionable diagnostic and no rows', () => {
    const w = accepted(), { save, c, cs } = w;
    startYearAuthority(w, { financials: 'projection', service: 'postStart' });
    const [r] = settle(save, cs + 1);
    expect(r).toMatchObject({ outcome: 'UNRESOLVED', after: 'PENDING_START_YEAR' });
    expect(r!.diagnostics.map(d => d.code)).toEqual(['EXTENSION_START_YEAR_FINANCIALS_PROJECTION']);
    expect(futureRows(save, c.id, cs + 1)).toEqual([]);
    expect(ext(save).resolution_state).toBe('PENDING_START_YEAR');
  });

  it('only the pre-start service forecast is not credit: stays unresolved', () => {
    const w = accepted(), { save, c, cs } = w;
    startYearAuthority(w, { financials: 'official', service: 'forecastOnly' });
    const [r] = settle(save, cs + 1);
    expect(r).toMatchObject({ outcome: 'UNRESOLVED', after: 'PENDING_START_YEAR' });
    expect(r!.diagnostics.map(d => d.code)).toEqual(['EXTENSION_START_YEAR_SERVICE_UNAVAILABLE']);
    expect(r!.diagnostics[0]!.detail).toMatch(/forecast is not credit/);
    expect(futureRows(save, c.id, cs + 1)).toEqual([]);
  });

  it('an official first-year salary different from the agreed salary BLOCKS with the rebase diagnostic', () => {
    const w = accepted(), { save, c, cs } = w;
    startYearAuthority(w, { financials: 'lowMax', service: 'postStart' });
    const [r] = settle(save, cs + 1);
    expect(r).toMatchObject({ outcome: 'BLOCKED', before: 'PENDING_START_YEAR', after: 'BLOCKED' });
    expect(r!.diagnostics.map(d => d.code)).toEqual(['EXTENSION_SCHEDULE_REBASE_RULE_REQUIRED']);
    expect(ext(save)).toMatchObject({ resolution_state: 'BLOCKED', resolved_schedule: null, financial_authority_hash: null });
    expect(futureRows(save, c.id, cs + 1)).toEqual([]);
    expect(readAcceptedCommitments(save, { contractId: c.id }).blockers).toEqual([]);
  });

  it('locked rollover financials from a different season are refused explicitly without materializing years', () => {
    const w = accepted(), { save, c, cs } = w;
    startYearAuthority(w, { financials: 'official', service: 'postStart' });
    save.sqlite.prepare('UPDATE player SET yos=4 WHERE person_id=?').run(c.player_id);
    const f = seasonFinancials(save, cs + 1);
    if (!f.ok) throw new Error('Expected fixture financial authority');
    const before = ext(save);
    const out = save.sqlite.transaction(() => reconcileAcceptedExtensionsInTransaction(save, cs + 1, {
      rollover: { endingSeason: cs, lockedFinancials: { ...f, lf: { ...f.lf, season: cs + 2 } } },
    }))();
    expect(out).toMatchObject([{ outcome: 'UNRESOLVED', after: 'PENDING_START_YEAR' }]);
    expect(out[0]!.diagnostics).toContainEqual({ code: 'EXTENSION_START_YEAR_FINANCIALS_SEASON_MISMATCH', detail: expect.stringContaining(`expected ${cs + 1}`) });
    expect(ext(save)).toEqual(before);
    expect(futureRows(save, c.id, cs + 1)).toEqual([]);
  });

  it('conflicting trusted post-start service and simulated rollover YOS leave the accepted commitment unchanged', () => {
    const w = accepted(), { save, c, cs } = w;
    startYearAuthority(w, { financials: 'official', service: 'postStart' });
    // The trusted revision says 5; the actual rollover population includes this player and writes 6.
    save.sqlite.prepare('UPDATE player SET yos=5 WHERE person_id=?').run(c.player_id);
    const before = ext(save);
    const out = save.sqlite.transaction(() => reconcileAcceptedExtensionsInTransaction(save, cs + 1, { rollover: { endingSeason: cs } }))();
    expect(out).toMatchObject([{ outcome: 'UNRESOLVED', after: 'PENDING_START_YEAR' }]);
    expect(out[0]!.diagnostics).toEqual([{ code: 'EXTENSION_START_YEAR_SERVICE_CONFLICT', detail: expect.stringMatching(/says 5 YOS but the rollover writes 6/) }]);
    expect(ext(save)).toEqual(before);
    expect(futureRows(save, c.id, cs + 1)).toEqual([]);
    expect(save.sqlite.prepare('SELECT yos FROM player WHERE person_id=?').get(c.player_id)).toEqual({ yos: 5 });
  });

  it('transaction-level RAISE(ROLLBACK) aborts settlement and the caller without any autocommitted continuation', () => {
    const path = tempPath(), w = accepted({ path }), { save, c, cs } = w;
    startYearAuthority(w, { financials: 'official', service: 'postStart' });
    save.sqlite.exec(`CREATE TRIGGER rollback_year BEFORE INSERT ON contract_year WHEN NEW.season=${cs + 2} BEGIN SELECT RAISE(ROLLBACK,'injected transaction rollback'); END;`);
    const before = { e: ext(save), rows: futureRows(save, c.id, cs + 1), meta: meta(save) };
    let failure: unknown;
    try { save.sqlite.transaction(() => {
      save.sqlite.prepare("UPDATE save_meta SET name='uncommitted-caller-before'").run();
      reconcileAcceptedExtensionsInTransaction(save, cs + 1);
      // Swallowing the rollback would run this write in autocommit mode.
      save.sqlite.prepare("UPDATE save_meta SET name='incorrect-autocommitted-continuation'").run();
    })(); } catch (error) { failure = error; }
    expect(save.sqlite.inTransaction).toBe(false);
    save.close();
    const reopened = track(openSaveDb(path));
    expect({ e: ext(reopened), rows: futureRows(reopened, c.id, cs + 1), meta: meta(reopened) }).toEqual(before);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('injected transaction rollback');
  });

  it('failure injection on contract_year insert: no partial rows, commitment unchanged, caller transaction alive', () => {
    const w = accepted(), { save, c, cs } = w;
    startYearAuthority(w, { financials: 'official', service: 'postStart' });
    save.sqlite.exec(`CREATE TRIGGER inject_year BEFORE INSERT ON contract_year WHEN NEW.season=${cs + 2} BEGIN SELECT RAISE(ABORT,'injected contract_year failure'); END;`);
    const before = ext(save);
    const out = save.sqlite.transaction(() => {
      const r = reconcileAcceptedExtensionsInTransaction(save, cs + 1);
      expect(save.sqlite.inTransaction).toBe(true);
      save.sqlite.prepare("UPDATE save_meta SET name='caller-still-alive'").run();
      return r;
    })();
    expect(out).toMatchObject([{ outcome: 'ERROR', after: 'PENDING_START_YEAR' }]);
    expect(out[0]!.diagnostics[0]!.detail).toMatch(/injected contract_year failure/);
    expect(futureRows(save, c.id, cs + 1)).toEqual([]);
    expect(ext(save)).toEqual(before);
    expect(meta(save).name).toBe('caller-still-alive');
  });

  it('materialization the canonical books reject is rolled back and recorded BLOCKED with the reason', () => {
    const w = accepted(), { save, c, cs } = w;
    startYearAuthority(w, { financials: 'official', service: 'postStart' });
    // Corrupt what lands on disk so readAcceptedCommitments' exact-equality verification fails after the inserts.
    save.sqlite.exec(`CREATE TRIGGER corrupt_year AFTER INSERT ON contract_year WHEN NEW.season=${cs + 2} BEGIN UPDATE contract_year SET cap_hit=cap_hit+1 WHERE id=NEW.id; END;`);
    const [r] = settle(save, cs + 1);
    expect(r).toMatchObject({ outcome: 'BLOCKED', after: 'BLOCKED' });
    expect(r!.diagnostics[0]).toMatchObject({ code: 'EXTENSION_SETTLEMENT_REJECTED_BY_BOOKS', detail: expect.stringContaining('EXTENSION_COMMITMENT_INVALID') });
    expect(futureRows(save, c.id, cs + 1)).toEqual([]);
    expect(ext(save)).toMatchObject({ resolution_state: 'BLOCKED', resolved_schedule: null, financial_authority_hash: null, resolved_at: null });
  });

  it('expiry protection: through real offseason days past July 1 the accepted player gets no FA, cap hold or QO and keeps his slot', () => {
    const w = accepted({ offseason: true }), { save, c } = w;
    for (let i = 0; i < 13 && meta(save).currentDate < '2027-07-03'; i++) advanceOffseason(save, w.draftDone, 'day');
    expect(meta(save).currentDate >= '2027-07-02').toBe(true);
    expect(save.sqlite.prepare('SELECT count(*) n FROM free_agent WHERE player_id=?').get(c.player_id)).toEqual({ n: 0 });
    expect(save.sqlite.prepare('SELECT count(*) n FROM cap_hold WHERE player_id=?').get(c.player_id)).toEqual({ n: 0 });
    expect(Object.values(offseasonSettings(save).qualifyingOffers ?? {}).filter((q: any) => JSON.stringify(q).includes(c.player_id))).toEqual([]);
    expect(save.sqlite.prepare("SELECT team_id,slot_type FROM roster_slot WHERE player_id=?").all(c.player_id)).toEqual([{ team_id: 'CHI', slot_type: 'STANDARD' }]);
    expect(save.sqlite.prepare('SELECT terminated_date,team_id FROM contract WHERE id=?').get(c.id)).toEqual({ terminated_date: null, team_id: 'CHI' });
    expect(readAcceptedCommitments(save, { contractId: c.id }).blockers).toEqual([]);
  });
});
