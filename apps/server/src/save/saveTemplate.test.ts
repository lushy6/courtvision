import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openSaveDb, saveMeta, type SaveHandle } from '@nba/schema';
import type { LeagueFile } from '@nba/league-import';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from './newSave.js';
import { createSaveFromLeagueTemplate } from './saveTemplate.js';

const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
const opts = { name: 'template', saveSeed: 41, userTeamId: 'CHI' };
const saves: SaveHandle[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of saves.splice(0)) if (s.sqlite.open) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const keep = (s: SaveHandle) => (saves.push(s), s);

/** Every row of every main-schema table, in a stable order. */
function rows(save: SaveHandle): string {
  const tables = save.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").pluck().all() as string[];
  // P14-3 lineage is unique per save creation by design.
  return JSON.stringify(tables.map(name => [name, save.sqlite.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`).all()]))
    .replace(/\\"lineageId\\":\\"[^\\"]*\\"/g, 'lineageId:<per-creation>');
}
const schemaObjects = (save: SaveHandle) => save.sqlite.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();

describe('seeded save template (test support: seed once, clone per call)', () => {
  it('returns an in-memory clone with exactly the rows, schema and pragmas of a freshly seeded save', () => {
    const fresh = keep(createSaveFromLeague(':memory:', league, opts));
    const clone = keep(createSaveFromLeagueTemplate(':memory:', league, opts));
    expect(rows(clone)).toBe(rows(fresh));
    expect(schemaObjects(clone)).toEqual(schemaObjects(fresh));
    expect(clone.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(clone.sqlite.pragma('user_version', { simple: true })).toBe(fresh.sqlite.pragma('user_version', { simple: true }));
    expect(clone.sqlite.memory).toBe(true);
  });

  it('gives every call an independent save', () => {
    const a = keep(createSaveFromLeagueTemplate(':memory:', league, opts));
    const pristine = rows(a);
    a.db.update(saveMeta).set({ currentDate: '2030-01-01' }).run();
    const b = keep(createSaveFromLeagueTemplate(':memory:', league, opts));
    expect(rows(b)).toBe(pristine);
    expect(b.db.select().from(saveMeta).get()?.currentDate).not.toBe('2030-01-01');
  });

  it('keys the template on the save options, never reusing another seed', () => {
    const seeded7 = keep(createSaveFromLeagueTemplate(':memory:', league, { ...opts, saveSeed: 7 }));
    expect(rows(seeded7)).toBe(rows(keep(createSaveFromLeague(':memory:', league, { ...opts, saveSeed: 7 }))));
  });

  it('writes a disk clone that reopens as an ordinary WAL save on a second connection', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-save-template-')); dirs.push(dir);
    const path = join(dir, 'clone.sqlite');
    const clone = keep(createSaveFromLeagueTemplate(path, league, opts));
    expect(clone.sqlite.memory).toBe(false);
    expect(clone.sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    clone.db.update(saveMeta).set({ currentDate: '2030-02-02' }).run();
    const second = keep(openSaveDb(path));
    expect(second.db.select().from(saveMeta).get()?.currentDate).toBe('2030-02-02');
    expect(rows(second)).toBe(rows(clone));
  });

  it('refuses to overwrite an existing save file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-save-template-')); dirs.push(dir);
    const path = join(dir, 'taken.sqlite');
    keep(createSaveFromLeagueTemplate(path, league, opts)).close();
    expect(() => createSaveFromLeagueTemplate(path, league, opts)).toThrow(/already exists/);
  });
});
