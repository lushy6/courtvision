import { afterEach, expect, it, vi } from 'vitest';
import { capHold, contract, openSaveDb, type SaveHandle } from '@nba/schema';
import { acceptanceFixture } from '../transactions/acceptanceFixture.js';
import { preparedRead } from './preparedRead.js';

const saves: SaveHandle[] = [];
afterEach(() => saves.splice(0).forEach(save => save.close()));
it('matches ORM JSON, boolean, null and row ordering while preparing once per connection', () => {
  const save = acceptanceFixture(); saves.push(save);
  const prepare = vi.spyOn(save.sqlite, 'prepare');
  const read = preparedRead(save, contract);
  expect(read.all()).toEqual(save.db.select().from(contract).all());
  prepare.mockClear();
  expect(preparedRead(save, contract)).toBe(read);
  expect(prepare).not.toHaveBeenCalled();
  prepare.mockRestore();
  expect(preparedRead(save, capHold).all()).toEqual(save.db.select().from(capHold).all());
  const other = openSaveDb(save.sqlite.serialize()); saves.push(other);
  expect(preparedRead(other, contract)).not.toBe(read);
  expect(preparedRead(other, contract).all()).toEqual(read.all());
  const before = read.all();
  expect(() => save.sqlite.transaction(() => {
    save.sqlite.prepare("UPDATE contract SET terminated_date='2026-12-21'").run();
    expect(read.all()).toEqual(save.db.select().from(contract).all());
    throw new Error('rollback');
  })()).toThrow('rollback');
  expect(read.all()).toEqual(before);
});
