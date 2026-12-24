import { existsSync, readFileSync } from 'node:fs';
import type { LeagueFile } from '@nba/league-import';
import { game, inboxMessage, openSaveDb, saveMeta, type SaveHandle } from '@nba/schema';
import { and, asc, eq, like } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { DEFAULT_LEAGUE } from '../../paths.js';
import { buildTeamSnapshot } from '../../save/exhibition.js';
import { createSaveFromLeagueTemplate } from '../../save/saveTemplate.js';
import { advance, initializeSeason } from '../../season/loop.js';
import { gameBox } from '../../season/views.js';
import { readAdjustments, updateTeamAdjustments } from './state.js';
import { runCoachingAdjustmentWeek } from './week.js';
import { loadDelegation, saveDelegation } from '../delegation.js';

const hasLeague = existsSync(DEFAULT_LEAGUE);

describe.skipIf(!hasLeague)('in-season coaching adjustments through the real season loop (COACH-ADAPT)', { timeout: 300_000 }, () => {
  const league = hasLeague ? (JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile) : (undefined as never);
  const saves: SaveHandle[] = [];
  afterAll(() => { for (const s of saves) if (s.sqlite.open) s.close(); });
  let save: SaveHandle;
  const date = (s: SaveHandle) => s.db.select().from(saveMeta).get()!.currentDate;

  it('reviews every team weekly: CPU coaches adjust, the full-GM user team only gets suggestions', () => {
    save = createSaveFromLeagueTemplate(':memory:', league, { name: 'adapt', saveSeed: 11, userTeamId: 'GSW' });
    saves.push(save);
    initializeSeason(save);
    for (let i = 0; i < 6; i++) expect(advance(save, 'week').stoppedReason).toBe('COMPLETED');
    const doc = readAdjustments(save, 2026);
    expect(Object.keys(doc.teams)).toHaveLength(30);
    for (const t of Object.values(doc.teams)) expect(t.lastReviewOn).not.toBeNull();
    const cpuChanges = doc.log.filter(e => e.teamId !== 'GSW' && e.kind === 'APPLY');
    expect(cpuChanges.length).toBeGreaterThan(0);
    // One tactical + one rotation change per team per review, never stacked past one step.
    const perReview = new Map<string, number>();
    for (const e of doc.log.filter(e => ['APPLY', 'FLIP', 'REVERT'].includes(e.kind))) perReview.set(`${e.teamId}:${e.date}`, (perReview.get(`${e.teamId}:${e.date}`) ?? 0) + 1);
    expect(Math.max(...perReview.values())).toBeLessThanOrEqual(2);
    expect(doc.teams.GSW!.active).toEqual({});
    expect(doc.log.filter(e => e.teamId === 'GSW' && ['APPLY', 'FLIP', 'REVERT'].includes(e.kind))).toEqual([]);
    expect(save.db.select().from(inboxMessage).where(like(inboxMessage.id, 'coach-adjust:%')).all()).toEqual([]); // full GM: Board only
  });

  it('is deterministic: the same week reviewed on a copy writes the same document, and a repeat date is a no-op', () => {
    const copy = openSaveDb(save.sqlite.serialize());
    saves.push(copy);
    const today = date(save);
    const run = (s: SaveHandle) => { s.sqlite.exec('SAVEPOINT r'); runCoachingAdjustmentWeek(s, 2026, '2026-12-15'); const d = readAdjustments(s, 2026); s.sqlite.exec('ROLLBACK TO r; RELEASE r'); return d; };
    expect(run(copy)).toEqual(run(save));
    const before = readAdjustments(save, 2026);
    const lastReview = Object.values(before.teams)[0]!.lastReviewOn!;
    save.sqlite.exec('SAVEPOINT again'); runCoachingAdjustmentWeek(save, 2026, lastReview);
    expect(readAdjustments(save, 2026)).toEqual(before);
    save.sqlite.exec('ROLLBACK TO again; RELEASE again');
    expect(date(save)).toBe(today);
  });

  it('feeds the merged plan into games and shows it on the box score', () => {
    const changed = readAdjustments(save, 2026).log.find(e => e.kind === 'APPLY' && e.teamId !== 'GSW')!;
    const after = save.db.select().from(game).where(and(eq(game.status, 'FINAL'), eq(game.homeTeamId, changed.teamId))).orderBy(asc(game.date)).all().filter(g => g.date > changed.date)[0];
    if (after && readAdjustments(save, 2026).teams[changed.teamId]!.active[changed.lever!]) expect(gameBox(save, after.id)!.home.coachNote).toMatch(/^Coach adjustments in effect: /);
    // A CPU team's simulated tactics move with an injected tempo change, and back without it.
    save.sqlite.exec('SAVEPOINT t');
    updateTeamAdjustments(save, 2026, 'BOS', s => ({ ...s, active: {} }));
    const plain = buildTeamSnapshot(save, 'BOS').tactics.tempo;
    updateTeamAdjustments(save, 2026, 'BOS', s => ({ ...s, active: { TEMPO: { lever: 'TEMPO', value: -1, appliedOn: '2026-11-01', appliedAtGp: 5, snapshot: { gp: 5, w: 2, l: 3, pts: 0, oppPts: 0, fga: 0, fg3a: 0, fg3m: 0, tov: 0, oppFga: 0, oppFg3a: 0, oppFg3m: 0, poss: 0 }, trigger: 'T', reason: 'r' } } }));
    expect(buildTeamSnapshot(save, 'BOS').tactics.tempo).toBeLessThan(plain);
    updateTeamAdjustments(save, 2026, 'BOS', s => ({ ...s, active: {} }));
    expect(buildTeamSnapshot(save, 'BOS').tactics.tempo).toBe(plain);
    save.sqlite.exec('ROLLBACK TO t; RELEASE t');
  });

  it('applies a pending suggestion to the GM\'s saved tactics in one click', async () => {
    const app = buildApp(save);
    try {
      const reviewed = readAdjustments(save, 2026).teams.GSW!;
      updateTeamAdjustments(save, 2026, 'GSW', s => ({ ...s, pendingSuggestion: { lever: 'SHOT_MIX', value: 1, suggestedOn: date(save), trigger: 'HOT_FROM_THREE', reason: 'More threes.' } }));
      const before = (await app.inject({ method: 'GET', url: '/api/teams/GSW/game-plan' })).json() as { tactics: { shotProfile: number }; coachBoard: { adjustments: { suggestion: unknown } } };
      expect(before.coachBoard.adjustments.suggestion).toMatchObject({ label: 'Shot mix', change: 'More threes' });
      const r = await app.inject({ method: 'POST', url: '/api/teams/GSW/game-plan/apply-suggestion' });
      expect(r.statusCode).toBe(200);
      const after = r.json() as typeof before;
      expect(after.tactics.shotProfile).toBe(Math.min(2, before.tactics.shotProfile + 1));
      expect(after.coachBoard.adjustments.suggestion).toBeNull();
      expect((await app.inject({ method: 'POST', url: '/api/teams/GSW/game-plan/apply-suggestion' })).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url: '/api/teams/BOS/game-plan/apply-suggestion' })).statusCode).toBe(403);
      expect(readAdjustments(save, 2026).teams.GSW!.active).toEqual(reviewed.active);
    } finally { await app.close(); }
  });

  it('lets a Full Coach user team adjust on its own and logs each change to the inbox', () => {
    save.sqlite.exec('SAVEPOINT fc');
    saveDelegation(save, { ...loadDelegation(save, 'GSW'), mode: 'FULL_COACH' });
    updateTeamAdjustments(save, 2026, 'GSW', s => ({ ...s, lastReviewOn: null, active: {}, pendingSuggestion: null }));
    // Force a clear slump signal for GSW by reviewing on the next weekly date with real stats; any change must reach the inbox.
    runCoachingAdjustmentWeek(save, 2026, '2026-12-20');
    const doc = readAdjustments(save, 2026);
    const mine = doc.log.filter(e => e.teamId === 'GSW' && e.date === '2026-12-20' && ['APPLY', 'FLIP', 'REVERT'].includes(e.kind));
    const inbox = save.db.select().from(inboxMessage).where(like(inboxMessage.id, 'coach-adjust:%')).all();
    expect(inbox.map(m => m.id).sort()).toEqual(mine.map(e => `coach-adjust:${e.id}`).sort());
    expect(doc.teams.GSW!.pendingSuggestion).toBeNull();
    save.sqlite.exec('ROLLBACK TO fc; RELEASE fc');
  });

  it('costs well under 1 ms per team per weekly review', () => {
    const samples: number[] = [];
    for (let i = 0; i < 7; i++) {
      save.sqlite.exec('SAVEPOINT p');
      const t0 = performance.now();
      runCoachingAdjustmentWeek(save, 2026, `2026-12-${String(20 + i).padStart(2, '0')}`);
      samples.push(performance.now() - t0);
      save.sqlite.exec('ROLLBACK TO p; RELEASE p');
    }
    const median = samples.sort((a, b) => a - b)[3]!;
    console.info(`[COACH-ADAPT] weekly review: ${median.toFixed(2)} ms for 30 teams (${(median / 30).toFixed(3)} ms/team)`);
    expect(median / 30).toBeLessThan(1);
  });
});
