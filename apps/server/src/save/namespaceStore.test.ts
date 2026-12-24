import { afterEach, expect, it } from 'vitest';
import { openSaveDb, saveMeta, type SaveHandle } from '@nba/schema';
import { migrateLargeNamespaces, readNamespace, writeNamespace } from './namespaceStore.js';

const saves: SaveHandle[] = [];
afterEach(() => saves.splice(0).forEach(save => save.close()));
it('memoizes legacy misses and documents without changing rollback, migration or reopen results', () => {
  const save = openSaveDb(':memory:'); saves.push(save);
  save.db.insert(saveMeta).values({ id: 'save', name: 'namespace', saveSeed: 1, engineVersion: 't', schemaVersion: 3,
    currentDate: '2026-12-20', dayIndex: 0, createdAt: '2026-10-01', settings: { teamChemistry: { marker: 'A' } } }).run();
  const original = readNamespace(save, 'teamChemistry');
  expect(original).toEqual({ marker: 'A' });
  expect(readNamespace(save, 'teamChemistry')).toBe(original);
  expect(readNamespace(save, 'coachDevelopment')).toBeUndefined();
  expect(readNamespace(save, 'coachDevelopment')).toBeUndefined();
  expect(() => save.sqlite.transaction(() => {
    save.db.update(saveMeta).set({ settings: { teamChemistry: { marker: 'B' }, coachDevelopment: { value: 1 } } }).run();
    expect(readNamespace(save, 'teamChemistry')).toEqual({ marker: 'B' });
    expect(readNamespace(save, 'coachDevelopment')).toEqual({ value: 1 });
    throw new Error('rollback');
  })()).toThrow('rollback');
  expect(readNamespace(save, 'teamChemistry')).toEqual(original);
  expect(readNamespace(save, 'coachDevelopment')).toBeUndefined();
  writeNamespace(save, 'teamChemistry', { marker: 'migrated' });
  expect(readNamespace(save, 'teamChemistry')).toEqual({ marker: 'migrated' });
  const other = openSaveDb(save.sqlite.serialize()); saves.push(other);
  expect(readNamespace(other, 'teamChemistry')).toEqual({ marker: 'migrated' });
});

it('runs the pre-write backup hook only when a legacy save is actually rewritten', () => {
  const save = openSaveDb(':memory:'); saves.push(save);
  save.db.insert(saveMeta).values({ id: 'save', name: 'legacy', saveSeed: 1, engineVersion: 't', schemaVersion: 3,
    currentDate: '2026-12-20', dayIndex: 0, createdAt: '2026-10-01', settings: { allStar: { marker: 'legacy' } } }).run();
  const calls: string[] = [];
  migrateLargeNamespaces(save, ['publicStatsSource', 'allStar'], () => calls.push('backup'));
  expect(calls).toEqual(['backup']);
  expect(readNamespace(save, 'allStar')).toEqual({ marker: 'legacy' });
  migrateLargeNamespaces(save, ['publicStatsSource', 'allStar'], () => calls.push('backup'));
  expect(calls).toEqual(['backup']);
});
