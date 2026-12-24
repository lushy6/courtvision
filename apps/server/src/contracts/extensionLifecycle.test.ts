import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { addDays } from '@nba/core';
import { contractYear, playoffSeries, saveMeta, season, type EvidenceContractYear, type SaveHandle } from '@nba/schema';
import { advanceOffseason } from '../offseason/calendar.js';
import { eq } from 'drizzle-orm';
import { createSaveFromLeague } from '../save/newSave.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { cleanup, track } from '../draft/testFixture.js';
import { advance } from '../season/loop.js';
import { extensionClock } from './extensionClock.js';
import { importTrustedExtensionEvidence } from './extensionEvidence.js';
import { checkExtensionContinuity, listTrackedExtensionCheckpoints, registerExtensionBaselineInTransaction } from './extensionContinuity.js';
import { noteExtensionMutationInTransaction, runExtensionDayBoundaryInTransaction } from './extensionLifecycle.js';
import { waiveContract } from '../roster/waive.js';
import { annualDevelopment } from '../offseason/annualDevelopment.js';
import { syntheticExtensionLeague } from './syntheticExtensionLeague.fixture.js';

afterEach(cleanup);
const sourceLeague = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8'));
const league = syntheticExtensionLeague(sourceLeague);
// Lifecycle proofs still start on the original regular-season date; the shared helper's July-1
// date is useful for other history fixtures but must not move these day-loop scenarios.
league.meta.asOf = sourceLeague.meta.asOf;
const SOURCE = 'SYNTHETIC TEST SOURCE: lifecycle fixture contract history, not real League facts.';
const year = (season: number): EvidenceContractYear => ({ season, baseSalary: 5_000_000, capHit: 5_000_000, taxHit: 5_000_000, guaranteeType: 'FULL', guaranteeAmount: 5_000_000, optionType: 'NONE', optionExercised: null, likelyBonus: 0, unlikelyBonus: 0 });
const meta = (s: SaveHandle) => s.db.select().from(saveMeta).get()!;
const simulationRows = (s: SaveHandle) => s.sqlite.prepare("SELECT id,kind,source_ref,effective_at FROM cba_evidence WHERE source_kind='SIMULATION' ORDER BY effective_at,kind").all() as { id: string; kind: string; source_ref: string; effective_at: string }[];

/** Synthetic contract-history world on the full league shape; trusted evidence covers today's noon only.
 * Keep this fixture outside automatic League baseline seeding because it supplies its own immutable roots. */
function trackedSave(register = true, offseason = false) {
  const save = track(createSaveFromLeague(':memory:', league, { name: 'lifecycle', saveSeed: 41, userTeamId: 'CHI' }));
  if (offseason) {
    // Completed 2026 season, as in the offseason calendar tests; evidence is then imported at this noon.
    save.db.update(saveMeta).set({ currentDate: '2027-06-20' }).run();
    save.db.insert(playoffSeries).values({ id: '2026-FINALS', season: 2026, round: 'FINALS', conference: null, highSeedTeamId: 'OKC', lowSeedTeamId: 'BOS', highSeed: 1, lowSeed: 1, bestOf: 7, format: '2-2-1-1-1', gameIds: [], highWins: 4, lowWins: 2, winnerTeamId: 'OKC' }).run();
    save.db.update(season).set({ phase: 'POST_FINALS_PRE_DRAFT' }).where(eq(season.season, 2026)).run();
  }
  const today = meta(save).currentDate, clock = extensionClock(today), cs = clock.signingCapYear;
  const c = save.sqlite.prepare(`SELECT c.id,c.player_id FROM contract c JOIN roster_slot r ON r.player_id=c.player_id
    WHERE c.team_id='CHI' AND c.type='STANDARD' AND c.terminated_date IS NULL AND c.is_designated=0 AND c.conditional_max_clause=0 AND c.over38_adjust=0 AND c.offer_sheet_arenas_averaging=0
    AND r.slot_type='STANDARD' AND (SELECT count(*) FROM roster_slot x WHERE x.player_id=c.player_id)=1 ORDER BY c.id LIMIT 1`).get() as { id: string; player_id: string };
  save.db.delete(contractYear).where(eq(contractYear.contractId, c.id)).run();
  save.db.insert(contractYear).values({ id: 'lifecycle-year', contractId: c.id, teamId: 'CHI', ...year(cs), isReimbursedMin: false }).run();
  const through = clock.evidenceAsOf, seasons = [cs - 2, cs - 1, cs];
  const history = { playerId: c.player_id, teamId: 'CHI', originalExecutedOn: `${cs - 2}-07-01`, originalTermSeasons: seasons, latestExtension: null, latestRenegotiation: null, etoExercised: false, optionResolution: { kind: 'NO_OPTION' }, firstContractTeamId: 'CHI', firstContractSeason: cs - 2, movements: [], completionBird: 'FULL_BIRD', isCurrentUnterminatedContract: true, priorSeasonOpeners: [], coverage: { firstSeason: cs - 2, through, originalTerm: true, latestExtendedTerm: true, movements: true, renegotiations: true, options: true }, termYears: seasons.map(year) };
  const service = { playerId: c.player_id, yosAtSigning: 2, yosAtExtensionStart: 5, completionBird: 'FULL_BIRD', firstSeason: cs - 2, through, creditPolicyRef: 'fixture:service' };
  importTrustedExtensionEvidence(save, { version: 1, source: { ref: 'fixture:lifecycle', content: SOURCE, digest: createHash('sha256').update(SOURCE).digest('hex') }, recordedAt: through, accolades: [],
    evidence: ([['H', 'CONTRACT_HISTORY', history], ['S', 'SERVICE_HISTORY', service]] as const).map(([id, kind, payload]) => ({ id, kind, subjectId: c.player_id, contractId: c.id, season: null, effectiveAt: through, supersedesId: null, status: 'KNOWN', payload, reason: null })) });
  if (register) save.sqlite.transaction(() => registerExtensionBaselineInTransaction(save, c.id, { teamId: 'CHI', clock })).immediate();
  return { save, c, today };
}

describe('extension continuity driven by the actual season loop', () => {
  it('one real day advance writes exactly one reached-boundary SIMULATION revision pair', () => {
    const { save, c, today } = trackedSave();
    const tomorrow = extensionClock(addDays(today, 1)).evidenceAsOf;
    expect(checkExtensionContinuity(save, c.id, tomorrow).ok).toBe(false);
    const result = advance(save, 'day');
    expect(result.daysAdvanced).toBe(1);
    expect(checkExtensionContinuity(save, c.id, tomorrow)).toMatchObject({ ok: true });
    const rows = simulationRows(save);
    expect(rows.map(r => r.kind)).toEqual(['CONTRACT_HISTORY', 'SERVICE_HISTORY']);
    expect(rows.every(r => r.effective_at === tomorrow && r.source_ref.includes('SIMULATION_DAY_LOOP') && r.source_ref.includes(`season-day:${today}`))).toBe(true);
    // Coverage is never extended beyond the boundary actually reached.
    expect(checkExtensionContinuity(save, c.id, extensionClock(addDays(today, 2)).evidenceAsOf).ok).toBe(false);
  });
  it('a multi-day advance writes one contiguous receipt per day while saveMeta moves only at the end', () => {
    const { save, c, today } = trackedSave();
    const result = advance(save, 'week');
    expect(result.daysAdvanced).toBe(7);
    expect(meta(save).currentDate).toBe(addDays(today, 7));
    const rows = simulationRows(save);
    expect(rows).toHaveLength(14);
    expect([...new Set(rows.map(r => r.effective_at))]).toEqual(Array.from({ length: 7 }, (_, i) => extensionClock(addDays(today, i + 1)).evidenceAsOf));
    expect(checkExtensionContinuity(save, c.id, extensionClock(addDays(today, 7)).evidenceAsOf).ok).toBe(true);
    expect(listTrackedExtensionCheckpoints(save)[0]!.headDayIndex).toBe(meta(save).dayIndex);
  });
  it('untracked saves see no continuity settings or evidence churn', () => {
    const { save } = trackedSave(false);
    advance(save, 'week');
    expect(meta(save).settings).not.toHaveProperty('extensionContinuityV1');
    expect(simulationRows(save)).toHaveLength(0);
  });
  it('an unreceipted mutation invalidates tracking without blocking the simulation', () => {
    const { save, c, today } = trackedSave();
    save.db.update(contractYear).set({ likelyBonus: 1 }).where(eq(contractYear.id, 'lifecycle-year')).run();
    expect(advance(save, 'day').daysAdvanced).toBe(1);
    expect(simulationRows(save)).toHaveLength(0);
    expect(listTrackedExtensionCheckpoints(save)).toHaveLength(0);
    expect(checkExtensionContinuity(save, c.id, extensionClock(today).evidenceAsOf)).toMatchObject({ ok: false, code: 'EXTENSION_CONTINUITY_STATE_CHANGED' });
  });
  it('an instrumented mutation invalidates even when final rows are unchanged (ABA)', () => {
    const { save, c, today } = trackedSave();
    save.sqlite.transaction(() => noteExtensionMutationInTransaction(save, { date: today, kind: 'TRADE', sourceId: 'fixture-aba', contractIds: [c.id] })).immediate();
    expect(advance(save, 'day').daysAdvanced).toBe(1);
    expect(simulationRows(save)).toHaveLength(0);
    expect(checkExtensionContinuity(save, c.id, extensionClock(today).evidenceAsOf)).toMatchObject({ ok: false });
  });
  it('the real user waiver path invalidates tracking in its own transaction', () => {
    const { save, c, today } = trackedSave();
    waiveContract(save, c.id);
    expect(listTrackedExtensionCheckpoints(save)).toHaveLength(0);
    expect(checkExtensionContinuity(save, c.id, extensionClock(today).evidenceAsOf)).toMatchObject({ ok: false, reason: expect.stringMatching(/WAIVE/) });
  });
  it('annual development YOS increments require legal service credit instead of minting it', () => {
    const { save, c, today } = trackedSave();
    const cs = extensionClock(today).signingCapYear;
    save.sqlite.prepare("INSERT INTO player_game_log(player_id,game_id,team_id,season,seconds_played_ds) SELECT ?, id, home_team_id, ?, 6000 FROM game LIMIT 1").run(c.player_id, cs);
    save.sqlite.transaction(() => annualDevelopment(save, cs, today as any, 41, {})).immediate();
    expect(checkExtensionContinuity(save, c.id, extensionClock(today).evidenceAsOf)).toMatchObject({ ok: false, code: 'EXTENSION_SERVICE_CREDIT_REQUIRED' });
  });
  it('a real offseason calendar day advances coverage before options/QO/expiration instead of invalidating', () => {
    const { save, c, today } = trackedSave(true, true);
    const draftDone = (_s: SaveHandle, year: number) => ({ year, complete: true, unresolvedPickIds: [] });
    expect(advanceOffseason(save, draftDone, 'day')).toMatchObject({ daysAdvanced: 1 });
    const tomorrow = extensionClock(addDays(today, 1)).evidenceAsOf;
    expect(listTrackedExtensionCheckpoints(save).map(t => t.checkpoint.contractId)).toEqual([c.id]);
    expect(checkExtensionContinuity(save, c.id, tomorrow)).toMatchObject({ ok: true });
    expect(simulationRows(save).every(r => r.effective_at === tomorrow && r.source_ref.includes(`offseason-day:${today}`))).toBe(true);
    expect(simulationRows(save)).toHaveLength(2);
  });
  it('a corrupt checkpoint head instant is invalidated without aborting the simulation (W1)', () => {
    const { save, c } = trackedSave();
    const m = meta(save) as any;
    m.settings.extensionContinuityV1.checkpoints[c.id].through = 'not-an-instant';
    save.db.update(saveMeta).set({ settings: m.settings }).run();
    expect(advance(save, 'day').daysAdvanced).toBe(1);
    expect(listTrackedExtensionCheckpoints(save)).toHaveLength(0);
  });
  it('a non-continuity error inside the boundary savepoint invalidates instead of aborting (W2)', () => {
    const { save, c, today } = trackedSave();
    // Force a SqliteError (not an ExtensionContinuityError) inside the savepoint.
    save.sqlite.exec("CREATE TRIGGER fail_sim_revision BEFORE INSERT ON cba_evidence WHEN NEW.source_kind='SIMULATION' BEGIN SELECT RAISE(ABORT,'injected storage failure'); END;");
    const result = save.sqlite.transaction(() => runExtensionDayBoundaryInTransaction(save, { fromDate: today, toDate: addDays(today, 1), fromDayIndex: meta(save).dayIndex, kind: 'season-day' })).immediate();
    expect(result.invalidated).toEqual([{ contractId: c.id, reason: expect.stringMatching(/injected storage failure/) }]);
    expect(simulationRows(save)).toHaveLength(0);
    expect((meta(save).settings as any).extensionContinuityV1.pending).toBeNull();
  });
  it('a stale checkpoint is invalidated while a healthy one still advances in the same boundary', () => {
    const { save, c } = trackedSave();
    const m = meta(save) as any;
    m.settings.extensionContinuityV1.checkpoints['ghost-contract'] = { ...m.settings.extensionContinuityV1.checkpoints[c.id], contractId: 'ghost-contract', playerId: 'ghost-player' };
    save.db.update(saveMeta).set({ settings: m.settings }).run();
    expect(listTrackedExtensionCheckpoints(save)).toHaveLength(2);
    advance(save, 'day');
    expect(listTrackedExtensionCheckpoints(save).map(x => x.checkpoint.contractId)).toEqual([c.id]);
    expect(simulationRows(save)).toHaveLength(2);
  });
});
