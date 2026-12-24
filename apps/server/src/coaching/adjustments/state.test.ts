import { openSaveDb, type SaveHandle } from '@nba/schema';
import { afterEach, describe, expect, it } from 'vitest';
import {
  archivedAdjustments, emptyDoc, readAdjustments, snapshotDelta, teamAdjustments, updateTeamAdjustments, writeAdjustments,
  type ActiveAdjustment, type AdjustmentEvent, type TeamStatSnapshot,
} from './state.js';

const handles: SaveHandle[] = [];
afterEach(() => { for (const h of handles.splice(0)) if (h.sqlite.open) h.close(); });
const open = (path: string | Buffer = ':memory:') => { const h = openSaveDb(path); handles.push(h); return h; };
const snap = (gp: number): TeamStatSnapshot => ({ gp, w: gp - 2, l: 2, pts: 110 * gp, oppPts: 105 * gp, fga: 88 * gp, fg3a: 35 * gp, fg3m: 13 * gp, tov: 13 * gp, oppFga: 87 * gp, oppFg3a: 34 * gp, oppFg3m: 12 * gp, poss: 99 * gp });
const tempo = (on: string, gp: number): ActiveAdjustment => ({ lever: 'TEMPO', value: -1, appliedOn: on, appliedAtGp: gp, snapshot: snap(gp), trigger: 'CLOSE_LOSSES_TURNOVERS', reason: 'Slowing down after close losses.' });
const event = (id: string, date: string): AdjustmentEvent => ({ id, teamId: 'BOS', coachId: 'c1', date, kind: 'APPLY', lever: 'TEMPO', from: null, to: -1, trigger: 'T', reason: 'r' });

describe('coaching adjustments state (Step 1)', () => {
  it('starts empty, then stores one team\'s active delta layer and log copy-on-write', () => {
    const h = open();
    expect(readAdjustments(h, 2026)).toEqual(emptyDoc(2026));
    expect(teamAdjustments(h, 2026, 'BOS').active).toEqual({});
    updateTeamAdjustments(h, 2026, 'BOS', s => ({ ...s, coachId: 'c1', lastReviewOn: '2026-11-02', active: { TEMPO: tempo('2026-11-02', 10) } }), [event('e1', '2026-11-02')]);
    const doc = readAdjustments(h, 2026);
    expect(doc.teams.BOS!.active.TEMPO).toMatchObject({ value: -1, appliedAtGp: 10 });
    expect(doc.log.map(e => e.id)).toEqual(['e1']);
    expect(Object.isFrozen(doc.teams.BOS)).toBe(true);
    expect(teamAdjustments(h, 2026, 'LAL')).toMatchObject({ active: {}, pendingSuggestion: null, frozenOn: null });
  });

  it('rolls back with the day transaction, including a nested savepoint', () => {
    const h = open();
    updateTeamAdjustments(h, 2026, 'BOS', s => ({ ...s, lastReviewOn: '2026-11-02' }));
    const before = readAdjustments(h, 2026);
    const boom = new Error('failed day');
    expect(() => h.sqlite.transaction(() => {
      updateTeamAdjustments(h, 2026, 'BOS', s => ({ ...s, lastReviewOn: '2026-11-09', active: { TEMPO: tempo('2026-11-09', 14) } }), [event('e2', '2026-11-09')]);
      throw boom;
    }).immediate()).toThrow(boom);
    expect(readAdjustments(h, 2026)).toEqual(before);
    h.sqlite.transaction(() => {
      try { h.sqlite.transaction(() => { updateTeamAdjustments(h, 2026, 'NYK', s => ({ ...s, lastReviewOn: 'x' })); throw boom; })(); } catch (e) { if (e !== boom) throw e; }
      updateTeamAdjustments(h, 2026, 'LAL', s => ({ ...s, lastReviewOn: '2026-11-09' }));
    }).immediate();
    expect(Object.keys(readAdjustments(h, 2026).teams).sort()).toEqual(['BOS', 'LAL']);
  });

  it('survives reopen byte-identically', () => {
    const h = open();
    updateTeamAdjustments(h, 2026, 'BOS', s => ({ ...s, active: { TEMPO: tempo('2026-11-02', 10) } }), [event('e1', '2026-11-02')]);
    const reopened = open(h.sqlite.serialize());
    expect(readAdjustments(reopened, 2026)).toEqual(readAdjustments(h, 2026));
  });

  it('archives the finished season at rollover, resets the hot row, and refuses to write an older season', () => {
    const h = open();
    updateTeamAdjustments(h, 2026, 'BOS', s => ({ ...s, active: { TEMPO: tempo('2026-11-02', 10) } }), [event('e1', '2026-11-02')]);
    const finished = readAdjustments(h, 2026);
    expect(readAdjustments(h, 2027)).toEqual(emptyDoc(2027));
    updateTeamAdjustments(h, 2027, 'BOS', s => ({ ...s, lastReviewOn: '2027-11-01' }));
    expect(archivedAdjustments(h, 2026)).toEqual(finished);
    expect(readAdjustments(h, 2027).log).toEqual([]);
    expect(readAdjustments(h, 2026)).toEqual(emptyDoc(2026)); // the hot row now belongs to 2027
    expect(() => writeAdjustments(h, emptyDoc(2026))).toThrow(/Refusing/);
    expect(() => writeAdjustments(h, { ...emptyDoc(2027), version: 2 } as never)).toThrow(/Invalid/);
  });

  it('measures the post-change evidence window as the difference of cumulative snapshots', () => {
    expect(snapshotDelta(snap(10), snap(15))).toEqual({ ...snap(5), w: 5, l: 0 }); // 8-2 then 13-2: 5-0 since
  });
});
