import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSaveDb, saveMeta, type SaveHandle } from '@nba/schema';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { offseasonSettings, writeOffseasonSettings } from '../offseason/store.js';
import { savedMetaColumnsIfAny, savedMetaRow, savedSettings, savedSettingsIfAny, settingsParseCount, updateSettingsNamespace } from './settingsMemo.js';

const handles: SaveHandle[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const h of handles.splice(0)) if (h.sqlite.open) h.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function open(path = ':memory:', opts: Parameters<typeof openSaveDb>[1] = {}): SaveHandle {
  const h = openSaveDb(path, opts);
  handles.push(h);
  return h;
}
function seed(h: SaveHandle, settings: Record<string, unknown> = { offseason: { marker: 'A' } }) {
  h.db.insert(saveMeta).values({ id: 'save', name: 'memo', saveSeed: 1, engineVersion: 't', schemaVersion: 3, currentDate: '2027-07-01',
    dayIndex: 0, settings, createdAt: '2026-10-01' }).run();
}
const marker = (h: SaveHandle) => offseasonSettings(h).marker;

describe('parsed settings memo (Item 10 perf): exact under every write path', () => {
  it('skips normalized no-op writes and retains frozen unchanged children', () => {
    const h = open(); seed(h, { offseason: { marker: 'A', version: 1, history: { seasons: [2026] } } });
    const before = offseasonSettings(h);
    const changes = () => h.sqlite.prepare('SELECT total_changes()').pluck().get() as number;
    const count = changes();
    writeOffseasonSettings(h, off => ({ ...off, omitted: undefined }));
    expect(changes()).toBe(count);
    expect(offseasonSettings(h)).toBe(before);
    writeOffseasonSettings(h, off => ({ ...off, marker: 'B' }));
    expect(offseasonSettings(h).history).toBe(before.history);
    expect(savedSettings(h)).toEqual(h.db.select().from(saveMeta).get()!.settings);
  });
  it('preserves JSON omission, numeric normalization, custom toJSON keys and accessor behavior', () => {
    const h = open(); seed(h);
    const value = { nil: NaN, array: [undefined, Infinity], omitted: undefined,
      custom: { toJSON(key: string) { return key; } }, ...JSON.parse('{"__proto__":{"safe":true}}') };
    const expected = JSON.parse(JSON.stringify(value));
    updateSettingsNamespace(h, 'test', () => value);
    expect(savedSettings(h).test).toEqual(expected);
    expect(h.db.select().from(saveMeta).get()!.settings.test).toEqual(expected);
    let reads = 0;
    updateSettingsNamespace(h, 'test', () => ({ get counter() { return ++reads; } }));
    expect(reads).toBe(1);
    expect(savedSettings(h).test).toEqual({ counter: 1 });
    expect(() => updateSettingsNamespace(h, 'test', () => ({ invalid: BigInt(1) }))).toThrow();
    expect(savedSettings(h).test).toEqual({ counter: 1 });
  });
  it('does not serialize unrelated history for a small namespace update', () => {
    const h = open();
    seed(h, { history: { seasons: [2026, 2027] }, offseason: { marker: 'A' } });
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      writeOffseasonSettings(h, off => ({ ...off, marker: 'B' }));
      expect(stringify.mock.calls.filter(([value]) => value && typeof value === 'object' && 'history' in value)).toHaveLength(0);
      expect(savedSettings(h)).toEqual(h.db.select().from(saveMeta).get()!.settings);
    } finally { stringify.mockRestore(); }
  });
  it('persists a decision and its events in one namespace write while retaining earlier receipts', () => {
    const h = open();
    const event = { id: 'new', season: 2026, date: '2027-07-01', kind: 'TEST', summary: 'new receipt' };
    seed(h, { offseason: { marker: 'A', events: { earlier: { ...event, id: 'earlier' } } } });
    marker(h);
    const changes = () => h.sqlite.prepare('SELECT total_changes()').pluck().get() as number;
    const before = changes();
    writeOffseasonSettings(h, off => ({ ...off, marker: 'B' }), [event]);
    expect(offseasonSettings(h)).toMatchObject({ marker: 'B', events: { earlier: { id: 'earlier' }, new: event } });
    expect(changes() - before).toBe(2); // one save row plus its memo-generation trigger
  });
  it('reuses immutable unrelated namespaces after normalized offseason writes without reparsing the document', () => {
    const h = open();
    seed(h, { history: { seasons: [2026, 2027] }, offseason: { marker: 'A' } });
    const before = savedSettings(h), count = settingsParseCount();
    writeOffseasonSettings(h, off => ({ ...off, marker: 'B', omitted: undefined, normalized: [undefined, NaN] }));
    const after = savedSettings(h);
    expect(after.history).toBe(before.history);
    expect(settingsParseCount()).toBe(count);
    expect(after).toEqual(h.db.select().from(saveMeta).get()!.settings);
    expect(after.offseason).toMatchObject({ marker: 'B', normalized: [null, null] });
    expect(Object.hasOwn(after.offseason as object, 'omitted')).toBe(false);
    expect(Object.isFrozen((after.offseason as { normalized: unknown[] }).normalized)).toBe(true);
  });
  it('parses once while the document is unchanged and re-parses after any write', () => {
    const h = open();
    seed(h);
    expect(marker(h)).toBe('A');
    const n = settingsParseCount();
    for (let i = 0; i < 50; i++) expect(marker(h)).toBe('A');
    expect(settingsParseCount()).toBe(n);
    // A clock-only update retains the exact document and avoids another decode.
    const beforeClock = savedSettings(h), count = settingsParseCount();
    h.db.update(saveMeta).set({ currentDate: '2027-07-02' }).run();
    expect(marker(h)).toBe('A');
    expect(savedSettings(h)).toBe(beforeClock);
    expect(settingsParseCount()).toBe(count);
    writeOffseasonSettings(h, off => ({ ...off, marker: 'B' }));
    expect(marker(h)).toBe('B');
    // A raw SQL write that bypasses drizzle is seen too.
    h.sqlite.prepare(`UPDATE save_meta SET settings = json_set(settings, '$.offseason.marker', 'C')`).run();
    expect(marker(h)).toBe('C');
    expect(savedSettings(h).offseason).toEqual({ marker: 'C', version: 1 });
  });

  it('never serves a rolled-back write, including a later write that reuses the old state (ABA)', () => {
    const h = open();
    seed(h);
    expect(marker(h)).toBe('A');
    const ROLLBACK = new Error('rollback');
    expect(() => h.sqlite.transaction(() => {
      writeOffseasonSettings(h, off => ({ ...off, marker: 'B' }));
      expect(marker(h)).toBe('B');
      throw ROLLBACK;
    }).immediate()).toThrow(ROLLBACK);
    expect(marker(h)).toBe('A');
    writeOffseasonSettings(h, off => ({ ...off, marker: 'C' }));
    expect(marker(h)).toBe('C');
    // A nested savepoint rollback as well.
    h.sqlite.transaction(() => {
      try {
        h.sqlite.transaction(() => { writeOffseasonSettings(h, off => ({ ...off, marker: 'D' })); expect(marker(h)).toBe('D'); throw ROLLBACK; })();
      } catch (e) { if (e !== ROLLBACK) throw e; }
      expect(marker(h)).toBe('C');
    }).immediate();
    expect(marker(h)).toBe('C');
  });

  it('never serves state undone by a raw SAVEPOINT / ROLLBACK TO or a raw BEGIN / ROLLBACK', () => {
    const h = open();
    seed(h);
    expect(marker(h)).toBe('A');
    h.sqlite.exec('SAVEPOINT memo_test');
    writeOffseasonSettings(h, off => ({ ...off, marker: 'B' }));
    expect(marker(h)).toBe('B');
    h.sqlite.exec('ROLLBACK TO memo_test; RELEASE memo_test');
    expect(marker(h)).toBe('A');
    h.sqlite.exec('BEGIN IMMEDIATE');
    // Same-length change (a date-like swap) so no size heuristic could tell them apart.
    writeOffseasonSettings(h, off => ({ ...off, marker: 'Z' }));
    expect(marker(h)).toBe('Z');
    h.sqlite.exec('ROLLBACK');
    h.sqlite.exec('BEGIN IMMEDIATE');
    expect(marker(h)).toBe('A');
    h.sqlite.exec('COMMIT');
    expect(marker(h)).toBe('A');
  });

  it('reads make no counted change (total_changes); a write counts its row plus the memo trigger', () => {
    const h = open();
    seed(h);
    const changes = () => h.sqlite.prepare('SELECT total_changes() AS n').get() as { n: number };
    const before = changes();
    for (let i = 0; i < 3; i++) expect(marker(h)).toBe('A');
    h.sqlite.transaction(() => { expect(marker(h)).toBe('A'); })();
    expect(changes()).toEqual(before);
    writeOffseasonSettings(h, off => ({ ...off, marker: 'B' }));
    expect(changes()).toEqual({ n: before.n + 2 });
    // Still no counted change from reads after a reinstall (first read on a fresh connection is DDL only).
    const fresh = open();
    const zero = (fresh.sqlite.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
    expect(savedSettingsIfAny(fresh)).toBeUndefined();
    expect((fresh.sqlite.prepare('SELECT total_changes() AS n').get() as { n: number }).n).toBe(zero);
  });

  it('recovers when its TEMP bookkeeping was created inside a transaction that rolled back', () => {
    const h = open();
    seed(h);
    const ROLLBACK = new Error('rollback');
    expect(() => h.sqlite.transaction(() => {
      expect(marker(h)).toBe('A'); // first read on this connection: installs the TEMP objects here
      writeOffseasonSettings(h, off => ({ ...off, marker: 'B' }));
      throw ROLLBACK;
    }).immediate()).toThrow(ROLLBACK);
    expect(marker(h)).toBe('A');
    writeOffseasonSettings(h, off => ({ ...off, marker: 'E' }));
    expect(marker(h)).toBe('E');
  });

  it('sees commits from another connection to the same save file, and works read-only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-settings-memo-'));
    dirs.push(dir);
    const file = join(dir, 'memo.sqlite');
    const a = open(file);
    seed(a);
    expect(marker(a)).toBe('A');
    const b = open(file, { skipChecks: true });
    writeOffseasonSettings(b, off => ({ ...off, marker: 'B' }));
    expect(marker(a)).toBe('B');
    const ro = open(file, { readonly: true, migrate: false, skipChecks: true });
    expect(marker(ro)).toBe('B');
    writeOffseasonSettings(a, off => ({ ...off, marker: 'C' }));
    expect(marker(ro)).toBe('C');
    expect(marker(b)).toBe('C');
  });

  it('returns a frozen document (in-place mutation throws) and handles a missing row', () => {
    const h = open();
    expect(savedSettingsIfAny(h)).toBeUndefined();
    expect(() => savedSettings(h)).toThrow(/no row/);
    seed(h, { offseason: { events: { a: { id: 'a' } } } });
    const off = offseasonSettings(h);
    expect(Object.isFrozen(off)).toBe(true);
    expect(() => { (off.events as Record<string, unknown>).b = 1; }).toThrow(TypeError);
    expect(offseasonSettings(h).events).toEqual({ a: { id: 'a' } });
  });

  it('keeps prepared metadata types and clock values identical to Drizzle through rollback', () => {
    const h = open();
    expect(savedMetaColumnsIfAny(h)).toBeUndefined();
    seed(h);
    const original = h.db.select().from(saveMeta).get()!;
    expect(savedMetaRow(h)).toEqual(original);
    const { settings: _skip, ...columns } = original;
    expect(savedMetaColumnsIfAny(h)).toEqual(columns);
    expect(() => h.sqlite.transaction(() => {
      h.db.update(saveMeta).set({ dayIndex: 2, currentDate: '2027-07-03' }).run();
      expect(savedMetaRow(h)).toEqual(h.db.select().from(saveMeta).get());
      throw new Error('rollback');
    })()).toThrow('rollback');
    expect(savedMetaRow(h)).toEqual(original);
  });
});
