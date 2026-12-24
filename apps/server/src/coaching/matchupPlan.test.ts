import { existsSync, readFileSync } from 'node:fs';
import type { LeagueFile } from '@nba/league-import';
import { game, gameSimInput, saveMeta } from '@nba/schema';
import { and, asc, eq, or } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_LEAGUE } from '../paths.js';
import { buildTeamSnapshot } from '../save/exhibition.js';
import { loadTactics, saveTactics, type GamePlanTactics } from '../save/gamePlan.js';
import { createSaveFromLeagueTemplate } from '../save/saveTemplate.js';
import { liveSessionManager } from '../season/liveSession.js';
import { advance, initializeSeason } from '../season/loop.js';
import { deserializeGameSimInput, verifyAndReplayGame } from '../season/replay.js';
import { readAdjustments } from './adjustments/state.js';
import { ensureCoachingProfiles } from './coachService.js';
import { CPU_GAME_PLANS } from './cpuGamePlans.js';
import { effectiveCadence, loadDelegation, saveDelegation, type DelegationConfig } from './delegation.js';
import { matchupChanges, nextGamePlanView, unfamiliarity, type MatchupEvidence } from './matchupPlan.js';

const QUIET: MatchupEvidence = { recent: null, lastMeetingMargin: null, opponent: { star: null, threeRate: null, weakDefender: null }, backToBack: false, gamesSoon: 1, strongAhead: 0 };
const PLAN: GamePlanTactics = { tempo: 'NORMAL', shotProfile: 0 };

describe('matchup rules', () => {
  const picks = (e: Partial<MatchupEvidence>, plan: GamePlanTactics = PLAN) => matchupChanges({ ...QUIET, ...e }, plan).map(c => [c.setting, c.value]);

  it('changes nothing without evidence', () => {
    expect(picks({})).toEqual([]);
  });

  it('answers the opponent, the schedule and recent form once per setting, with reasons', () => {
    const e = { opponent: { star: { name: 'Star Guard', ppg: 31 }, threeRate: 0.45, weakDefender: 'Slow Wing' }, backToBack: true, lastMeetingMargin: -14,
      recent: { drtg: 124, tovRate: 0.18, threeRate: 0.4, threePct: 0.29 } };
    expect(picks(e)).toEqual([['pnrCoverageScheme', 'BLITZ_AND_RECOVER'], ['helpPolicy', 'STAY_HOME'], ['pnrHuntPolicy', 'WEAKEST_PERIMETER_DEFENDER'], ['tempo', 'SLOW'], ['shotProfile', -1]]);
    for (const c of matchupChanges({ ...QUIET, ...e }, PLAN)) expect(c.reason.length).toBeGreaterThan(20);
  });

  it('uses the previous meeting and shooting volume when there is no star', () => {
    expect(picks({ lastMeetingMargin: -12 })).toEqual([['pnrCoverageScheme', 'HIGH_HEDGE']]);
    expect(picks({ opponent: { ...QUIET.opponent, threeRate: 0.44 } })).toEqual([['pnrCoverageScheme', 'SWITCH_ALL'], ['helpPolicy', 'STAY_HOME']]);
    expect(picks({ strongAhead: 2 }, { tempo: 'VERY_SLOW', shotProfile: 0 })).toEqual([]);
  });

  it('lets COACH_DECIDES follow adaptivity and treats absent as weekly', () => {
    expect([0.8, 0.6, 0.3].map(a => effectiveCadence('COACH_DECIDES', a))).toEqual(['EVERY_GAME', 'WEEKLY', 'MONTHLY']);
    expect(effectiveCadence(undefined, 0.9)).toBe('WEEKLY');
    expect(effectiveCadence('HOLD', 0.9)).toBe('HOLD');
  });
});

const USER = 'GSW';
const hasLeague = existsSync(DEFAULT_LEAGUE);

describe.skipIf(!hasLeague)('one-game plan and familiarity in a save', () => {
  const s = hasLeague ? createSaveFromLeagueTemplate(':memory:', JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile, { name: 'matchup', saveSeed: 21, userTeamId: USER }) : undefined!;
  if (hasLeague) { ensureCoachingProfiles(s); initializeSeason(s); }
  beforeEach(() => { s.sqlite.exec('SAVEPOINT matchup'); });
  afterEach(() => { liveSessionManager.clearAll(); s.sqlite.exec('ROLLBACK TO matchup; RELEASE matchup'); });
  afterAll(() => { s?.close(); });

  const control = (extra: Partial<DelegationConfig>) => saveDelegation(s, { ...loadDelegation(s, USER), ...extra });
  const userGames = () => s.db.select().from(game).where(and(eq(game.status, 'SCHEDULED'), or(eq(game.homeTeamId, USER), eq(game.awayTeamId, USER)))).orderBy(asc(game.date)).all();
  const storedInput = (gameId: string) => {
    const row = s.db.select().from(gameSimInput).where(eq(gameSimInput.gameId, gameId)).get();
    return row ? deserializeGameSimInput(row.snapshot as Uint8Array, row.snapshotCodec) : null;
  };
  /** Advance day by day until the given game has been played. */
  const playThrough = (gameId: string) => { for (let i = 0; i < 60 && !storedInput(gameId); i++) advance(s, 'day'); return storedInput(gameId)!; };

  it('persists and echoes the cadence, rejects unknown values, and stays absent by default', () => {
    expect(control({}).config).not.toHaveProperty('cadence');
    expect(control({ cadence: 'MONTHLY' }).config.cadence).toBe('MONTHLY');
    expect(loadDelegation(s, USER).cadence).toBe('MONTHLY');
    expect(() => control({ cadence: 'DAILY' as never })).toThrow(/cadence/);
  });

  it('builds no plan and no familiarity unless the team plans every game', () => {
    for (const cadence of [undefined, 'WEEKLY', 'MONTHLY', 'HOLD'] as const) {
      expect(control({ mode: 'FULL_COACH', ...(cadence ? { cadence } : {}) }).nextGamePlan).toBeNull();
    }
    expect(storedInput(userGames()[0]!.id)).toBeNull();
    expect(playThrough(userGames()[0]!.id).env).not.toHaveProperty('familiarity');
  });

  it('only suggests under full GM control', () => {
    const before = buildTeamSnapshot(s, USER), saved = loadTactics(s, USER);
    const plan = control({ cadence: 'EVERY_GAME' }).nextGamePlan!;
    expect(plan).toMatchObject({ gameId: userGames()[0]!.id, mode: 'SUGGEST', unfamiliarity: 0 });
    expect(buildTeamSnapshot(s, USER)).toEqual(before);
    expect(loadTactics(s, USER)).toEqual(saved);
  });

  it('gives a simulated and a watched game the same input, and never saves the overlay', () => {
    control({ mode: 'FULL_COACH', cadence: 'EVERY_GAME' });
    const first = userGames()[0]!;
    const today = () => s.db.select({ d: saveMeta.currentDate }).from(saveMeta).get()!.d;
    while (today() < first.date) advance(s, 'day');
    const saved = loadTactics(s, USER);
    liveSessionManager.startSession(s, first.id);
    const live = liveSessionManager.getActiveSession(first.id)!.session.input;
    liveSessionManager.abandonSession(first.id);
    const simulated = playThrough(first.id);
    expect(JSON.parse(JSON.stringify(simulated.home.tactics))).toEqual(JSON.parse(JSON.stringify(live.home.tactics)));
    expect(JSON.parse(JSON.stringify(simulated.away.tactics))).toEqual(JSON.parse(JSON.stringify(live.away.tactics)));
    expect(simulated.env).toEqual(live.env);
    expect(verifyAndReplayGame(s, first.id)).toBeTruthy();
    expect(loadTactics(s, USER)).toEqual(saved);
  });

  it('charges for newly changed schemes, less with Coverage Chameleon, and not for settled ones', () => {
    const first = userGames()[0];
    playThrough(first!.id);
    const next = userGames()[0]!;
    const past = storedInput(first!.id)!;
    const was = (past.home.id === USER ? past.home : past.away).tactics;
    expect(unfamiliarity(s, USER, next, was)).toBe(0);
    const cost = unfamiliarity(s, USER, next, { ...was, defenseScheme: 'ZONE_2_3', playbook: 'CHICAGO' });
    expect(cost).toBe(1);
    const head = (s.sqlite.prepare("select id from staff where team_id = ? and role = 'HEAD_COACH'").get(USER) as { id: string }).id;
    s.sqlite.prepare("UPDATE save_meta SET settings = json_set(settings, '$.coachProgression.coaches.' || json_quote(?) || '.tiers.COVERAGE_CHAMELEON', 3)").run(head);
    expect(unfamiliarity(s, USER, next, { ...was, defenseScheme: 'ZONE_2_3', playbook: 'CHICAGO' })).toBe(0.45);
  });

  it('settles an adaptive coach sooner than a rigid one', () => {
    const play = (count: number) => { for (let i = 0; i < count; i++) playThrough(userGames()[0]!.id); };
    play(2);
    saveTactics(s, USER, { tempo: 'NORMAL', shotProfile: 0, defenseScheme: 'ZONE_2_3' });
    play(2);
    const next = userGames()[0]!, tactics = buildTeamSnapshot(s, USER).tactics;
    const at = (adaptivity: number) => { s.sqlite.prepare('update coach_profile set adaptivity = ?').run(adaptivity); return unfamiliarity(s, USER, next, tactics); };
    expect(at(0.9)).toBe(0);
    expect(at(0.3)).toBeGreaterThan(0);
  });

  it('reports the next game for a delegated team and leaves locked settings alone', () => {
    control({ mode: 'SEMI_COLLABORATIVE', tacticLocks: ['tempo', 'pnrCoverageScheme', 'helpPolicy', 'pnrHuntPolicy', 'shotProfile'], cadence: 'EVERY_GAME' });
    saveTactics(s, USER, { tempo: 'FAST', shotProfile: 1 });
    expect(nextGamePlanView(s, USER)).toMatchObject({ mode: 'APPLY', changes: [] });
    expect(nextGamePlanView(s, 'LAL')).toBeNull();
  });

  it('applies the overlay to a coached snapshot only', () => {
    const overlay = { gameOverlay: { defenseScheme: 'ZONE_2_3' as const } };
    expect(buildTeamSnapshot(s, USER, overlay).tactics.defenseScheme).toBeUndefined();
    control({ mode: 'FULL_COACH' });
    expect(buildTeamSnapshot(s, USER, overlay).tactics.defenseScheme).toBe('ZONE_2_3');
    expect(buildTeamSnapshot(s, USER).tactics.defenseScheme).toBeUndefined();
  });

  it('plans for adaptive CPU coaches only, the same way watched and simulated, only while the flag is on', () => {
    const was = CPU_GAME_PLANS.enabled;
    try {
      const first = userGames()[0]!;
      const today = () => s.db.select({ d: saveMeta.currentDate }).from(saveMeta).get()!.d;
      CPU_GAME_PLANS.enabled = true;
      for (let week = 0; week < 4; week++) advance(s, 'week');
      const next = userGames()[0]!;
      while (today() < next.date) advance(s, 'day');
      const opponent = next.homeTeamId === USER ? 'away' : 'home';
      s.sqlite.prepare('update coach_profile set adaptivity = 0.9').run();
      liveSessionManager.startSession(s, next.id);
      const live = liveSessionManager.getActiveSession(next.id)!.session.input;
      liveSessionManager.abandonSession(next.id);
      const simulated = playThrough(next.id);
      expect(JSON.parse(JSON.stringify(simulated[opponent].tactics))).toEqual(JSON.parse(JSON.stringify(live[opponent].tactics)));
      expect(simulated.env).toEqual(live.env);
      expect(verifyAndReplayGame(s, next.id)).toBeTruthy();
      const familiar = s.db.select().from(gameSimInput).all().map(r => deserializeGameSimInput(r.snapshot as Uint8Array, r.snapshotCodec).env.familiarity).filter(Boolean);
      expect(familiar.length).toBeGreaterThan(0);
      expect(storedInput(first.id)).not.toBeNull();
    } finally { CPU_GAME_PLANS.enabled = was; }
  });

  it('leaves every CPU game as before while the flag is off', () => {
    const was = CPU_GAME_PLANS.enabled;
    try {
      CPU_GAME_PLANS.enabled = false;
      s.sqlite.prepare('update coach_profile set adaptivity = 0.9').run();
      for (let week = 0; week < 3; week++) advance(s, 'week');
      const inputs = s.db.select().from(gameSimInput).all();
      expect(inputs.length).toBeGreaterThan(0);
      for (const r of inputs) expect(deserializeGameSimInput(r.snapshot as Uint8Array, r.snapshotCodec).env).not.toHaveProperty('familiarity');
    } finally { CPU_GAME_PLANS.enabled = was; }
  });

  it('makes no new adjustment or suggestion while holding', () => {
    control({ cadence: 'HOLD' });
    for (let week = 0; week < 6; week++) advance(s, 'week');
    expect(readAdjustments(s, 2026).log.filter(e => e.teamId === USER && ['APPLY', 'FLIP', 'REVERT', 'SUGGEST'].includes(e.kind))).toEqual([]);
    expect(readAdjustments(s, 2026).log.some(e => e.teamId !== USER)).toBe(true);
  });
});
