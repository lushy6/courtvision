import { openSaveDb, saveMeta, season, type SaveHandle } from '@nba/schema';
import { afterEach, describe, expect, it } from 'vitest';
import { offseasonSettings, writeOffseasonSettings } from '../offseason/store.js';
import { savedSettings, updateSettingsNamespace } from './settingsMemo.js';

const handles: SaveHandle[] = [];
afterEach(() => { for (const h of handles.splice(0)) if (h.sqlite.open) h.close(); });
const ev = (id: string) => ({ id, season: Number(id.slice(0, 4)), date: '2027-07-01', kind: 'T', summary: id });
function setup(current: number) {
  const h = openSaveDb(':memory:');
  handles.push(h);
  for (let s = 2026; s <= current; s++) h.db.insert(season).values({ season: s, phase: 'FREE_AGENCY_OPEN' }).run();
  h.db.insert(saveMeta).values({ id: 'save', name: 'cold', saveSeed: 1, engineVersion: 't', schemaVersion: 3, currentDate: '2029-07-01', dayIndex: 0,
    settings: { other: { keep: true }, offseason: { marker: 'A', events: Object.fromEntries(['2026:A', '2027:B', '2028:C', 'misc'].map(id => [id, ev(id)])),
      seasonCloseBooks: { 2026: { n: 1 }, 2028: { n: 3 } } } }, createdAt: '2026-10-01' }).run();
  return h;
}
const archiveKeys = (h: SaveHandle) => h.sqlite.prepare("SELECT key FROM save_namespace WHERE key LIKE 'archive:%' ORDER BY key").pluck().all();
const rowOffseason = (h: SaveHandle) => (h.db.select().from(saveMeta).get()!.settings as { offseason: Record<string, Record<string, unknown>> }).offseason;

describe('season-archived settings maps (GATE-8 season-scale storage)', () => {
  it('moves seasons before the current one out of the row on the next write; readers see the same members', () => {
    const h = setup(2027);
    const before = structuredClone(offseasonSettings(h));
    writeOffseasonSettings(h, off => ({ ...off, marker: 'B' }));
    expect(archiveKeys(h)).toEqual(['archive:offseason.events:2026', 'archive:offseason.seasonCloseBooks:2026']);
    expect(Object.keys(rowOffseason(h).events!)).toEqual(['2027:B', '2028:C', 'misc']);
    expect(Object.keys(rowOffseason(h).seasonCloseBooks!)).toEqual(['2028']);
    expect(offseasonSettings(h)).toEqual({ ...before, marker: 'B', version: 1 });
    expect(savedSettings(h).other).toEqual({ keep: true });
    expect(offseasonSettings(h).events!['2026:A']).toEqual(ev('2026:A'));
  });
  it('rewrites an archived season only when one of its entries changes, and supports removal', () => {
    const h = setup(2027);
    writeOffseasonSettings(h, off => ({ ...off }));
    const changes = () => h.sqlite.prepare('SELECT total_changes()').pluck().get() as number;
    let n = changes();
    writeOffseasonSettings(h, off => ({ ...off, events: { ...off.events, '2028:D': ev('2028:D') as never } }));
    expect(changes() - n).toBe(2); // the row and its memo trigger only: no archive row rewritten
    writeOffseasonSettings(h, off => ({ ...off, events: { ...off.events, '2026:A': { ...ev('2026:A'), summary: 'edited' } as never, '2026:Z': ev('2026:Z') as never } }));
    expect(offseasonSettings(h).events!['2026:A']!.summary).toBe('edited');
    expect(Object.keys(offseasonSettings(h).events!)).toEqual(['2026:A', '2026:Z', '2027:B', '2028:C', 'misc', '2028:D']);
    n = changes();
    writeOffseasonSettings(h, off => { const { '2026:A': _a, '2026:Z': _z, ...rest } = off.events!; return { ...off, events: rest }; });
    expect(archiveKeys(h)).toEqual(['archive:offseason.seasonCloseBooks:2026']);
    expect(Object.keys(offseasonSettings(h).events!)).toEqual(['2027:B', '2028:C', 'misc', '2028:D']);
    expect(changes()).toBeGreaterThan(n);
  });
  it('rolls archive and row back together', () => {
    const h = setup(2027);
    const before = structuredClone(offseasonSettings(h));
    expect(() => h.sqlite.transaction(() => { writeOffseasonSettings(h, off => ({ ...off, marker: 'X' })); throw new Error('boom'); })()).toThrow('boom');
    expect(archiveKeys(h)).toEqual([]);
    expect(offseasonSettings(h)).toEqual(before);
  });
  it('generic whole-document writers never re-inflate the row', () => {
    const h = setup(2027);
    writeOffseasonSettings(h, off => ({ ...off }));
    const settings = savedSettings(h);
    h.db.update(saveMeta).set({ settings: { ...settings, other: { keep: false } } }).run();
    expect(Object.keys(rowOffseason(h).events!)).toEqual(['2027:B', '2028:C', 'misc']);
    expect(Object.keys(offseasonSettings(h).events!)).toEqual(['2026:A', '2027:B', '2028:C', 'misc']);
    updateSettingsNamespace(h, 'offseason', v => ({ ...(v as object) }));
    expect(Object.keys(rowOffseason(h).events!)).toEqual(['2027:B', '2028:C', 'misc']);
  });
  it('keeps everything in the row while no season is old enough', () => {
    const h = setup(2026);
    writeOffseasonSettings(h, off => ({ ...off, marker: 'B' }));
    // Only maps that leave the row even for the current season may be archived; no old-season entry moves.
    expect(archiveKeys(h)).toEqual(['archive:offseason.seasonCloseBooks:2026']);
    expect(Object.keys(rowOffseason(h).events!)).toEqual(['2026:A', '2027:B', '2028:C', 'misc']);
  });
});
