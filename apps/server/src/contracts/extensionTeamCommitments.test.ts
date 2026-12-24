import { syntheticExtensionLeague, seededWindowPredecessor } from './syntheticExtensionLeague.fixture.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { addDays } from '@nba/core';
import { contractYear, saveMeta, type EvidenceContractYear, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { createSaveFromLeague } from '../save/newSave.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { cleanup, financialsRowFor, track } from '../draft/testFixture.js';
import { advance } from '../season/loop.js';
import { SaveReader } from '../save/readModel.js';
import { readAcceptedCommitments } from '../save/extensionCommitments.js';
import { extensionClock } from './extensionClock.js';
import { importTrustedExtensionEvidence } from './extensionEvidence.js';
import { submitExtensionOffer } from './extensionOfferService.js';
import { previewExtension, readExtensions } from './extensionReadService.js';
import { evaluateExtensionWillingness } from './extensionDecisions.js';

afterEach(cleanup);
const league = syntheticExtensionLeague(JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')));
const SOURCE = 'SYNTHETIC TEST SOURCE: team commitment fixture, not real League facts.';
const PRIOR = 5_000_000;
const yr = (season: number, salary = PRIOR): EvidenceContractYear => ({ season, baseSalary: salary, capHit: salary, taxHit: salary, guaranteeType: 'FULL', guaranteeAmount: salary, optionType: 'NONE', optionExercised: null, likelyBonus: 0, unlikelyBonus: 0 });
const meta = (s: SaveHandle) => s.db.select().from(saveMeta).get()!;
const offerRow = (s: SaveHandle, id: string) => s.sqlite.prepare('SELECT * FROM extension_offer WHERE id=?').get(id) as Record<string, any>;

/** Two own-team players with sourced histories (fixture adapted from the 1B3E independent review probe). */
function world(opts: { path?: string; players?: number; restricted?: boolean } = {}) {
  const save = track(createSaveFromLeague(opts.path ?? ':memory:', league, { name: 'team-commitments', saveSeed: 41, userTeamId: 'CHI' }));
  const today = meta(save).currentDate, clock = extensionClock(today), cs = clock.signingCapYear, tomorrow = extensionClock(addDays(today, 1));
  const settings = meta(save).settings as any, off = settings.offseason ?? {};
  const financials = { ...(off.financials ?? {}) };
  for (const y of [cs, cs + 1, cs + 2, cs + 3])
    if (!save.sqlite.prepare('SELECT 1 FROM league_financials WHERE season=?').get(y) && !financials[String(y)]) financials[String(y)] = { ...financialsRowFor(y, []), isProjection: true };
  save.db.update(saveMeta).set({ settings: { ...settings, offseason: { ...off, financials } } }).run();
  const sel = 'SELECT c.id,c.player_id FROM contract c JOIN roster_slot r ON r.player_id=c.player_id'
    + " WHERE c.team_id='CHI' AND c.type='STANDARD' AND c.terminated_date IS NULL AND c.is_designated=0 AND c.conditional_max_clause=0 AND c.over38_adjust=0 AND c.offer_sheet_arenas_averaging=0"
    + " AND r.slot_type='STANDARD' AND (SELECT count(*) FROM roster_slot x WHERE x.player_id=c.player_id)=1 ORDER BY c.id LIMIT ?";
  const cs_ = save.sqlite.prepare(sel).all(opts.players ?? 1) as { id: string; player_id: string }[];
  const thresholds: number[] = [];
  cs_.forEach((c, i) => {
    save.db.delete(contractYear).where(eq(contractYear.contractId, c.id)).run();
    save.db.insert(contractYear).values({ id: 'team-year-' + i, contractId: c.id, teamId: 'CHI', ...yr(cs), isReimbursedMin: false }).run();
    thresholds.push(evaluateExtensionWillingness(save, { playerId: c.player_id, contractId: c.id, salaries: [1], clock: tomorrow }).draw.threshold);
  });
  const maxT = Math.max(...thresholds);
  const average = opts.restricted ? Math.max(PRIOR, Math.ceil(maxT / 1.25 / 1000) * 1000) : Math.max(PRIOR, Math.ceil(maxT * 1.1 / 1000) * 1000);
  const through = clock.evidenceAsOf, seasons = [cs - 2, cs - 1, cs];
  const row = (id: string, kind: string, payload: unknown, subjectId: string, contractId: string | null, s: number | null = null) => ({ id, kind, subjectId, contractId, season: s, effectiveAt: through, supersedesId: seededWindowPredecessor(save,kind,s), status: 'KNOWN', payload, reason: null });
  const evidence: any[] = [
    row('AVG', 'ESTIMATED_AVERAGE', { season: cs, amount: average }, 'LEAGUE', null, cs),
    row('WIN', 'EXTENSION_WINDOWS', { offseasonStartAt: cs + '-07-01T04:00:00.000Z', regularSeasonStartAt: cs + '-10-20T23:00:00.000Z', rookieExtensionOpenAt: cs + '-07-01T16:01:00.000Z', rookieExtensionCloseAt: cs + '-10-19T22:00:00.000Z', lastCompletedRegularSeason: cs - 1, calendarVersion: 'fixture:calendar' }, 'LEAGUE', null, cs),
  ];
  cs_.forEach((c, i) => {
    const history = { playerId: c.player_id, teamId: 'CHI', originalExecutedOn: (cs - 2) + '-07-01', originalTermSeasons: seasons, latestExtension: null, latestRenegotiation: null, etoExercised: false, optionResolution: { kind: 'NO_OPTION' }, firstContractTeamId: 'CHI', firstContractSeason: cs - 2, movements: [], completionBird: 'FULL_BIRD', isCurrentUnterminatedContract: true, priorSeasonOpeners: [], coverage: { firstSeason: cs - 2, through, originalTerm: true, latestExtendedTerm: true, movements: true, renegotiations: true, options: true }, termYears: seasons.map(s => yr(s)) };
    const service = { playerId: c.player_id, yosAtSigning: 2, yosAtExtensionStart: 5, completionBird: 'FULL_BIRD', firstSeason: cs - 2, through, creditPolicyRef: 'fixture:service' };
    evidence.push(row('H' + i, 'CONTRACT_HISTORY', history, c.player_id, c.id), row('S' + i, 'SERVICE_HISTORY', service, c.player_id, c.id),
      row('MIN' + i, 'MINIMUM_SALARY', { contractFirstSeason: cs - 2, payableSeason: cs + 1, contractYear: 4, yos: 5, amount: 2_000_000, scaleRef: 'fixture:minimum' }, c.player_id, c.id, cs + 1));
  });
  importTrustedExtensionEvidence(save, { version: 1, source: { ref: 'fixture:team-commitments', content: SOURCE, digest: createHash('sha256').update(SOURCE).digest('hex') }, recordedAt: through, accolades: [], evidence } as any);
  const highs = thresholds.map(t => opts.restricted ? Math.round(average * 1.3 / 1000) * 1000 : Math.ceil(t * 1.05 / 1000) * 1000);
  return { save, cs_, today, cs, clock, tomorrow, thresholds, highs, average };
}
const submitFor = (save: SaveHandle, c: { id: string; player_id: string }, cs: number, salary: number, key: string) =>
  submitExtensionOffer(save, { playerId: c.player_id, contractId: c.id, expectedVersion: readExtensions(save).stateVersion, firstSeason: cs + 1, salaries: [salary, salary], idempotencyKey: key });


describe('accepted extensions on one team do not block other players (design test 4)', () => {
  it('two players with due offers on the same team are both answered on their merits', () => {
    const w = world({ players: 2 }), { save, cs_ } = w;
    const a = submitFor(save, cs_[0]!, w.cs, w.highs[0]!, 'ka').offer;
    const b = submitFor(save, cs_[1]!, w.cs, w.highs[1]!, 'kb').offer;
    advance(save, 'day');
    expect([offerRow(save, a.id).status, offerRow(save, b.id).status]).toEqual(['ACCEPTED', 'ACCEPTED']);
    expect(readAcceptedCommitments(save).blockers).toEqual([]);
    // Each future year counted exactly once per contract in the canonical books.
    const books = new SaveReader(save).teamContracts('CHI');
    for (const c of cs_) expect(books.filter(k => k.id === c.id)[0]!.years.filter(y => y.season === w.cs + 1)).toHaveLength(1);
    // Offers are answered in id order in one transaction: the second-processed offer's books must start exactly from
    // the first acceptance's `after` (teammate exposure counted once: neither omitted nor doubled).
    // Response-time books live on contract_extension (extension_offer.validation_snapshot is the submit-time preview).
    const ext = (offerId: string) => save.sqlite.prepare('SELECT * FROM contract_extension WHERE offer_id=?').get(offerId) as Record<string, any>;
    const [first, second] = [a, b].sort((x, y) => x.id.localeCompare(y.id)).map(o => ext(o.id)); // same order as the response service
    const booksOf = (o: Record<string, any>) => JSON.parse(o.validation_snapshot).data.books as { season: number; available: boolean; before: number; after: number }[];
    const firstAfter = new Map(booksOf(first!).filter(k => k.available).map(k => [k.season, k.after]));
    const secondBooks = booksOf(second!).filter(k => k.available && k.season > w.cs);
    expect(secondBooks.length).toBeGreaterThan(0);
    for (const k of secondBooks) expect(k.before).toBe(firstAfter.get(k.season));
  });
  it('a teammate commitment does not block another player\'s preview, but the same contract stays blocked', () => {
    const w = world({ players: 2 }), { save, cs_ } = w;
    submitFor(save, cs_[0]!, w.cs, w.highs[0]!, 'ka');
    advance(save, 'day');
    const other = previewExtension(save, { playerId: cs_[1]!.player_id, contractId: cs_[1]!.id, expectedVersion: readExtensions(save).stateVersion, firstSeason: w.cs + 1, salaries: [w.highs[1]!, w.highs[1]!] });
    expect(other.blockers.map(b => b.code)).not.toContain('EXTENSION_EXISTING_COMMITMENT');
    expect(other.books.filter(b => b.available).every(b => b.commitmentsComplete)).toBe(true);
    const same = previewExtension(save, { playerId: cs_[0]!.player_id, contractId: cs_[0]!.id, expectedVersion: readExtensions(save).stateVersion, firstSeason: w.cs + 1, salaries: [w.highs[0]!, w.highs[0]!] });
    expect(same.legal).toBe(false);
    expect(same.blockers.map(b => b.code)).toContain('EXTENSION_EXISTING_COMMITMENT');
  });
});
