import { afterEach, expect, it } from 'vitest';
import { saveMeta } from '@nba/schema';
import { fixture, cleanup } from '../draft/testFixture.js';
import { ensureFranchiseOwners } from './ownerService.js';
import { ensureOwnerProfiles, ownerProfiles, ownerTradeProtection } from './ownerProfiles.js';
afterEach(cleanup);
it('persists all franchises, independent seeded axes, and stable defaults across repeated initialization', () => {
  const save = fixture({ open: false });
  ensureFranchiseOwners(save); ensureOwnerProfiles(save);
  const first = ownerProfiles(save)!;
  expect(Object.keys(first.teams)).toHaveLength(30);
  expect(new Set(Object.values(first.teams).map(p => p.patience)).size).toBe(3);
  expect(new Set(Object.values(first.teams).map(p => p.intervention)).size).toBe(3);
  save.db.update(saveMeta).set({ saveSeed: 999 }).run();
  ensureOwnerProfiles(save);
  expect(ownerProfiles(save)).toEqual(first);
  expect(ownerTradeProtection(save, 'T05', 'missing')).toBe(false);
});
it('does not persist profiles after rollback or write them during reads', () => {
  const save = fixture({ open: false });
  expect(ownerProfiles(save)).toBeUndefined();
  expect(() => save.sqlite.transaction(() => { ensureOwnerProfiles(save); throw Error('rollback'); })()).toThrow('rollback');
  expect(ownerProfiles(save)).toBeUndefined();
});
it('serves a frozen memoized view that follows every write, rollback and savepoint (no stale or shared mutable copy)', () => {
  const save = fixture({ open: false });
  ensureFranchiseOwners(save); ensureOwnerProfiles(save);
  const direct = () => save.db.select().from(saveMeta).get()!.settings.ownerProfiles;
  const a = ownerProfiles(save)!;
  expect(a).toEqual(direct());
  expect(ownerProfiles(save)).toBe(a); // parsed once per distinct state
  expect(() => { (a.teams as Record<string, unknown>).T05 = null; }).toThrow(); // frozen: callers cannot corrupt the memo
  const meta = save.db.select().from(saveMeta).get()!;
  const changed = { ...a, teams: { ...a.teams, T05: { ...a.teams.T05!, rationale: 'changed' } } };
  save.db.update(saveMeta).set({ settings: { ...meta.settings, ownerProfiles: changed } }).run();
  expect(ownerProfiles(save)!.teams.T05!.rationale).toBe('changed');
  expect(() => save.sqlite.transaction(() => {
    save.db.update(saveMeta).set({ settings: { ...meta.settings, ownerProfiles: a } }).run();
    expect(ownerProfiles(save)!.teams.T05!.rationale).not.toBe('changed');
    throw Error('rollback');
  })()).toThrow('rollback');
  expect(ownerProfiles(save)!.teams.T05!.rationale).toBe('changed');
  ensureOwnerProfiles(save); // the creation path clones, never mutates the frozen memo
  expect(ownerProfiles(save)!.teams.T05!.rationale).toBe('changed');
});
