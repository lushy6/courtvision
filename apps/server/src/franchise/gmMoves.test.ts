import { describe, expect, it } from 'vitest';
import { openSaveDb, saveMeta, transactionLedger } from '@nba/schema';
import { acceptanceFixture } from '../transactions/acceptanceFixture.js';
import { initialGmCareer } from './gmCareer.js';
import { gmMovesView } from './gmMoves.js';

describe('ungraded signature moves', () => {
  it('attributes original team/date receipts, deduplicates and survives reopen without writes', () => {
    const s = acceptanceFixture();
    try {
      const meta = s.db.select().from(saveMeta).get()!;
      s.db.update(saveMeta).set({ settings: { ...meta.settings, gmCareer: initialGmCareer('A', '2026-12-01') } }).run();
      for (const [n, type] of (['TRADE', 'SIGN', 'RE_SIGN', 'EXTEND', 'DRAFT_PICK'] as const).entries()) {
        s.db.insert(transactionLedger).values({ id: `move-${n}`, transactionId: `tx-${n}`, seq: 0, timestamp: '2026-12-05T12:00:00Z', date: '2026-12-05', season: 2026, phase: 'REGULAR_SEASON_PRE_DEADLINE', type,
          teamId: 'A', teamIds: ['A'], playerIds: ['b'], pickIds: [], salaryDelta: 0, cashDelta: 0 }).run();
      }
      const first = s.db.select().from(transactionLedger).get()!;
      s.db.insert(transactionLedger).values({ ...first, id: 'duplicate', seq: 1 }).run();
      s.db.insert(transactionLedger).values({ ...first, id: 'rival', transactionId: 'rival', teamId: 'B' }).run();
      s.db.insert(transactionLedger).values({ ...first, id: 'before', transactionId: 'before', date: '2026-11-01' }).run();
      const bytes = s.sqlite.serialize(), view = gmMovesView(s);
      expect(view.moves).toHaveLength(5); expect(view.attribution).toBe('VERIFIED');
      expect(view.moves.every(m => m.attributed && m.grade === null)).toBe(true);
      expect(new Set(view.moves.map(m => m.kind))).toEqual(new Set(['TRADE', 'SIGNING', 'EXTENSION', 'DRAFT_PICK']));
      expect(gmMovesView(s)).toEqual(view); expect(s.sqlite.serialize()).toEqual(bytes);
      const reopened = openSaveDb(bytes); try { expect(gmMovesView(reopened)).toEqual(view); } finally { reopened.close(); }
      s.db.update(saveMeta).set({ settings: {} }).run();
      expect(gmMovesView(s).moves.every(m => !m.attributed)).toBe(true);
    } finally { s.close(); }
  });
  it('leaves missing history and tenure explicit instead of reconstructing contracts', () => {
    const s = acceptanceFixture();
    try { expect(gmMovesView(s)).toMatchObject({ attribution: 'UNAVAILABLE', moves: [] }); } finally { s.close(); }
  });
});
