import { afterEach, describe, expect, it } from 'vitest';
import { openSaveDb, saveMeta } from '@nba/schema';
import { cleanup, fixture, track, USER } from '../draft/testFixture.js';
import { ensureCoachingProfiles } from './coachService.js';
import { loadDelegation, saveDelegation } from './delegation.js';
import { coachingGuardrailConflicts, readCoachDecisions, recordCoachDecision, priorSeriesCoverage } from './decisions.js';
afterEach(cleanup);
const plan = () => ({ tactics: { tempo: 1, threePointBias: 0.05, pnrCoverageScheme: 'DROP' as const },
  rotation: { players: Array.from({ length: 5 }, (_, i) => ({ playerId: `p${i}`, starter: true, targetMinutes: 48 })) },
  players: Array.from({ length: 5 }, (_, i) => ({ playerId: `p${i}`, name: `Player ${i}`, available: true })) });
function setup() { const s = fixture({ open: false }); ensureCoachingProfiles(s); return s; }
describe('coaching decision receipts', () => {
  it('does not record automated decisions or change settings in manual mode', () => {
    const s = setup(), before = s.sqlite.serialize();
    expect(recordCoachDecision(s, { teamId: USER, season: 2026, date: '2027-06-27', kind: 'WEEKLY', plan: plan() })).toBe(false);
    expect(s.sqlite.serialize()).toEqual(before);
  });
  it('records the actual processed date and choices once, with immutable history across reopen', () => {
    const s = setup(); saveDelegation(s, { ...loadDelegation(s, USER), mode: 'FULL_COACH' });
    const input = { teamId: USER, season: 2026, date: '2027-06-27', kind: 'WEEKLY' as const, plan: plan() };
    expect(recordCoachDecision(s, input)).toBe(true);
    expect(recordCoachDecision(s, input)).toBe(false);
    input.plan.tactics.tempo = 1.1;
    expect(s.db.select().from(saveMeta).get()!.currentDate).toBe('2027-06-20');
    const reopened = track(openSaveDb(s.sqlite.serialize()));
    expect(readCoachDecisions(reopened, USER)[0]).toMatchObject({ date: '2027-06-27', kind: 'WEEKLY', tactics: { tempo: 1 } });
  });
  it('rolls decision receipts back with their enclosing game transaction', () => {
    const s = setup(); saveDelegation(s, { ...loadDelegation(s, USER), mode: 'FULL_COACH' });
    const before = s.db.select().from(saveMeta).get()!.settings;
    expect(() => s.sqlite.transaction(() => { recordCoachDecision(s, { teamId: USER, season: 2026, date: '2027-06-27', kind: 'WEEKLY', plan: plan() }); throw Error('game rollback'); })()).toThrow('game rollback');
    expect(readCoachDecisions(s, USER)).toEqual([]);
    expect(s.db.select().from(saveMeta).get()!.settings).toEqual(before);
  });
  it('reports unavailable starters and violated minute floors explicitly', () => {
    const config = { ...loadDelegation(setup(), USER), mode: 'SEMI_COLLABORATIVE' as const, startingFive: ['gone'], minimumMinutes: { p0: 30 } };
    const active = plan(); active.rotation.players[0]!.targetMinutes = 20;
    const conflicts = coachingGuardrailConflicts(config, active);
    expect(conflicts.some(c => c.includes('starter') && c.includes('unavailable'))).toBe(true);
    expect(conflicts.some(c => c.includes('Player 0') && c.includes('30'))).toBe(true);
  });
  it('stores an observed CPU playoff coverage without inventing coaching history or rerunning a decision', () => {
    const s = setup();
    recordCoachDecision(s, { teamId: 'T01', season: 2026, date: '2027-05-01', kind: 'PLAYOFF', gameId: 'g1', seriesId: 'series', plan: plan() });
    expect(priorSeriesCoverage(s, 'T01', 'series')).toMatchObject({ gameId: 'g1', coverage: 'DROP' });
    expect(readCoachDecisions(s, 'T01')).toEqual([]);
    recordCoachDecision(s, { teamId: 'T01', season: 2026, date: '2027-05-02', kind: 'PLAYOFF', gameId: 'g2', seriesId: 'series', plan: plan() });
    recordCoachDecision(s, { teamId: 'T01', season: 2026, date: '2027-05-01', kind: 'PLAYOFF', gameId: 'g1', seriesId: 'series', plan: plan() });
    expect(priorSeriesCoverage(s, 'T01', 'series')?.gameId).toBe('g2');
  });
});
