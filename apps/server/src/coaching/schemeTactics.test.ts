import { existsSync, readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LeagueFile } from '@nba/league-import';
import { teamTactics } from '@nba/schema';
import { desc, eq } from 'drizzle-orm';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { engineTactics, loadTactics, saveTactics, type GamePlanTactics } from '../save/gamePlan.js';
import { updateGamePlan } from '../save/gamePlanView.js';
import { buildTeamSnapshot } from '../save/exhibition.js';
import { applyPlayoffDynamics } from '../season/playoffDynamics.js';
import { adjustmentLayer } from './adjustments/layer.js';
import { updateTeamAdjustments } from './adjustments/state.js';
import { applyCoachSuggestion } from './adjustments/view.js';
import { LOCK_LEVERS } from './adjustments/week.js';
import { ensureCoachingProfiles } from './coachService.js';
import { loadDelegation, saveDelegation } from './delegation.js';

const USER = 'BOS';
const hasLeague = existsSync(DEFAULT_LEAGUE);
const s = hasLeague ? createSaveFromLeague(':memory:', JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile, { name: 'scheme', saveSeed: 9, userTeamId: USER }) : undefined!;
if (hasLeague) ensureCoachingProfiles(s);
beforeEach(() => { s?.sqlite.exec('SAVEPOINT scheme'); });
afterEach(() => { s?.sqlite.exec('ROLLBACK TO scheme; RELEASE scheme'); });
afterAll(() => { s?.close(); });

const KEYS = ['defenseScheme', 'helpPolicy', 'playbook', 'isoHunt', 'transitionPolicy', 'reboundPolicy', 'foulTroublePolicy'] as const;
const CHOSEN = { defenseScheme: 'ZONE_2_3', helpPolicy: 'NAIL_HELP', playbook: 'CHICAGO', isoHunt: true, transitionPolicy: 'PUSH', reboundPolicy: 'CRASH', foulTroublePolicy: 'IGNORE' } as const;
const NEUTRAL = { defenseScheme: 'MAN', helpPolicy: 'STANDARD', playbook: 'BALANCED', isoHunt: false, transitionPolicy: 'STANDARD', reboundPolicy: 'NORMAL', foulTroublePolicy: 'STANDARD' } as const;
const row = () => s.db.select().from(teamTactics).where(eq(teamTactics.teamId, USER)).orderBy(desc(teamTactics.version)).get()!;
const absent = (t: object) => KEYS.filter(k => k in t);

describe.skipIf(!hasLeague)('wave-1 tactics persistence', () => {
  it('stores each field, keeps it across partial saves and returns to neutral', () => {
    expect(absent(loadTactics(s, USER))).toEqual([]);
    saveTactics(s, USER, { tempo: 'NORMAL', shotProfile: 0, ...CHOSEN });
    expect(loadTactics(s, USER)).toMatchObject(CHOSEN);
    expect(row()).toMatchObject({ defenseBase: 'ZONE_2_3', reboundStrategy: 'CRASH', foulTroublePolicy: 'IGNORE' });
    expect(row().lateGame).toMatchObject({ helpPolicy: 'NAIL_HELP', playbook: 'CHICAGO', isoHunt: true, transitionPolicy: 'PUSH' });
    saveTactics(s, USER, { tempo: 'FAST' });
    expect(loadTactics(s, USER)).toMatchObject(CHOSEN);
    saveTactics(s, USER, NEUTRAL);
    expect(absent(loadTactics(s, USER))).toEqual([]);
    expect(row()).toMatchObject({ defenseBase: 'MAN', reboundStrategy: 'NORMAL', foulTroublePolicy: 'STANDARD' });
    expect(Object.keys(row().lateGame)).toEqual(['pnrHuntPolicy']);
  });

  it('rejects invalid values without writing', () => {
    const before = s.sqlite.serialize();
    for (const bad of [{ defenseScheme: 'ZONE_3_2' }, { helpPolicy: 'X' }, { playbook: 'X' }, { isoHunt: 'yes' }, { transitionPolicy: 'X' }, { reboundPolicy: 'X' }, { foulTroublePolicy: 'X' }]) {
      expect(() => saveTactics(s, USER, { tempo: 'NORMAL', shotProfile: 0, ...bad })).toThrow();
    }
    expect(s.sqlite.serialize()).toEqual(before);
  });

  it('builds the same snapshot from explicit neutral values as from none, blitz included', () => {
    saveTactics(s, USER, { tempo: 'NORMAL', shotProfile: 0, pnrCoverageScheme: 'BLITZ_AND_RECOVER' });
    const absentSnapshot = buildTeamSnapshot(s, USER);
    updateGamePlan(s, USER, { tactics: { tempo: 'NORMAL', shotProfile: 0, pnrCoverageScheme: 'BLITZ_AND_RECOVER', ...NEUTRAL } });
    expect(buildTeamSnapshot(s, USER)).toEqual(absentSnapshot);
  });

  it('passes through to the engine and the team snapshot, and leaves other teams unset', () => {
    expect(absent(engineTactics({ tempo: 'NORMAL', shotProfile: 0 }))).toEqual([]);
    updateGamePlan(s, USER, { tactics: { tempo: 'NORMAL', shotProfile: 0, ...CHOSEN } });
    expect(buildTeamSnapshot(s, USER).tactics).toMatchObject(CHOSEN);
    expect(absent(buildTeamSnapshot(s, 'LAL').tactics)).toEqual([]);
  });
});

describe.skipIf(!hasLeague)('help and transition adjustments under GM control', () => {
  const adjust = () => updateTeamAdjustments(s, 2026, USER, state => ({ ...state, active: {
    HELP: { lever: 'HELP', value: 'STAY_HOME', appliedOn: '2026-11-02', appliedAtGp: 5, snapshot: undefined as never, trigger: 'T', reason: 'r' },
    TRANSITION: { lever: 'TRANSITION', value: 'SET', appliedOn: '2026-11-02', appliedAtGp: 5, snapshot: undefined as never, trigger: 'T', reason: 'r' } } }));

  it('maps both levers to their locks', () => {
    expect(LOCK_LEVERS).toMatchObject({ helpPolicy: 'HELP', transitionPolicy: 'TRANSITION' });
  });

  it('never reaches a full-GM team or a locked setting', () => {
    adjust();
    expect(buildTeamSnapshot(s, USER).tactics.helpPolicy).toBeUndefined();
    saveDelegation(s, { ...loadDelegation(s, USER), mode: 'SEMI_COLLABORATIVE', tacticLocks: ['helpPolicy'] });
    expect(Object.keys(adjustmentLayer(s, USER))).toEqual(['TRANSITION']);
    const tactics = buildTeamSnapshot(s, USER).tactics;
    expect(tactics.transitionPolicy).toBe('SET');
    expect(tactics.helpPolicy).toBeUndefined();
  });

  it('saves an accepted suggestion into the GM plan', () => {
    updateTeamAdjustments(s, 2026, USER, state => ({ ...state, pendingSuggestion: { lever: 'HELP', value: 'NAIL_HELP', suggestedOn: '2026-11-02', trigger: 'DRIVING_LANES', reason: 'r' } }));
    applyCoachSuggestion(s, USER);
    expect(loadTactics(s, USER).helpPolicy).toBe('NAIL_HELP');
  });
});

describe.skipIf(!hasLeague)('wave-1 delegation and playoff locks', () => {
  beforeEach(() => { saveTactics(s, USER, { tempo: 'NORMAL', shotProfile: 0, ...CHOSEN } satisfies GamePlanTactics); });

  it('leaves every field neutral under a full coach', () => {
    const board = saveDelegation(s, { ...loadDelegation(s, USER), mode: 'FULL_COACH' });
    expect(absent(board.tactics)).toEqual([]);
    expect(absent(buildTeamSnapshot(s, USER).tactics)).toEqual([]);
  });

  it('copies only the locked GM values under shared control, including in the playoffs', () => {
    saveDelegation(s, { ...loadDelegation(s, USER), mode: 'SEMI_COLLABORATIVE', tacticLocks: ['defenseScheme', 'playbook', 'isoHunt', 'foulTroublePolicy'] });
    const snapshot = buildTeamSnapshot(s, USER);
    expect(snapshot.tactics).toMatchObject({ defenseScheme: 'ZONE_2_3', playbook: 'CHICAGO', isoHunt: true, foulTroublePolicy: 'IGNORE' });
    for (const key of ['helpPolicy', 'transitionPolicy', 'reboundPolicy'] as const) expect(snapshot.tactics[key]).toBeUndefined();
    const playoff = applyPlayoffDynamics(s, snapshot, { round: 'R1', gameNumber: 1, elimination: false });
    expect(playoff.tactics).toMatchObject({ defenseScheme: 'ZONE_2_3', playbook: 'CHICAGO', isoHunt: true });
    updateGamePlan(s, USER, { tactics: { ...NEUTRAL } as unknown as GamePlanTactics });
    // Only locked fields accept GM edits.
    expect(loadTactics(s, USER)).toMatchObject({ helpPolicy: 'NAIL_HELP', transitionPolicy: 'PUSH', reboundPolicy: 'CRASH' });
    expect(loadTactics(s, USER).defenseScheme).toBeUndefined();
  });
});
