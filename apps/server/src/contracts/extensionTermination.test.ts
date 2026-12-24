import { syntheticExtensionLeague, seededWindowPredecessor } from './syntheticExtensionLeague.fixture.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addDays, Rng } from '@nba/core';
import { contract, contractYear, leagueFinancials, openSaveDb, playoffSeries, saveMeta, season, type EvidenceContractYear, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { createSaveFromLeague } from '../save/newSave.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { cleanup, financialsRowFor, tempPath, track } from '../draft/testFixture.js';
import { advance } from '../season/loop.js';
import { advanceOffseason } from '../offseason/calendar.js';
import { readAcceptedCommitments } from '../save/extensionCommitments.js';
import { extensionClock } from './extensionClock.js';
import { importTrustedExtensionEvidence, readEffectiveExtensionEvidence } from './extensionEvidence.js';
import { submitExtensionOffer } from './extensionOfferService.js';
import { readExtensions } from './extensionReadService.js';
import { evaluateExtensionWillingness } from './extensionDecisions.js';
import { reconcileAcceptedExtensionsInTransaction } from './extensionSettlement.js';
import { waiveContract, waivePreview, teamWaiveOptions } from '../roster/waive.js';
import { waiveBeforeSeason } from '../offseason/rosterTrim.js';
import { offseasonContext } from '../offseason/options.js';
import { evaluateRetirements } from '../retirement/service.js';

afterEach(() => { vi.restoreAllMocks(); cleanup(); });
const league = syntheticExtensionLeague(JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')));
const SOURCE = 'SYNTHETIC TEST SOURCE: extension termination fixture, not real League facts.';
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const PRIOR = 5_000_000;
const year = (s: number, salary = PRIOR): EvidenceContractYear => ({ season: s, baseSalary: salary, capHit: salary, taxHit: salary, guaranteeType: 'FULL', guaranteeAmount: salary, optionType: 'NONE', optionExercised: null, likelyBonus: 0, unlikelyBonus: 0 });
const meta = (s: SaveHandle) => s.db.select().from(saveMeta).get()!;
const ext = (s: SaveHandle) => s.sqlite.prepare('SELECT * FROM contract_extension').get() as Record<string, any>;
const settle = (s: SaveHandle, seasonYear: number) => s.sqlite.transaction(() => reconcileAcceptedExtensionsInTransaction(s, seasonYear))();
/** Real league save; accepted through the real submit -> advance path (fixture adapted from extensionResponses.test.ts). */
function accepted(opts: { path?: string; offseason?: boolean; summer?: boolean; farFuture?: boolean } = {}) {
  const save = track(createSaveFromLeague(opts.path ?? ':memory:', league, { name: 'settlement', saveSeed: 41, userTeamId: 'CHI' }));
  if (opts.summer || opts.farFuture) save.db.update(saveMeta).set({ currentDate: '2026-07-10' }).run();
  if (opts.offseason) {
    save.db.update(saveMeta).set({ currentDate: '2027-06-20' }).run();
    save.db.insert(playoffSeries).values({ id: '2026-FINALS', season: 2026, round: 'FINALS', conference: null, highSeedTeamId: 'OKC', lowSeedTeamId: 'BOS', highSeed: 1, lowSeed: 1, bestOf: 7, format: '2-2-1-1-1', gameIds: [], highWins: 4, lowWins: 2, winnerTeamId: 'OKC' }).run();
    save.db.update(season).set({ phase: 'POST_FINALS_PRE_DRAFT' }).where(eq(season.season, 2026)).run();
  }
  const today = meta(save).currentDate, clock = extensionClock(today), cs = clock.signingCapYear, tomorrow = extensionClock(addDays(today, 1));
  const first = cs + (opts.farFuture ? 2 : 1);
  const settings = meta(save).settings as any, off = settings.offseason ?? {};
  const financials = { ...(off.financials ?? {}) };
  for (const y of [cs, cs + 1, cs + 2, cs + 3])
    if (!save.sqlite.prepare('SELECT 1 FROM league_financials WHERE season=?').get(y) && !financials[String(y)]) financials[String(y)] = { ...financialsRowFor(y, []), isProjection: true };
  save.db.update(saveMeta).set({ settings: { ...settings, offseason: { ...off, financials } } }).run();
  const c = save.sqlite.prepare(`SELECT c.id,c.player_id FROM contract c JOIN roster_slot r ON r.player_id=c.player_id
    WHERE c.team_id='CHI' AND c.type='STANDARD' AND c.terminated_date IS NULL AND c.is_designated=0 AND c.conditional_max_clause=0 AND c.over38_adjust=0 AND c.offer_sheet_arenas_averaging=0
    AND r.slot_type='STANDARD' AND (SELECT count(*) FROM roster_slot x WHERE x.player_id=c.player_id)=1 ORDER BY c.id LIMIT 1`).get() as { id: string; player_id: string };
  save.db.delete(contractYear).where(eq(contractYear.contractId, c.id)).run();
  for (let s = cs; s < first; s++) save.db.insert(contractYear).values({ id: `settle-year-${s}`, contractId: c.id, teamId: 'CHI', ...year(s), isReimbursedMin: false }).run();
  const threshold = evaluateExtensionWillingness(save, { playerId: c.player_id, contractId: c.id, salaries: [1], clock: tomorrow }).draw.threshold;
  const average = Math.max(PRIOR, Math.ceil(threshold * 1.1 / 1000) * 1000);
  const through = clock.evidenceAsOf, seasons = Array.from({ length: first - cs + 2 }, (_, i) => cs - 2 + i);
  const history = { playerId: c.player_id, teamId: 'CHI', originalExecutedOn: `${cs - 2}-07-01`, originalTermSeasons: seasons, latestExtension: null, latestRenegotiation: null, etoExercised: false, optionResolution: { kind: 'NO_OPTION' }, firstContractTeamId: 'CHI', firstContractSeason: cs - 2, movements: [], completionBird: 'FULL_BIRD', isCurrentUnterminatedContract: true, priorSeasonOpeners: [], coverage: { firstSeason: cs - 2, through, originalTerm: true, latestExtendedTerm: true, movements: true, renegotiations: true, options: true }, termYears: seasons.map(s => year(s)) };
  const service = { playerId: c.player_id, yosAtSigning: 2, yosAtExtensionStart: first - cs + 4, completionBird: 'FULL_BIRD', firstSeason: cs - 2, through, creditPolicyRef: 'fixture:service' };
  const row = (id: string, kind: string, payload: unknown, subjectId: string = c.player_id, contractId: string | null = c.id, s: number | null = null) => ({ id, kind, subjectId, contractId, season: s, effectiveAt: through, supersedesId: seededWindowPredecessor(save,kind,s), status: 'KNOWN', payload, reason: null });
  importTrustedExtensionEvidence(save, { version: 1, source: { ref: 'fixture:settlement', content: SOURCE, digest: digest(SOURCE) }, recordedAt: through, accolades: [], evidence: [
    row('H', 'CONTRACT_HISTORY', history), row('S', 'SERVICE_HISTORY', service),
    row('AVG', 'ESTIMATED_AVERAGE', { season: cs, amount: average }, 'LEAGUE', null, cs),
    row('WIN', 'EXTENSION_WINDOWS', { offseasonStartAt: `${cs}-07-01T04:00:00.000Z`, regularSeasonStartAt: `${cs}-10-20T23:00:00.000Z`, rookieExtensionOpenAt: `${cs}-07-01T16:01:00.000Z`, rookieExtensionCloseAt: `${cs}-10-19T22:00:00.000Z`, lastCompletedRegularSeason: cs - 1, calendarVersion: 'fixture:calendar' }, 'LEAGUE', null, cs),
    row('MIN', 'MINIMUM_SALARY', { contractFirstSeason: cs - 2, payableSeason: first, contractYear: first - cs + 3, yos: first - cs + 4, amount: 2_000_000, scaleRef: 'fixture:minimum' }, c.player_id, c.id, first),
  ] as any });
  const high = Math.ceil(threshold * 1.05 / 1000) * 1000;
  submitExtensionOffer(save, { playerId: c.player_id, contractId: c.id, expectedVersion: readExtensions(save).stateVersion, firstSeason: first, salaries: [high, high], idempotencyKey: 'settle' });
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
        payload: { playerId: c.player_id, yosAtSigning: 2, yosAtExtensionStart: first - cs + 4, completionBird: 'FULL_BIRD', firstSeason: cs - 2, through: when, creditPolicyRef: 'fixture:official-service' } },
    ] } as any);
  }
}


// Snapshot all persistent tables, including settings/checkpoints and any side effect a refused writer could create.
function snapshot(save: SaveHandle) {
  const tables = save.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  return JSON.stringify(tables.map(({ name }) => [name, save.sqlite.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));
}
function sharedWaive(w: ReturnType<typeof accepted>) {
  return w.save.sqlite.transaction(() => waiveBeforeSeason(w.save, offseasonContext(w.save), {
    teamId: 'CHI', playerId: w.c.player_id, contractId: w.c.id, tier: 3, ovr: 0, potential: 0, guaranteedRemaining: 0,
  }, 'direct guard bypass regression'))();
}
function prepareRetirement(w: ReturnType<typeof accepted>, withControl: boolean) {
  const { save, c } = w;
  // Isolate actual hazard draws: preserve the real league fixture and skip unrelated active players.
  save.sqlite.prepare('UPDATE player SET retired_season=2025 WHERE person_id<>?').run(c.player_id);
  save.sqlite.prepare("UPDATE person SET birth_date='1970-01-01' WHERE id=?").run(c.player_id);
  if (withControl) {
    save.sqlite.exec(`INSERT INTO person(id,first_name,last_name,birth_date,nationality,kind) VALUES('retire-control','Ordinary','Control','1970-01-01','["USA"]','PLAYER')`);
    save.sqlite.exec(`INSERT INTO player(person_id,positions,yos,no_trade_clause,injury_status) VALUES('retire-control','["PG"]',20,0,'HEALTHY')`);
  }
}

describe('accepted extension termination refusal (1B3I2)', { timeout: 60_000 }, () => {
  it.each(['pending', 'resolved', 'far-future', 'malformed', 'missing-source'] as const)('user preview, options and commit refuse %s authority before any write', state => {
    const w = accepted({ farFuture: state === 'far-future' }), { save, c, cs } = w;
    if (state === 'resolved') {
      startYearAuthority(w, { financials: 'official', service: 'postStart' });
      expect(settle(save, cs + 1)).toMatchObject([{ outcome: 'RESOLVED' }]);
    }
    if (state === 'malformed') save.sqlite.prepare("UPDATE contract_extension SET agreed_terms='{}'").run();
    if (state === 'missing-source') {
      const agreement = JSON.parse(ext(save).agreed_terms), original = JSON.parse(ext(save).original_term_snapshot);
      const old = agreement.data.originalTerm.historyId;
      agreement.data.originalTerm.historyId = 'missing-source';
      agreement.data.evidenceIds = agreement.data.evidenceIds.map((id: string) => id === old ? 'missing-source' : id);
      original.data.originalTerm.historyId = 'missing-source';
      save.sqlite.prepare('UPDATE contract_extension SET agreed_terms=?,original_term_snapshot=?,evidence_ids=?').run(JSON.stringify(agreement), JSON.stringify(original), JSON.stringify(agreement.data.evidenceIds));
    }
    const before = snapshot(save);
    for (const call of [() => waivePreview(save, c.id), () => waiveContract(save, c.id)]) {
      expect(call).toThrowError(expect.objectContaining({ code: 'ACCEPTED_EXTENSION_TERMINATION_UNSUPPORTED', statusCode: 422 }));
      expect(snapshot(save)).toBe(before);
    }
    expect(teamWaiveOptions(save, 'CHI')!.players.find(p => p.playerId === c.player_id)).toMatchObject({ waivable: false, reason: expect.stringMatching(/accepted extension/i) });
    expect(snapshot(save)).toBe(before);
  });

  it.each(['pending', 'resolved', 'malformed'] as const)('direct shared waiver cannot bypass %s accepted guarantee protection', state => {
    const w = accepted(), { save, cs } = w;
    if (state === 'resolved') {
      startYearAuthority(w, { financials: 'official', service: 'postStart' });
      expect(settle(save, cs + 1)).toMatchObject([{ outcome: 'RESOLVED' }]);
    }
    if (state === 'malformed') save.sqlite.prepare("UPDATE contract_extension SET agreed_terms='{}'").run();
    const before = snapshot(save);
    expect(() => sharedWaive(w)).toThrowError(expect.objectContaining({ code: 'ACCEPTED_EXTENSION_TERMINATION_UNSUPPORTED' }));
    expect(snapshot(save)).toBe(before);
  });

  it('reopened waiver retries preserve the same accepted obligation and exact state', () => {
    const path = tempPath(), w = accepted({ path }), before = snapshot(w.save);
    expect(() => waiveContract(w.save, w.c.id)).toThrowError(expect.objectContaining({ code: 'ACCEPTED_EXTENSION_TERMINATION_UNSUPPORTED' }));
    w.save.close();
    const save = track(openSaveDb(path));
    expect(() => waiveContract(save, w.c.id)).toThrowError(expect.objectContaining({ code: 'ACCEPTED_EXTENSION_TERMINATION_UNSUPPORTED' }));
    expect(snapshot(save)).toBe(before);
  });

  it('a second live contract cannot bypass accepted player protection through the shared waiver', () => {
    const w = accepted(), { save, c } = w;
    const original = save.db.select().from(contract).where(eq(contract.id, c.id)).get()!;
    const otherId = `${c.id}-other`;
    save.db.insert(contract).values({ ...original, id: otherId }).run();
    expect(readAcceptedCommitments(save).blockers).toEqual([]);
    const before = snapshot(save);
    expect(() => save.sqlite.transaction(() => waiveBeforeSeason(save, offseasonContext(save), {
      teamId: 'CHI', playerId: c.player_id, contractId: otherId, tier: 3, ovr: 0, potential: 0, guaranteedRemaining: 0,
    }, 'second contract bypass regression'))()).toThrowError(expect.objectContaining({ code: 'ACCEPTED_EXTENSION_TERMINATION_UNSUPPORTED' }));
    expect(snapshot(save)).toBe(before);
  });

  it('due pending extension remains visible and refused without a materialized current year', () => {
    const w = accepted(), { save, c, cs } = w;
    save.db.update(saveMeta).set({ currentDate: `${cs + 1}-07-10` }).run();
    expect(save.sqlite.prepare('SELECT 1 FROM contract_year WHERE contract_id=? AND season>=?').get(c.id, cs + 1)).toBeUndefined();
    const before = snapshot(save);
    expect(() => waivePreview(save, c.id)).toThrowError(expect.objectContaining({ code: 'ACCEPTED_EXTENSION_TERMINATION_UNSUPPORTED', statusCode: 422 }));
    expect(() => waiveContract(save, c.id)).toThrowError(expect.objectContaining({ code: 'ACCEPTED_EXTENSION_TERMINATION_UNSUPPORTED', statusCode: 422 }));
    expect(teamWaiveOptions(save, 'CHI')!.players.find(p => p.playerId === c.player_id)).toMatchObject({
      contractId: c.id, waivable: false, reason: expect.stringMatching(/accepted extension/i),
    });
    expect(snapshot(save)).toBe(before);
  });

  it.each(['pending', 'resolved', 'far-future', 'malformed'] as const)('retirement defers %s accepted player before any RNG or persistence write', state => {
    const w = accepted({ farFuture: state === 'far-future' }), { save, c, cs } = w;
    if (state === 'resolved') {
      startYearAuthority(w, { financials: 'official', service: 'postStart' });
      expect(settle(save, cs + 1)).toMatchObject([{ outcome: 'RESOLVED' }]);
    }
    if (state === 'malformed') save.sqlite.prepare("UPDATE contract_extension SET agreed_terms='{}'").run();
    prepareRetirement(w, false);
    const before = snapshot(save), draw = vi.spyOn(Rng.prototype, 'chance');
    const result = save.sqlite.transaction(() => evaluateRetirements(save, cs, meta(save).currentDate, 42))();
    expect(result).toMatchObject({ evaluatedCount: 1, retiredCount: 0, retirements: [], deferrals: [{ playerId: c.player_id, code: 'ACCEPTED_EXTENSION_TERMINATION_UNSUPPORTED' }] });
    expect(draw).not.toHaveBeenCalled();
    expect(snapshot(save)).toBe(before);
  });

  it('orphaned accepted authority defers its offer player without any retirement draw or write', () => {
    const w = accepted(), { save, c, cs } = w;
    prepareRetirement(w, false);
    // Reproduce corrupt persistence while retaining the accepted receipt and its real player identity.
    save.sqlite.pragma('foreign_keys = OFF');
    save.sqlite.prepare('DELETE FROM contract WHERE id=?').run(c.id);
    save.sqlite.pragma('foreign_keys = ON');
    const before = snapshot(save), draw = vi.spyOn(Rng.prototype, 'chance');
    const result = save.sqlite.transaction(() => evaluateRetirements(save, cs, meta(save).currentDate, 42))();
    expect(result).toMatchObject({ evaluatedCount: 1, retiredCount: 0, deferrals: [{ playerId: c.player_id, code: 'ACCEPTED_EXTENSION_TERMINATION_UNSUPPORTED' }] });
    expect(draw).not.toHaveBeenCalled();
    expect(snapshot(save)).toBe(before);
  });

  it('retirement deferral allows an unrelated ordinary player to retire normally', () => {
    const w = accepted(), { save, c, cs } = w;
    prepareRetirement(w, true);
    const draw = vi.spyOn(Rng.prototype, 'chance');
    const result = save.sqlite.transaction(() => evaluateRetirements(save, cs, meta(save).currentDate, 42))();
    expect(result.retirements.map(p => p.playerId)).toEqual(['retire-control']);
    expect(result).toMatchObject({ deferrals: [{ playerId: c.player_id, code: 'ACCEPTED_EXTENSION_TERMINATION_UNSUPPORTED' }] });
    expect(draw).toHaveBeenCalledTimes(1);
    expect(save.sqlite.prepare('SELECT retired_season FROM player WHERE person_id=?').get(c.player_id)).toEqual({ retired_season: null });
    expect(save.sqlite.prepare('SELECT terminated_date FROM contract WHERE id=?').get(c.id)).toEqual({ terminated_date: null });
    expect(save.sqlite.prepare('SELECT team_id FROM roster_slot WHERE player_id=?').get(c.player_id)).toEqual({ team_id: 'CHI' });
    expect(readAcceptedCommitments(save).blockers).toEqual([]);
  });

  it.each(['waiver', 'retirement'] as const)('fully elapsed resolved extension allows normal %s and keeps canonical history readable', writer => {
    const w = accepted(), { save, c, cs } = w;
    startYearAuthority(w, { financials: 'official', service: 'postStart' });
    expect(settle(save, cs + 1)).toMatchObject([{ outcome: 'RESOLVED' }]);
    const acceptedBefore = ext(save);
    save.db.update(saveMeta).set({ currentDate: `${cs + 3}-07-10` }).run();
    if (writer === 'waiver') expect(sharedWaive(w).playerId).toBe(c.player_id);
    else {
      prepareRetirement(w, false);
      expect(save.sqlite.transaction(() => evaluateRetirements(save, cs + 2, meta(save).currentDate, 42))().retiredCount).toBe(1);
    }
    expect(save.sqlite.prepare('SELECT terminated_date FROM contract WHERE id=?').get(c.id)).toEqual({ terminated_date: `${cs + 3}-07-10` });
    expect(ext(save)).toEqual(acceptedBefore);
    expect(readAcceptedCommitments(save, { contractId: c.id }).blockers).toEqual([]);
  });

  it('fully elapsed accepted history does not hide a newer ordinary deal in waiver options', () => {
    const w = accepted(), { save, c, cs } = w;
    startYearAuthority(w, { financials: 'official', service: 'postStart' });
    expect(settle(save, cs + 1)).toMatchObject([{ outcome: 'RESOLVED' }]);
    save.db.update(saveMeta).set({ currentDate: `${cs + 3}-07-10` }).run();
    const original = save.db.select().from(contract).where(eq(contract.id, c.id)).get()!;
    const newId = `${c.id}-new-deal`;
    save.db.insert(contract).values({ ...original, id: newId, startSeason: cs + 3 }).run();
    save.db.insert(contractYear).values({ id: `${newId}-year`, contractId: newId, teamId: 'CHI', ...year(cs + 3), isReimbursedMin: false }).run();
    expect(readAcceptedCommitments(save).blockers).toEqual([]);
    const before = snapshot(save);
    expect(teamWaiveOptions(save, 'CHI')!.players.find(p => p.playerId === c.player_id)).toMatchObject({ contractId: newId, waivable: true, reason: null });
    expect(waivePreview(save, newId)).toMatchObject({ contractId: newId, playerId: c.player_id });
    expect(snapshot(save)).toBe(before);
  });

  it.each([
    ['PENDING_START_YEAR', 'waiver'], ['PENDING_START_YEAR', 'retirement'],
    ['BLOCKED', 'waiver'], ['BLOCKED', 'retirement'],
  ] as const)('elapsed %s authority still refuses real %s until settlement', (state, writer) => {
    const w = accepted(), { save, c, cs } = w;
    save.sqlite.prepare('UPDATE contract_extension SET resolution_state=?').run(state);
    save.db.update(saveMeta).set({ currentDate: `${cs + 3}-07-10` }).run();
    prepareRetirement(w, false);
    const before = snapshot(save), draw = vi.spyOn(Rng.prototype, 'chance');
    if (writer === 'waiver') expect(() => sharedWaive(w)).toThrowError(expect.objectContaining({ code: 'ACCEPTED_EXTENSION_TERMINATION_UNSUPPORTED' }));
    else {
      const result = save.sqlite.transaction(() => evaluateRetirements(save, cs + 2, meta(save).currentDate, 42))();
      expect(result).toMatchObject({ evaluatedCount: 1, retiredCount: 0, deferrals: [{ playerId: c.player_id, code: 'ACCEPTED_EXTENSION_TERMINATION_UNSUPPORTED' }] });
    }
    expect(draw).not.toHaveBeenCalled();
    expect(snapshot(save)).toBe(before);
  });

  it.each(['PENDING_START_YEAR', 'BLOCKED'] as const)('already terminated elapsed %s authority remains a canonical book blocker', state => {
    const w = accepted(), { save, c, cs } = w;
    save.sqlite.prepare('UPDATE contract_extension SET resolution_state=?').run(state);
    save.db.update(saveMeta).set({ currentDate: `${cs + 3}-07-10` }).run();
    // Persistence from a legacy unsupported termination must not become valid from date passage.
    save.sqlite.prepare('UPDATE contract SET terminated_date=? WHERE id=?').run(meta(save).currentDate, c.id);
    expect(readAcceptedCommitments(save, { contractId: c.id }).blockers).toContainEqual(expect.objectContaining({ code: 'EXTENSION_TERMINATED_OBLIGATION', contractId: c.id }));
  });
});
