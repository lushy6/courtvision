import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Simulate a crash at the worst moment: the snapshot and manifest temp files are fully written,
// and the process dies on the rename that would publish them.
const crash = vi.hoisted(() => ({ armed: false }));
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    renameSync: (from: string, to: string) => {
      if (crash.armed && String(from).includes('.sqlite.tmp-')) throw new Error('simulated crash before rename');
      return real.renameSync(from, to);
    },
  };
});

const { createBackup, listBackups, openSaveDb } = await import('./index.js');

describe('backup crash between temp-file write and rename', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'nba-backup-crash-')); crash.armed = false; });
  afterEach(() => { crash.armed = false; rmSync(dir, { recursive: true, force: true }); });

  it('leaves no half-written backup and keeps the earlier good one', () => {
    const savePath = join(dir, 'franchise.sqlite');
    const backupsDir = join(dir, 'backups');
    const handle = openSaveDb(savePath);
    try {
      createBackup({ savePath, sqlite: handle.sqlite, backupsDir, id: 'good' });
      crash.armed = true;
      expect(() => createBackup({ savePath, sqlite: handle.sqlite, backupsDir, id: 'doomed' })).toThrow(/simulated crash/);
    } finally {
      crash.armed = false;
      handle.close();
    }

    expect(readdirSync(join(backupsDir, 'franchise')).sort()).toEqual(['good.json', 'good.sqlite']);
    const listed = listBackups('franchise', backupsDir);
    expect(listed.map((b) => b.id)).toEqual(['good']);
    expect(listed[0]!.verified).toBe(true);
  });
});
