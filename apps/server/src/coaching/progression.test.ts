import { afterEach, describe, expect, it } from 'vitest';
import { award, coach, game, openSaveDb, playoffSeries, saveMeta, type SaveHandle } from '@nba/schema';
import { historyArchiveView } from '../history/archive.js';
import { fixture, USER } from '../draft/testFixture.js';
import { ensureCoachingProfiles } from './coachService.js';
import { headCoachStaffId } from '../franchise/staffService.js';
import { COACH_XP, CoachPerkError, coachPerkEnv, recordDevelopmentMilestone, trainingPerkSpeed, coachPerkView, ensureCoachProgression, progressionState, settleCoachProgression, teamPerkTiers, unlockCoachPerk } from './progression.js';

let save: SaveHandle | undefined;
afterEach(() => save?.close());
function setup() {
  save = fixture({ open: false });
  ensureCoachingProfiles(save);
  // Level start: nobody has starting XP, so only receipts move it.
  save.db.update(coach).set({ tacticalOffense: 60, tacticalDefense: 60, playerDevelopment: 60, manManagement: 60 }).run();
  ensureCoachProgression(save);
  return save;
}
let n = 0;
function play(s: SaveHandle, home: string, away: string, homeWins: boolean, status: 'FINAL' | 'SCHEDULED' = 'FINAL') {
  s.db.insert(game).values({ id: `g${n++}`, season: 2026, seasonType: 'REGULAR_SEASON', date: '2026-11-01', homeTeamId: home, awayTeamId: away, status,
    homeScore: status === 'FINAL' ? (homeWins ? 110 : 90) : null, awayScore: status === 'FINAL' ? (homeWins ? 90 : 110) : null,
    neutralSite: false, isPlayoffs: false, isCupGame: false, userInvolved: false }).run();
}

describe('COACH-4 progression', () => {
  it('isolates mutable progression reads and refreshes the memo after a rolled-back write', () => {
    const s = setup(), before = progressionState(s)!;
    progressionState(s)!.receipts.unpersisted = { staffId: 'none', xp: 1, source: 'COACH_OF_THE_YEAR', season: 2026 };
    expect(progressionState(s)).toEqual(before);
    expect(() => s.sqlite.transaction(() => {
      s.sqlite.prepare("UPDATE save_meta SET settings = json_remove(settings, '$.coachProgression')").run();
      expect(progressionState(s)).toBeUndefined();
      throw new Error('rollback progression');
    })()).toThrow('rollback progression');
    expect(progressionState(s)).toEqual(before);
  });

  it('awards overperformance once the regular season is complete, against the saved baseline', () => {
    const s = setup();
    play(s, USER, 'T01', true, 'SCHEDULED');
    settleCoachProgression(s, 2026);
    const base = progressionState(s)!.baselines['2026']![USER]!;
    expect(base.games).toBe(0);
    expect(base.expectedWinPct).toBeGreaterThanOrEqual(COACH_XP.expectedBase);
    expect(Object.keys(progressionState(s)!.receipts)).toHaveLength(0);
    s.sqlite.prepare("DELETE FROM game").run();
    for (let i = 0; i < 20; i++) play(s, USER, 'T01', true);
    settleCoachProgression(s, 2026);
    const head = headCoachStaffId(s, USER), st = progressionState(s)!;
    const expected = Math.min(COACH_XP.overperformanceCap, Math.round((20 - base.expectedWinPct * 20) * COACH_XP.overperformancePerWin));
    expect(st.receipts[`rs:2026:${USER}`]).toEqual({ staffId: head, xp: expected, source: 'REGULAR_SEASON_OVERPERFORMANCE', season: 2026 });
    expect(st.receipts['rs:2026:T01']!.xp).toBe(0);
    expect(st.receipts['coy:2026']).toEqual({ staffId: head, xp: 100, source: 'COACH_OF_THE_YEAR', season: 2026 });
    expect(s.db.select().from(award).all()).toContainEqual(expect.objectContaining({ type: 'COY', teamId: USER }));
    expect(historyArchiveView(s, 2026).awards.find(a => a.type === 'COY')?.winners).toEqual([expect.objectContaining({ provenance: 'SIMULATED' })]);
    const before = JSON.stringify(st);
    settleCoachProgression(s, 2026);
    expect(JSON.stringify(progressionState(s))).toBe(before);
    const image = s.sqlite.serialize();
    for (let i = 0; i < 2; i++) {
      const reopened = openSaveDb(image);
      try { settleCoachProgression(reopened, 2026); expect(JSON.stringify(progressionState(reopened))).toBe(before); }
      finally { reopened.close(); }
    }
  });

  it('rolls back the season vote and XP together when award persistence fails', () => {
    const s = setup();
    play(s, USER, 'T01', true, 'SCHEDULED');
    settleCoachProgression(s, 2026);
    s.sqlite.prepare('DELETE FROM game').run();
    play(s, USER, 'T01', true);
    const snapshot = () => ({ meta: s.db.select().from(saveMeta).all(), awards: s.db.select().from(award).all() });
    const before = snapshot();
    s.sqlite.exec("CREATE TRIGGER fail_coy BEFORE INSERT ON award WHEN NEW.type='COY' BEGIN SELECT RAISE(ABORT, 'award rollback injection'); END");
    expect(() => settleCoachProgression(s, 2026)).toThrow('award rollback injection');
    s.sqlite.exec('DROP TRIGGER fail_coy');
    expect(snapshot()).toEqual(before);
    settleCoachProgression(s, 2026);
    expect(progressionState(s)!.receipts['coy:2026']).toBeDefined();
  });

  it('does not invent award evidence for a replacement coach or a legacy baseline', () => {
    const s = setup();
    play(s, USER, 'T01', true, 'SCHEDULED');
    settleCoachProgression(s, 2026);
    const state = progressionState(s)!;
    delete state.baselines['2026']!['T01']!.staffId;
    s.sqlite.prepare("UPDATE save_meta SET settings=json_set(settings,'$.coachProgression',json(?))").run(JSON.stringify(state));
    s.sqlite.prepare('UPDATE staff SET team_id=NULL WHERE id=?').run(headCoachStaffId(s, USER));
    s.sqlite.prepare('UPDATE staff SET team_id=? WHERE id=?').run(USER, headCoachStaffId(s, 'T02'));
    s.sqlite.prepare('DELETE FROM game').run();
    play(s, USER, 'T01', true);
    settleCoachProgression(s, 2026);
    expect(s.db.select().from(award).all()).toEqual([]);
    expect(progressionState(s)!.receipts['coy:2026']).toBeUndefined();
  });

  it('persists the seeded tie keys used by the season vote', () => {
    const s = setup();
    play(s, USER, 'T01', true, 'SCHEDULED');
    settleCoachProgression(s, 2026);
    const state = progressionState(s)!;
    for (const teamId of [USER, 'T01']) state.baselines['2026']![teamId]!.expectedWinPct = 0.5;
    s.sqlite.prepare("UPDATE save_meta SET settings=json_set(settings,'$.coachProgression',json(?))").run(JSON.stringify(state));
    s.sqlite.prepare('DELETE FROM game').run();
    play(s, USER, 'T01', true); play(s, USER, 'T01', false);
    settleCoachProgression(s, 2026);
    const vote = progressionState(s)!.awardVotes!['2026']!;
    expect(vote.candidates).toHaveLength(2);
    expect(vote.candidates[0]!.score).toBe(vote.candidates[1]!.score);
    expect(vote.winner.tieKey).toBe([...vote.candidates.map(c => c.tieKey)].sort()[0]);
    expect(vote.winner.staffId).toBe(progressionState(s)!.receipts['coy:2026']!.staffId);
  });

  it('caps upgrades at Gold even with spare points', () => {
    const s = setup(), state = progressionState(s)!, head = headCoachStaffId(s, USER);
    state.coaches[head] = { xp: 10000, spent: 0, tiers: {}, manual: true };
    s.sqlite.prepare("UPDATE save_meta SET settings=json_set(settings,'$.coachProgression',json(?))").run(JSON.stringify(state));
    for (let tier = 1; tier <= 3; tier++) unlockCoachPerk(s, { perkId: 'ATO_SAVANT' });
    const before = progressionState(s);
    expect(() => unlockCoachPerk(s, { perkId: 'ATO_SAVANT' })).toThrow(/Gold|maximum|Max|tier/i);
    expect(progressionState(s)).toEqual(before);
  });

  it('rejects repeated tier upgrades and stale coach cards without spending twice', () => {
    const s = setup(), state = progressionState(s)!, head = headCoachStaffId(s, USER);
    state.coaches[head] = { xp: 1000, spent: 0, tiers: {}, manual: true };
    s.sqlite.prepare("UPDATE save_meta SET settings=json_set(settings,'$.coachProgression',json(?))").run(JSON.stringify(state));
    const request = { perkId: 'ATO_SAVANT', staffId: head, expectedTier: 0 };
    unlockCoachPerk(s, request);
    const before = progressionState(s);
    expect(() => unlockCoachPerk(s, request)).toThrow(/changed|refresh/i);
    expect(() => unlockCoachPerk(s, { ...request, expectedTier: 1, staffId: 'previous-coach' })).toThrow(/changed|refresh/i);
    expect(progressionState(s)).toEqual(before);
  });

  it('grants one receipt per won playoff series and auto-spends CPU points deterministically', () => {
    const s = setup();
    for (const [id, round] of [['2026-R1-E1', 'R1'], ['2026-FINALS', 'FINALS'], ['2026-PLAY_IN_7_8-E', 'PLAY_IN_7_8']] as const) {
      s.db.insert(playoffSeries).values({ id, season: 2026, round, conference: null, highSeedTeamId: 'T01', lowSeedTeamId: 'T02', highSeed: 1, lowSeed: 8,
        bestOf: 7, format: '2-2-1-1-1', gameIds: [], highWins: 4, lowWins: 0, winnerTeamId: 'T01' }).run();
    }
    settleCoachProgression(s, 2026);
    settleCoachProgression(s, 2026);
    const head = headCoachStaffId(s, 'T01'), e = progressionState(s)!.coaches[head]!;
    expect(e.xp).toBe(COACH_XP.series.R1! + COACH_XP.series.FINALS!);
    expect(e.spent).toBe(Math.floor(e.xp / COACH_XP.perPoint));
    expect(Object.values(e.tiers).every(t => t === 1)).toBe(true);
    expect(e.tiers.COVERAGE_CHAMELEON).toBeUndefined();
    expect(teamPerkTiers(s).get('T01')).toEqual(e.tiers);
  });

  it('lets the user spend points manually and refuses unsupported or unaffordable perks', () => {
    const s = setup();
    const st = progressionState(s)!, head = headCoachStaffId(s, USER);
    st.coaches[head] = { xp: 300, spent: 0, tiers: {}, manual: true };
    s.sqlite.prepare("UPDATE save_meta SET settings = json_set(settings, '$.coachProgression', json(?))").run(JSON.stringify(st));
    expect(() => unlockCoachPerk(s, { perkId: 'BADGE_FORGER' })).toThrow(CoachPerkError);
    expect(() => unlockCoachPerk(s, { perkId: 'NOPE' })).toThrow(CoachPerkError);
    unlockCoachPerk(s, { perkId: 'ATO_SAVANT' });
    const view = unlockCoachPerk(s, { perkId: 'ATO_SAVANT' });
    expect(view.perks.find(p => p.id === 'ATO_SAVANT')!.tier).toBe(2);
    expect(view.points).toBe(0);
    expect(() => unlockCoachPerk(s, { perkId: 'ATO_SAVANT' })).toThrow(/Not enough/);
    expect(coachPerkView(s).perks.find(p => p.id === 'COVERAGE_CHAMELEON')).toMatchObject({ unsupported: null, nextCost: 1 });
  });

  it('builds a game env with engine perks only, and nothing when neither bench has one', () => {
    const tiers = new Map([['H', { PNR_SURGEON: 2 as const, ROOKIE_ACCELERATOR: 3 as const }], ['C', { LOCKER_ROOM_ZEN: 1 as const }]]);
    expect(coachPerkEnv(tiers, 'H', 'X')).toEqual({ coachPerks: { home: { PNR_SURGEON: 2 } } });
    expect(coachPerkEnv(tiers, 'C', 'X')).toEqual({});
    const chess = new Map([['H', { SERIES_CHESSMASTER: 2 as const }]]);
    expect(coachPerkEnv(chess, 'H', 'X', 2)).toEqual({});
    expect(coachPerkEnv(chess, 'H', 'X', 3)).toEqual({ coachPerks: { home: { SERIES_CHESSMASTER: 2 } } });
  });

  it('scales P10-9 speed for Rookie Accelerator (age <= 23) and Shot Doctor (catch-and-shoot) only', () => {
    expect(trainingPerkSpeed({ ROOKIE_ACCELERATOR: 1 }, 23, 'POST_SCORING')).toBe(1.15);
    expect(trainingPerkSpeed({ ROOKIE_ACCELERATOR: 3 }, 24, 'POST_SCORING')).toBe(1);
    expect(trainingPerkSpeed({ ROOKIE_ACCELERATOR: 2, SHOT_DOCTOR: 3 }, 21, 'CATCH_SHOOT_3')).toBeCloseTo(1.25 * 1.2, 10);
    expect(trainingPerkSpeed(undefined, 20, 'CATCH_SHOOT_3')).toBe(1);
  });

  it('caps development-milestone XP per coach per season and never repeats a receipt', () => {
    const s = setup(), head = headCoachStaffId(s, USER);
    for (const [pid, goal] of [['p1', 'FLOOR_GENERAL'], ['p1', 'FLOOR_GENERAL'], ['p2', 'FLOOR_GENERAL'], ['p3', 'MICROWAVE_SCORER'], ['p4', 'MOVEMENT_SHOOTER']] as const) {
      recordDevelopmentMilestone(s, USER, pid, goal, 2026);
    }
    const st = progressionState(s)!;
    expect(st.coaches[head]!.xp).toBe(COACH_XP.devMilestoneSeasonCap);
    expect(Object.keys(st.receipts).filter(k => k.startsWith('dev:'))).toHaveLength(COACH_XP.devMilestoneSeasonCap / COACH_XP.devMilestone);
  });
});
