import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SaveReader } from '@nba/server';
import { openDesktopSave } from './save.js';

const leaguePath = join(import.meta.dirname, '../../../data/league-2026-27.json');
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe.skipIf(!existsSync(leaguePath))('desktop save lifecycle', () => {
  it('creates its first save in a writable user directory and reopens it without reseeding', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-desktop-save-'));
    dirs.push(dir);
    const path = join(dir, 'saves', 'default.sqlite');
    const first = openDesktopSave(path, leaguePath);
    const original = new SaveReader(first).league();
    expect(original.userTeamId).toBe('BOS');
    first.sqlite.prepare("UPDATE save_meta SET name = 'my franchise'").run();
    first.close();

    // An existing save must not require a seed file or lose the user's state.
    const reopened = openDesktopSave(path, join(dir, 'missing-seed.json'));
    expect(new SaveReader(reopened).league().saveName).toBe('my franchise');
    reopened.close();
  });

  it('fails clearly when creating a save without the bundled dataset', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-desktop-save-'));
    dirs.push(dir);
    expect(() => openDesktopSave(join(dir, 'default.sqlite'), join(dir, 'missing.json'))).toThrow('Bundled league data');
    expect(existsSync(join(dir, 'default.sqlite'))).toBe(false);
  });
});
