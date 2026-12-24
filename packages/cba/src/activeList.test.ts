import { addDays, diffDays } from '@nba/core';
import { describe, expect, it } from 'vitest';
import {
  ACTIVE_LIST_MAX,
  postseasonWaiverEligibility,
  playoffWaiverCutoffUtc,
  quoteUnilateralConversion,
  resolveOfficialActiveList,
  twoWayAllowance,
  validateOfficialActiveList,
  type ActiveListCandidate,
  type ActiveListContext,
  type ConversionContext,
} from './activeList.js';
import { buildLeagueCalendar } from './calendar.js';

const cal = buildLeagueCalendar(2026);
const { regularSeasonStart: opener, regularSeasonEnd: end } = cal.keyDates;
const total = diffDays(opener, end) + 1;

const std = (n: number, over: Partial<ActiveListCandidate> = {}): ActiveListCandidate => ({
  playerId: `s${String(n).padStart(2, '0')}`, contractId: `c-s${n}`, contractKind: 'STANDARD', withTeam: true, canPlay: true, priority: n, ...over,
});
const tw = (n: number, used: number | null, over: Partial<ActiveListCandidate> = {}): ActiveListCandidate => ({
  playerId: `t${n}`, contractId: `c-t${n}`, contractKind: 'TWO_WAY', withTeam: true, canPlay: true, priority: 100 + n,
  twoWayUsage: { used, limit: 50, state: used === null ? 'UNKNOWN' : 'COMPLETE', source: 'TEST' }, ...over,
});
const ctx = (candidates: ActiveListCandidate[], over: Partial<ActiveListContext> = {}): ActiveListContext => ({
  gameId: 'g1', teamId: 'BOS', season: 2026, date: '2026-12-01', purpose: 'REGULAR_SEASON', candidates,
  standardContractsAtTipoff: candidates.filter((c) => c.contractKind === 'STANDARD').length,
  teamUnder15: { used: 0, state: 'COMPLETE', source: 'TEST' },
  shortfall: { complete: true, consecutiveDaysBefore: 0, totalDaysBefore: 0 },
  ...over,
});
const stds = (k: number, over: Partial<ActiveListCandidate> = {}) => Array.from({ length: k }, (_, i) => std(i + 1, over));
const codes = (p: { blockers: { code: string }[] }) => p.blockers.map((b) => b.code);

describe('twoWayAllowance (CBA II §11(b), prorated late signing)', () => {
  it('grants the full 50 for a signing before or on opening night', () => {
    expect(twoWayAllowance(addDays(opener, -40), cal)).toBe(50);
    expect(twoWayAllowance(opener, cal)).toBe(50);
  });
  it('prorates by remaining regular-season DAYS inclusive and rounds', () => {
    const d = addDays(opener, 1);
    expect(twoWayAllowance(d, cal)).toBe(Math.round((50 * (total - 1)) / total));
    const mid = addDays(opener, Math.floor(total / 2));
    expect(twoWayAllowance(mid, cal)).toBe(Math.round((50 * (diffDays(mid, end) + 1)) / total));
    expect(twoWayAllowance(mid, cal)).toBeLessThan(50);
  });
  it('never drops below 1 on the final day, and is 0 after the regular season', () => {
    expect(twoWayAllowance(end, cal)).toBe(1);
    expect(twoWayAllowance(addDays(end, 1), cal)).toBe(0);
  });
});

describe('resolveOfficialActiveList: list size', () => {
  it('auto-selects 15 of 18 and refuses a 16-man request', () => {
    const plan = resolveOfficialActiveList(ctx([...stds(15), tw(1, 0), tw(2, 0), tw(3, 0)]));
    expect(plan.activeIds).toHaveLength(ACTIVE_LIST_MAX);
    expect(plan.committable).toBe(true);
    const req = [...stds(15).map((c) => c.playerId), 't1'];
    const over = resolveOfficialActiveList(ctx([...stds(15), tw(1, 0)]), req);
    expect(over.committable).toBe(false);
    expect(codes(over)).toContain('ACTIVE_LIMIT');
  });
  it('accepts 12, refuses 11 without complete shortfall evidence, and caps temporary 11 at 14 consecutive / 28 total days', () => {
    expect(resolveOfficialActiveList(ctx(stds(12))).committable).toBe(true);
    const eleven = stds(11);
    expect(resolveOfficialActiveList(ctx(eleven)).committable).toBe(true);
    expect(resolveOfficialActiveList(ctx(eleven)).listReasonCodes).toContain('TEMPORARY_11');
    expect(resolveOfficialActiveList(ctx(stds(12))).listReasonCodes).not.toContain('TEMPORARY_11');
    expect(codes(resolveOfficialActiveList(ctx(eleven, { shortfall: { complete: false, consecutiveDaysBefore: 0, totalDaysBefore: 0 } })))).toContain('ACTIVE_MINIMUM');
    expect(resolveOfficialActiveList(ctx(eleven, { shortfall: { complete: true, consecutiveDaysBefore: 13, totalDaysBefore: 13 } })).committable).toBe(true);
    expect(codes(resolveOfficialActiveList(ctx(eleven, { shortfall: { complete: true, consecutiveDaysBefore: 14, totalDaysBefore: 14 } })))).toContain('ACTIVE_MINIMUM');
    expect(resolveOfficialActiveList(ctx(eleven, { shortfall: { complete: true, consecutiveDaysBefore: 0, totalDaysBefore: 27 } })).committable).toBe(true);
    expect(codes(resolveOfficialActiveList(ctx(eleven, { shortfall: { complete: true, consecutiveDaysBefore: 0, totalDaysBefore: 28 } })))).toContain('ACTIVE_MINIMUM');
    expect(codes(resolveOfficialActiveList(ctx(stds(10))))).toContain('ACTIVE_MINIMUM');
  });
  it('keeps injured members formally ACTIVE but never playable, and has no five-player shortcut', () => {
    const roster = [...stds(8), ...[9, 10, 11, 12, 13].map((n) => std(n, { canPlay: false }))];
    const plan = resolveOfficialActiveList(ctx(roster));
    expect(plan.activeIds).toHaveLength(13);
    expect(plan.playingEligibleIds).toHaveLength(8);
    expect(plan.playingEligibleIds).not.toContain('s09');
    const thin = [...stds(4), ...[5, 6, 7, 8, 9, 10, 11, 12].map((n) => std(n, { canPlay: false }))];
    const blocked = resolveOfficialActiveList(ctx(thin));
    expect(blocked.committable).toBe(false);
    expect(codes(blocked)).toContain('ACTIVE_PLAYABLE_MINIMUM');
    expect(blocked.playingEligibleIds).toHaveLength(4);
  });
  it('ruling 2026-11-14 step 1: automated lists waive eligibility for healthy roster players (uncharged) up to five', () => {
    const thin = [...stds(3), ...[4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) => std(n, { canPlay: false })), tw(1, 50), tw(2, null), tw(3, 50)];
    const owner = resolveOfficialActiveList(ctx(thin), thin.slice(0, 12).map((c) => c.playerId));
    expect(codes(owner)).toContain('ACTIVE_PLAYABLE_MINIMUM'); // explicit owner lists stay strict
    const plan = resolveOfficialActiveList(ctx(thin), undefined, { emergency: true });
    expect(plan.committable).toBe(true);
    expect(plan.playingEligibleIds).toHaveLength(5);
    expect(plan.playingEligibleIds).toEqual(expect.arrayContaining(['s01', 's02', 's03', 't1', 't2']));
    expect(plan.twoWayCharges).toEqual([]);
    expect(plan.warnings.map((w) => w.code)).toContain('ACTIVE_LIST_EMERGENCY_ELIGIBILITY_WAIVER');
    expect(plan.warnings.find((w) => w.code === 'ACTIVE_LIST_EMERGENCY_ELIGIBILITY_WAIVER')!.playerIds).toEqual(['t1', 't2']);
    expect(plan.emergency).toBe(true);
    expect(validateOfficialActiveList(plan, ctx(thin))).toEqual([]);
    // Without the emergency option nothing changes.
    expect(resolveOfficialActiveList(ctx(thin)).committable).toBe(false);
  });
  it('ruling 2026-11-14 step 2: with fewer than five healthy anywhere it dresses unhealthy members and downgrades the block', () => {
    const thin = [...stds(4), ...[5, 6, 7, 8, 9, 10, 11, 12].map((n) => std(n, { canPlay: false }))];
    const plan = resolveOfficialActiveList(ctx(thin), undefined, { emergency: true });
    expect(plan.committable).toBe(true);
    expect(plan.blockers).toEqual([]);
    expect(plan.playingEligibleIds).toEqual(['s01', 's02', 's03', 's04', 's05']);
    const w = plan.warnings.find((x) => x.code === 'ACTIVE_LIST_UNDERMANNED_WARNING')!;
    expect(w.detail).toMatch(/^GAME_CONVENTION:ACTIVE_LIST_UNDERMANNED_V1/);
    expect(w.playerIds).toEqual(['s05']);
    // A roster that cannot dress five at all still blocks.
    expect(resolveOfficialActiveList(ctx(stds(4)), undefined, { emergency: true }).committable).toBe(false);
    // A healthy roster is untouched by the option (same fingerprint, no warnings).
    expect(resolveOfficialActiveList(ctx(stds(13)), undefined, { emergency: true }).fingerprint).toBe(resolveOfficialActiveList(ctx(stds(13))).fingerprint);
  });
  it('flags bench readiness separately from the five-on-court requirement', () => {
    const roster = [...stds(6), ...[7, 8, 9, 10, 11, 12].map((n) => std(n, { canPlay: false }))];
    const plan = resolveOfficialActiveList(ctx(roster));
    expect(plan.committable).toBe(true);
    expect(plan.warnings.map((w) => w.code)).toContain('BENCH_READINESS_SHORT');
  });
  it('NOT_WITH_TEAM players never appear on the list or in the playing pool', () => {
    const plan = resolveOfficialActiveList(ctx([...stds(13), std(14, { withTeam: false })]));
    expect(plan.activeIds).not.toContain('s14');
    expect(plan.designations.find((d) => d.playerId === 's14')!.designation).toBe('NOT_WITH_TEAM');
    expect(codes(resolveOfficialActiveList(ctx([...stds(13), std(14, { withTeam: false })]), [...stds(12).map((c) => c.playerId), 's14']))).toContain('ACTIVE_NOT_ELIGIBLE');
  });
  it('rejects unknown and duplicate requested ids', () => {
    expect(codes(resolveOfficialActiveList(ctx(stds(13)), [...stds(12).map((c) => c.playerId), 'ghost']))).toContain('ACTIVE_NOT_ELIGIBLE');
    expect(codes(resolveOfficialActiveList(ctx(stds(13)), [...stds(12).map((c) => c.playerId), 's01']))).toContain('ACTIVE_NOT_ELIGIBLE');
  });
});

describe('two-way player ceiling and team under-15 aggregate', () => {
  it('49 used may be ACTIVE (charged to 50); 50 used is excluded', () => {
    const ok = resolveOfficialActiveList(ctx([...stds(13), tw(1, 49)]), [...stds(13).map((c) => c.playerId), 't1']);
    expect(ok.committable).toBe(true);
    expect(ok.twoWayCharges).toEqual([{ playerId: 't1', playerBefore: 49, playerLimit: 50, under15Charge: 1 }]);
    const full = resolveOfficialActiveList(ctx([...stds(13), tw(1, 50)]), [...stds(13).map((c) => c.playerId), 't1']);
    expect(codes(full)).toContain('TWO_WAY_PLAYER_LIMIT');
    expect(resolveOfficialActiveList(ctx([...stds(11), tw(1, 50)])).activeIds).not.toContain('t1');
  });
  it('charges an ACTIVE two-way even if he never plays: designation, not minutes', () => {
    const plan = resolveOfficialActiveList(ctx([...stds(13), tw(1, 0, { canPlay: false })]), [...stds(13).map((c) => c.playerId), 't1']);
    expect(plan.committable).toBe(true);
    expect(plan.twoWayCharges.map((c) => c.playerId)).toEqual(['t1']);
    expect(plan.playingEligibleIds).not.toContain('t1');
  });
  it('UNKNOWN or LOWER_BOUND player evidence blocks ACTIVE use', () => {
    const req = [...stds(13).map((c) => c.playerId), 't1'];
    expect(codes(resolveOfficialActiveList(ctx([...stds(13), tw(1, null)]), req))).toContain('USAGE_EVIDENCE_UNAVAILABLE');
    const lower = tw(1, 3, { twoWayUsage: { used: 3, limit: 50, state: 'LOWER_BOUND', source: 'IMPORT' } });
    expect(codes(resolveOfficialActiveList(ctx([...stds(13), lower]), req))).toContain('USAGE_EVIDENCE_UNAVAILABLE');
  });
  it('88 + 2 reaches exactly 90; 89 + 2 refused; staff selects only 1', () => {
    const roster = [...stds(13), tw(1, 0), tw(2, 0)];
    const req = roster.map((c) => c.playerId);
    const ok = resolveOfficialActiveList(ctx(roster, { teamUnder15: { used: 88, state: 'COMPLETE', source: 'T' } }), req);
    expect(ok.committable).toBe(true);
    expect([ok.teamUnder15Before, ok.teamUnder15After]).toEqual([88, 90]);
    const over = resolveOfficialActiveList(ctx(roster, { teamUnder15: { used: 89, state: 'COMPLETE', source: 'T' } }), req);
    expect(codes(over)).toContain('TWO_WAY_UNDER15_LIMIT');
    const thin = [...stds(10), tw(1, 0), tw(2, 0)];
    const staff = resolveOfficialActiveList(ctx(thin, { teamUnder15: { used: 89, state: 'COMPLETE', source: 'T' } }));
    expect(staff.twoWayCharges).toHaveLength(1);
    expect(staff.teamUnder15After).toBe(90);
  });
  it('90 used with 14 standards: no two-way may be active; with 15 standards two-ways are free of team charge', () => {
    const at90 = { teamUnder15: { used: 90, state: 'COMPLETE' as const, source: 'T' } };
    const fourteen = resolveOfficialActiveList(ctx([...stds(14), tw(1, 0)], at90), [...stds(14).map((c) => c.playerId), 't1']);
    expect(codes(fourteen)).toContain('TWO_WAY_UNDER15_LIMIT');
    // 15 standard contracts, one away on assignment: the two-way fills the 15th list place without a team charge.
    const fifteen = [...stds(14), std(15, { withTeam: false }), tw(1, 0)];
    const plan = resolveOfficialActiveList(ctx(fifteen, at90), [...stds(14).map((c) => c.playerId), 't1']);
    expect(plan.committable).toBe(true);
    expect(plan.twoWayCharges).toEqual([{ playerId: 't1', playerBefore: 0, playerLimit: 50, under15Charge: 0 }]);
    expect(plan.teamUnder15After).toBe(90);
  });
  it('an injured standard contract still counts as a standard contract for the aggregate', () => {
    const roster = [...stds(14), std(15, { canPlay: false, withTeam: false }), tw(1, 0)];
    const plan = resolveOfficialActiveList(ctx(roster, { teamUnder15: { used: 90, state: 'COMPLETE', source: 'T' } }), [...stds(14).map((c) => c.playerId), 't1']);
    expect(plan.standardContractsAtTipoff).toBe(15);
    expect(plan.committable).toBe(true);
  });
  it('unknown team aggregate blocks active two-ways only while standards are below 15', () => {
    const unknown = { teamUnder15: { used: null, state: 'UNKNOWN' as const, source: 'NONE' } };
    expect(codes(resolveOfficialActiveList(ctx([...stds(13), tw(1, 0)], unknown), [...stds(13).map((c) => c.playerId), 't1']))).toContain('USAGE_EVIDENCE_UNAVAILABLE');
    const fifteen = [...stds(14), std(15, { withTeam: false }), tw(1, 0)];
    expect(resolveOfficialActiveList(ctx(fifteen, unknown), [...stds(14).map((c) => c.playerId), 't1']).committable).toBe(true);
  });
  it('staff conserves charges: legal standards before discretionary two-ways', () => {
    const plan = resolveOfficialActiveList(ctx([...stds(13), tw(1, 0), tw(2, 0)]));
    expect(plan.activeIds).toHaveLength(13);
    expect(plan.twoWayCharges).toHaveLength(0);
    const thin = resolveOfficialActiveList(ctx([...stds(10), tw(1, 0), tw(2, 0), tw(3, 0)]));
    expect(thin.activeIds).toHaveLength(12);
    expect(thin.twoWayCharges.map((c) => c.playerId)).toEqual(['t1', 't2']);
  });
});

describe('postseason purpose', () => {
  it('excludes two-ways from play-in and playoffs, even when the list is short', () => {
    for (const purpose of ['PLAY_IN', 'PLAYOFFS'] as const) {
      const roster = [...stds(12, { postseasonEligible: true }), tw(1, 0)];
      const plan = resolveOfficialActiveList(ctx(roster, { purpose }));
      expect(plan.activeIds).not.toContain('t1');
      expect(plan.designations.find((d) => d.playerId === 't1')!.reasonCodes).toContain('POSTSEASON_INELIGIBLE');
      expect(codes(resolveOfficialActiveList(ctx(roster, { purpose }), roster.map((c) => c.playerId)))).toContain('POSTSEASON_INELIGIBLE');
    }
  });
  it('requires positive postseason eligibility evidence for standard players; regular minimum 12 is not applied', () => {
    const roster = [...stds(9, { postseasonEligible: true }), std(10, { postseasonEligible: null })];
    const plan = resolveOfficialActiveList(ctx(roster, { purpose: 'PLAYOFFS' }));
    expect(plan.activeIds).not.toContain('s10');
    expect(plan.committable).toBe(true);
    expect(codes(plan)).not.toContain('ACTIVE_MINIMUM');
  });
});

describe('validateOfficialActiveList', () => {
  it('accepts an unchanged plan and rejects a plan whose context moved', () => {
    const c = ctx([...stds(13), tw(1, 0)]);
    const plan = resolveOfficialActiveList(c);
    expect(validateOfficialActiveList(plan, c)).toEqual([]);
    const moved = ctx([...stds(13), tw(1, 0)], { teamUnder15: { used: 5, state: 'COMPLETE', source: 'T' } });
    expect(validateOfficialActiveList(plan, moved).map((b) => b.code)).toContain('STALE_PLAN');
    const injured = ctx([...stds(12), std(13, { canPlay: false }), tw(1, 0)]);
    expect(validateOfficialActiveList(plan, injured).map((b) => b.code)).toContain('STALE_PLAN');
  });
  it('is deterministic: same context gives the same fingerprint regardless of candidate order', () => {
    const a = resolveOfficialActiveList(ctx([...stds(13), tw(1, 0)]));
    const b = resolveOfficialActiveList(ctx([tw(1, 0), ...stds(13).reverse()]));
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.activeIds).toEqual(b.activeIds);
  });
});

describe('March 1 postseason waiver cutoff (By-Laws 6.05)', () => {
  it('defines the cutoff as the end of March 1, Eastern (EST)', () => {
    expect(playoffWaiverCutoffUtc(2026)).toBe('2027-03-02T05:00:00.000Z');
  });
  it('eligible through 11:59 pm ET March 1, ineligible after; a date alone on March 1 is on time', () => {
    expect(postseasonWaiverEligibility({ season: 2026, requestAt: '2027-03-01T23:59:30-05:00' }).status).toBe('ELIGIBLE');
    expect(postseasonWaiverEligibility({ season: 2026, requestAt: '2027-03-02T00:00:00-05:00' }).status).toBe('INELIGIBLE');
    expect(postseasonWaiverEligibility({ season: 2026, requestDate: '2027-02-28' }).status).toBe('ELIGIBLE');
    // Ruling (4A5): a date-only waiver on March 1 counts as on time.
    expect(postseasonWaiverEligibility({ season: 2026, requestDate: '2027-03-01' }).status).toBe('ELIGIBLE');
    expect(postseasonWaiverEligibility({ season: 2026, requestDate: '2027-03-02' }).status).toBe('INELIGIBLE');
    expect(postseasonWaiverEligibility({ season: 2026 }).status).toBe('UNKNOWN');
  });
  it('a timestamp without an explicit zone is not evidence', () => {
    expect(postseasonWaiverEligibility({ season: 2026, requestAt: '2027-03-01T12:00:00' }).status).toBe('UNKNOWN');
    // ...but the date beside it still decides: a zoneless March 1 request falls back to the date rule.
    expect(postseasonWaiverEligibility({ season: 2026, requestAt: '2027-03-01T23:59:59', requestDate: '2027-03-01' }).status).toBe('ELIGIBLE');
    expect(postseasonWaiverEligibility({ season: 2026, requestAt: '2027-03-02T00:01:00', requestDate: '2027-03-02' }).status).toBe('INELIGIBLE');
  });
  it('the documented injury/illness exception requires approved evidence', () => {
    const late = { season: 2026, requestDate: '2027-03-05' };
    expect(postseasonWaiverEligibility({ ...late, injuryException: { approved: true, source: 'LEAGUE_OFFICE' } })).toMatchObject({ status: 'ELIGIBLE', code: 'INJURY_EXCEPTION' });
    expect(postseasonWaiverEligibility({ ...late, injuryException: { approved: false, source: 'TEAM_CLAIM' } }).status).toBe('INELIGIBLE');
  });
});

describe('quoteUnilateralConversion (CBA II §11(f))', () => {
  const minByYos = [1_272_870, 2_048_494, 2_296_274, 2_378_870, 2_461_463, 2_667_947, 2_874_436, 3_080_921, 3_287_409, 3_303_774, 3_634_153];
  const base = (over: Partial<ConversionContext> = {}): ConversionContext => ({
    date: '2026-12-01', calendar: cal, yos: 1,
    contract: { id: 'c-t1', playerId: 't1', teamId: 'BOS', type: 'TWO_WAY', years: [
      { season: 2026, baseSalary: 636_435, guaranteeType: 'FULL', guaranteeAmount: 636_435 },
    ] },
    minimumScales: [{ season: 2026, byYos: minByYos, source: 'CBA_EXHIBIT' }, { season: 2027, byYos: minByYos.map((m) => Math.round(m * 1.1)), source: 'PROJECTION' }],
    lastRegularSeasonGame: { gameId: 'g-last', lifecycle: 'PRE_TIPOFF', scheduledStartAt: null, clockSource: 'SIMULATED_SCHEDULE' },
    standardContracts: 14, standardMax: 15, hardCapLine: null, teamSalaryBefore: 150_000_000,
    ...over,
  });
  it('one-season original never gains a second year; pays the standard minimum from the conversion day inclusive', () => {
    const q = quoteUnilateralConversion(base());
    expect(q.ok).toBe(true);
    expect(q.years.map((y) => y.season)).toEqual([2026]);
    const standardDays = diffDays('2026-12-01', end) + 1;
    expect(q.currentSeason).toEqual({
      season: 2026, standardDays, twoWayDays: total - standardDays,
      standardPay: Math.round((minByYos[1]! * standardDays) / total),
      twoWayPay: Math.round((636_435 * (total - standardDays)) / total),
    });
    expect(q.currentSeason!.standardDays + q.currentSeason!.twoWayDays).toBe(total);
    expect(q.capHitDelta).toBe(q.currentSeason!.standardPay);
    expect(q.roster).toEqual({ standardBefore: 14, standardAfter: 15, twoWayBefore: null });
    expect(Number.isInteger(q.capHitDelta)).toBe(true);
  });
  it('two-season original retains the remainder with protection; future year uses its own covered scale', () => {
    const q = quoteUnilateralConversion(base({ contract: { id: 'c', playerId: 't1', teamId: 'BOS', type: 'TWO_WAY', years: [
      { season: 2026, baseSalary: 636_435, guaranteeType: 'FULL', guaranteeAmount: 636_435 },
      { season: 2027, baseSalary: 660_000, guaranteeType: 'NONE', guaranteeAmount: 0 },
    ] } }));
    expect(q.years).toEqual([
      { season: 2026, annualMinimum: minByYos[1], baseSalary: minByYos[1], guaranteeType: 'FULL', guaranteeAmount: minByYos[1], yos: 1, scaleSource: 'CBA_EXHIBIT' },
      { season: 2027, annualMinimum: Math.round(minByYos[2]! * 1.1), baseSalary: Math.round(minByYos[2]! * 1.1), guaranteeType: 'NONE', guaranteeAmount: 0, yos: 2, scaleSource: 'PROJECTION' },
    ]);
  });
  it('missing future minimum evidence refuses instead of extrapolating', () => {
    const q = quoteUnilateralConversion(base({ minimumScales: [{ season: 2026, byYos: minByYos, source: 'CBA_EXHIBIT' }], contract: { id: 'c', playerId: 't1', teamId: 'BOS', type: 'TWO_WAY', years: [
      { season: 2026, baseSalary: 1, guaranteeType: 'FULL', guaranteeAmount: 1 }, { season: 2027, baseSalary: 1, guaranteeType: 'FULL', guaranteeAmount: 1 },
    ] } }));
    expect(q.ok).toBe(false);
    expect(q.blockers.map((b) => b.code)).toContain('CONTRACT_TERM_UNAVAILABLE');
  });
  it('the window closes at the team final regular-season tipoff, and a missing schedule fails closed', () => {
    expect(quoteUnilateralConversion(base({ lastRegularSeasonGame: { gameId: 'g', lifecycle: 'IN_PROGRESS', scheduledStartAt: null, clockSource: 'SIMULATED_SCHEDULE' } })).blockers.map((b) => b.code)).toContain('CONVERSION_WINDOW_CLOSED');
    expect(quoteUnilateralConversion(base({ lastRegularSeasonGame: { gameId: 'g', lifecycle: 'FINAL', scheduledStartAt: null, clockSource: 'SIMULATED_SCHEDULE' } })).blockers.map((b) => b.code)).toContain('CONVERSION_WINDOW_CLOSED');
    expect(quoteUnilateralConversion(base({ lastRegularSeasonGame: null })).blockers.map((b) => b.code)).toContain('CONVERSION_WINDOW_CLOSED');
    expect(quoteUnilateralConversion(base({ date: end })).ok).toBe(true);
  });
  it('refuses a full standard roster, a hard cap breach, a non-two-way, and unknown YOS', () => {
    expect(quoteUnilateralConversion(base({ standardContracts: 15 })).blockers.map((b) => b.code)).toContain('STANDARD_ROSTER_FULL');
    expect(quoteUnilateralConversion(base({ hardCapLine: 150_100_000 })).blockers.map((b) => b.code)).toContain('HARD_CAP_EXCEEDED');
    expect(quoteUnilateralConversion(base({ contract: { ...base().contract, type: 'STANDARD' } })).blockers.map((b) => b.code)).toContain('CONTRACT_TERM_UNAVAILABLE');
    expect(quoteUnilateralConversion(base({ yos: null })).blockers.map((b) => b.code)).toContain('CONTRACT_TERM_UNAVAILABLE');
  });
  it('a preseason conversion pays the whole season as standard', () => {
    const q = quoteUnilateralConversion(base({ date: '2026-09-15' }));
    expect(q.currentSeason).toMatchObject({ standardDays: total, twoWayDays: 0, standardPay: minByYos[1], twoWayPay: 0 });
  });
  it('a conversion before July 1 of the next cap year cannot reach past seasons', () => {
    const q = quoteUnilateralConversion(base({ date: '2027-07-01', calendar: buildLeagueCalendar(2027), contract: { id: 'c', playerId: 't1', teamId: 'BOS', type: 'TWO_WAY', years: [
      { season: 2026, baseSalary: 636_435, guaranteeType: 'FULL', guaranteeAmount: 636_435 },
      { season: 2027, baseSalary: 660_000, guaranteeType: 'FULL', guaranteeAmount: 660_000 },
    ] } }));
    expect(q.years.map((y) => y.season)).toEqual([2027]);
  });
  it('declares that negotiated replacement is a separate workflow', () => {
    expect(quoteUnilateralConversion(base()).negotiatedWorkflowAvailable).toBe(false);
  });
});
