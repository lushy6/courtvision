import { expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { contractYear, playerAttributes } from '@nba/schema';
import { acceptanceFixture } from '../transactions/acceptanceFixture.js';
import { loadSnapshotContext } from './exhibition.js';
import { SaveReader } from './readModel.js';

it('keeps batch contract books equal to individual team reads across writes and rollback', () => {
  const save = acceptanceFixture();
  try {
    const reader = new SaveReader(save);
    const check = () => {
      const lf = reader.financials(2026);
      expect(reader.teams().map(t => [t.id, t.payroll]))
        .toEqual(['A', 'B', 'C'].map(id => [id, reader.teamSalaryFor(id, 2026, lf)]));
    };
    check();
    const original = reader.teamContracts('B');
    expect(() => save.sqlite.transaction(() => {
      save.db.update(contractYear).set({ isReimbursedMin: true, capHit: 123, optionExercised: true })
        .where(eq(contractYear.id, 'y-b')).run();
      expect(reader.teamContracts('B')[0]!.years[0]!.reimbursedCapHit).toBe(123);
      check();
      throw new Error('rollback');
    })()).toThrow('rollback');
    expect(reader.teamContracts('B')).toEqual(original);
    check();
  } finally { save.close(); }
});

it('reads snapshot attributes in original row order with the exact scalar values', () => {
  const save = acceptanceFixture();
  try {
    save.db.insert(playerAttributes).values([
      { playerId: 'c', attrKey: 'speed', current: 51.5, potential: 60, lastDelta: 0, updatedAt: '2026-12-20', dataQuality: 'GENERATED' },
      { playerId: 'b', attrKey: 'speed', current: 32, potential: 60, lastDelta: 0, updatedAt: '2026-12-20', dataQuality: 'GENERATED' },
    ]).run();
    const expected = () => {
      const out = new Map<string, Map<string, number>>();
      for (const row of save.db.select().from(playerAttributes).all()) {
        const attrs = out.get(row.playerId) ?? new Map<string, number>();
        attrs.set(row.attrKey, row.current); out.set(row.playerId, attrs);
      }
      return [...out].map(([id, attrs]) => [id, [...attrs]]);
    };
    expect([...loadSnapshotContext(save).attributes].map(([id, attrs]) => [id, [...attrs]])).toEqual(expected());
    save.db.update(playerAttributes).set({ current: 11 }).run();
    expect([...loadSnapshotContext(save).attributes].map(([id, attrs]) => [id, [...attrs]])).toEqual(expected());
  } finally { save.close(); }
});
