import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  APPROVED_DATASET_SHA256,
  createBackup,
  CorruptSaveError,
  getLatestQuarantine,
  listBackups,
  openSaveDb,
  pruneBackups,
  quarantineSave,
  SaveTooNewError,
  SCHEMA_VERSION,
  verifyBackup,
  verifySave,
} from './index.js';

describe('save open-time checks and typed errors', () => {
  let dir: string;
  let savePath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nba-safety-test-'));
    savePath = join(dir, 'test.sqlite');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('rejects non-SQLite bytes with CORRUPT_SAVE and never modifies the file', () => {
    const content = 'deliberately not a SQLite database file at all';
    writeFileSync(savePath, content);
    const before = readFileSync(savePath);

    expect(() => verifySave(savePath)).toThrowError(CorruptSaveError);
    let errorCaught: unknown;
    try {
      openSaveDb(savePath);
    } catch (e) {
      errorCaught = e;
    }
    expect(errorCaught).toBeInstanceOf(CorruptSaveError);
    expect((errorCaught as CorruptSaveError).code).toBe('CORRUPT_SAVE');

    const after = readFileSync(savePath);
    expect(after).toEqual(before);
  });

  it('rejects truncated file with CORRUPT_SAVE and never modifies the file', () => {
    const db = new Database(savePath);
    db.exec("CREATE TABLE dummy (id INT PRIMARY KEY, name TEXT); INSERT INTO dummy VALUES (1, 'alpha');");
    db.close();

    const full = readFileSync(savePath);
    // Truncate to less than 100 bytes (header size)
    writeFileSync(savePath, full.subarray(0, 50));
    const before = readFileSync(savePath);

    let errorCaught: unknown;
    try {
      openSaveDb(savePath);
    } catch (e) {
      errorCaught = e;
    }
    expect(errorCaught).toBeInstanceOf(CorruptSaveError);
    expect((errorCaught as CorruptSaveError).code).toBe('CORRUPT_SAVE');

    const after = readFileSync(savePath);
    expect(after).toEqual(before);
  });

  it('rejects a file truncated mid-database (valid header, missing pages) and leaves it and its folder untouched', () => {
    const db = new Database(savePath);
    db.exec('CREATE TABLE filler (id INTEGER PRIMARY KEY, blob TEXT);');
    const insert = db.prepare('INSERT INTO filler (blob) VALUES (?)');
    for (let i = 0; i < 200; i++) insert.run('x'.repeat(500));
    db.close();
    const whole = readFileSync(savePath);
    writeFileSync(savePath, whole.subarray(0, Math.floor(whole.length / 2)));
    const before = readFileSync(savePath);
    expect(before.subarray(0, 16).toString('utf8')).toBe('SQLite format 3\0');
    const siblings = readdirSync(dir).sort();

    for (const full of [false, true]) {
      expect(() => verifySave(savePath, { full })).toThrowError(CorruptSaveError);
    }
    expect(() => openSaveDb(savePath)).toThrowError(CorruptSaveError);

    expect(readFileSync(savePath)).toEqual(before);
    expect(readdirSync(dir).sort()).toEqual(siblings); // no -wal/-shm/journal and no backup created
  });

  it('rejects corrupted page with CORRUPT_SAVE and never modifies the file', () => {
    const db = new Database(savePath);
    db.exec("CREATE TABLE dummy (id INT PRIMARY KEY, name TEXT); INSERT INTO dummy VALUES (1, 'alpha'), (2, 'beta');");
    db.close();

    const bytes = readFileSync(savePath);
    // Corrupt page 1 btree structure beyond header (at offset 108)
    bytes.fill(0xff, 108, 108 + 200);
    writeFileSync(savePath, bytes);
    const before = readFileSync(savePath);

    let errorCaught: unknown;
    try {
      openSaveDb(savePath);
    } catch (e) {
      errorCaught = e;
    }
    expect(errorCaught).toBeInstanceOf(CorruptSaveError);
    expect((errorCaught as CorruptSaveError).code).toBe('CORRUPT_SAVE');

    const after = readFileSync(savePath);
    expect(after).toEqual(before);
  });

  it('rejects newer user_version with SAVE_TOO_NEW and never modifies the file', () => {
    const db = new Database(savePath);
    db.exec(`CREATE TABLE dummy (id INT PRIMARY KEY); PRAGMA user_version = ${SCHEMA_VERSION + 10};`);
    db.close();

    const before = readFileSync(savePath);

    let errorCaught: unknown;
    try {
      openSaveDb(savePath);
    } catch (e) {
      errorCaught = e;
    }
    expect(errorCaught).toBeInstanceOf(SaveTooNewError);
    expect((errorCaught as SaveTooNewError).code).toBe('SAVE_TOO_NEW');
    // A too-new save is not backed up, migrated or quarantined: nothing new appears beside it.
    expect(() => openSaveDb(savePath, { migrate: true })).toThrowError(SaveTooNewError);
    expect(() => createBackup({ savePath, backupsDir: join(dir, 'backups') })).toThrowError(SaveTooNewError);
    expect(readdirSync(dir).filter((f) => f !== 'backups')).toEqual(['test.sqlite']);
    expect(listBackups('test', join(dir, 'backups'))).toHaveLength(0);

    const after = readFileSync(savePath);
    expect(after).toEqual(before);
  });
});

describe('open-time checks on WAL-mode saves', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'nba-wal-check-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('checks a WAL-mode file without creating -wal/-shm beside it', () => {
    const savePath = join(dir, 'newer.sqlite');
    const db = new Database(savePath);
    db.pragma('journal_mode = WAL');
    db.exec(`CREATE TABLE t (id INT); PRAGMA user_version = ${SCHEMA_VERSION + 3};`);
    db.close();
    const before = readFileSync(savePath);
    expect(before[18]).toBe(2); // WAL mode in the header

    expect(() => verifySave(savePath, { full: true })).toThrowError(SaveTooNewError);
    expect(() => openSaveDb(savePath)).toThrowError(SaveTooNewError);
    expect(readdirSync(dir)).toEqual(['newer.sqlite']);
    expect(readFileSync(savePath)).toEqual(before);
  });
});

describe('quarantine copies', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'nba-quarantine-test-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('copies the save and its sidecars byte-for-byte, records the hash, leaves the original in place, and dedupes', () => {
    const savePath = join(dir, 'my-team.sqlite');
    const bytes = Buffer.from('not a database, but the player may still want it back');
    writeFileSync(savePath, bytes);
    writeFileSync(`${savePath}-wal`, 'committed pages live here until a checkpoint');
    const qDir = join(dir, 'quarantine');

    const record = quarantineSave(savePath, qDir, 'CORRUPT_SAVE');
    expect(readFileSync(savePath)).toEqual(bytes);
    expect(existsSync(`${savePath}-wal`)).toBe(true);
    expect(readFileSync(record.quarantinePath)).toEqual(bytes);
    expect(readFileSync(`${record.quarantinePath}-wal`, 'utf8')).toBe('committed pages live here until a checkpoint');
    expect(record.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(record.sizeBytes).toBe(bytes.length);

    expect(quarantineSave(savePath, qDir, 'again')).toEqual(record);
    expect(readdirSync(qDir).filter((f) => f.endsWith('.json'))).toHaveLength(1);
    expect(getLatestQuarantine('my-team', qDir)).toEqual(record);
    expect(getLatestQuarantine('my', qDir)).toBeNull(); // a prefix of the name is a different save
  });
});

describe('save backups and lifecycle retention', () => {
  let dir: string;
  let savesDir: string;
  let backupsDir: string;
  let savePath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nba-backup-test-'));
    savesDir = join(dir, 'saves');
    mkdirSync(savesDir, { recursive: true });
    backupsDir = join(dir, 'backups');
    savePath = join(savesDir, 'franchise.sqlite');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('automatically backs up an existing save before migration', () => {
    const db = new Database(savePath);
    db.exec('CREATE TABLE player (person_id TEXT PRIMARY KEY); PRAGMA user_version = 1;');
    db.close();

    const handle = openSaveDb(savePath, { backupsDir });
    try {
      expect(handle.sqlite.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    } finally {
      handle.close();
    }

    const backups = listBackups('franchise', backupsDir);
    expect(backups).toHaveLength(1);
    const firstBackup = backups[0]!;
    expect(firstBackup.schemaVersion).toBe(1);
    expect(firstBackup.verified).toBe(true);
    expect(firstBackup.datasetSha256).toBe(APPROVED_DATASET_SHA256);

    // Verify the backup database contains the pre-migration v1 database
    const backupDb = new Database(firstBackup.sqlitePath, { readonly: true });
    try {
      expect(backupDb.pragma('user_version', { simple: true })).toBe(1);
    } finally {
      backupDb.close();
    }
  });

  it('verifies backup hash and detects tampering', () => {
    const handle = openSaveDb(savePath);
    handle.close();

    const manifest = createBackup({ savePath, backupsDir });
    expect(manifest.backupSha256).toBeDefined();

    const backups = listBackups('franchise', backupsDir);
    expect(backups).toHaveLength(1);
    const firstBackup = backups[0]!;
    expect(firstBackup.verified).toBe(true);

    // Tamper with the backup file
    const backupFile = firstBackup.sqlitePath;
    const bytes = readFileSync(backupFile);
    bytes[50] = (bytes[50] ?? 0) ^ 0xff; // flip bits
    writeFileSync(backupFile, bytes);

    const check = verifyBackup({ sqlitePath: backupFile, manifestPath: firstBackup.manifestPath });
    expect(check.valid).toBe(false);
    expect(check.error).toMatch(/Hash mismatch/);

    const afterTamper = listBackups('franchise', backupsDir);
    expect(afterTamper[0]!.verified).toBe(false);
  });

  it('retention prunes down to N but NEVER deletes the only verified backup', () => {
    const handle = openSaveDb(savePath);
    handle.close();

    // Create 3 backups
    const b1 = createBackup({ savePath, backupsDir, id: 'b1', createdAt: new Date('2026-11-01T10:00:00Z'), retention: 10 });
    const b2 = createBackup({ savePath, backupsDir, id: 'b2', createdAt: new Date('2026-11-01T11:00:00Z'), retention: 10 });
    const b3 = createBackup({ savePath, backupsDir, id: 'b3', createdAt: new Date('2026-11-01T12:00:00Z'), retention: 10 });

    expect(listBackups('franchise', backupsDir)).toHaveLength(3);

    // Tamper with b2 and b3 (the newer ones), leaving only b1 (oldest) verified
    for (const b of [b2, b3]) {
      const p = join(backupsDir, 'franchise', `${b.id}.sqlite`);
      const bytes = readFileSync(p);
      bytes[30] = (bytes[30] ?? 0) ^ 0xff;
      writeFileSync(p, bytes);
    }

    // Now prune with retention = 1.
    // b3 is at index 0 (kept because it's within retention limit = 1).
    // b2 is candidate for removal (corrupt, removed).
    // b1 is candidate for removal, BUT it is the ONLY verified backup left.
    // Retention MUST NOT delete b1.
    const result = pruneBackups('franchise', backupsDir, 1);
    expect(result.removed).toContain('b2');
    expect(result.kept).toContain('b1');

    const remaining = listBackups('franchise', backupsDir);
    expect(remaining.map((b) => b.id)).toContain('b1');
    expect(remaining.find((b) => b.id === 'b1')!.verified).toBe(true);
  });

  it('retention keeps the newest N and, when all are verified, deletes the oldest first', () => {
    openSaveDb(savePath).close();
    for (let i = 1; i <= 5; i++) {
      createBackup({ savePath, backupsDir, id: `k${i}`, createdAt: new Date(`2026-11-0${i}T10:00:00Z`), retention: 3 });
    }
    const ids = listBackups('franchise', backupsDir).map((b) => b.id);
    expect(ids).toEqual(['k5', 'k4', 'k3']);
    expect(readdirSync(join(backupsDir, 'franchise')).sort()).toEqual(
      ['k3.json', 'k3.sqlite', 'k4.json', 'k4.sqlite', 'k5.json', 'k5.sqlite'],
    );
    expect(listBackups('franchise', backupsDir).every((b) => b.verified && verifyBackup(b).valid)).toBe(true);
  });

  it('a manifest hash matches the backup bytes on disk', () => {
    openSaveDb(savePath).close();
    const manifest = createBackup({ savePath, backupsDir });
    const bytes = readFileSync(join(backupsDir, 'franchise', `${manifest.id}.sqlite`));
    expect(manifest.backupSha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(manifest.sizeBytes).toBe(bytes.length);
    expect(manifest.schemaVersion).toBe(SCHEMA_VERSION);
    expect(typeof manifest.engineVersion).toBe('string');
    expect(typeof manifest.appVersion).toBe('string');
    expect(Number.isFinite(Date.parse(manifest.createdAt))).toBe(true);
  });

  it('crash between temp-file write and rename leaves no half-written backup', () => {
    const handle = openSaveDb(savePath);
    handle.close();

    createBackup({ savePath, backupsDir, id: 'good-1' });

    // Simulate an aborted backup write (crash before rename)
    const saveBackupsDir = join(backupsDir, 'franchise');
    writeFileSync(join(saveBackupsDir, 'half-written.sqlite.tmp-12345'), 'half written bytes');
    writeFileSync(join(saveBackupsDir, 'half-written.json.tmp-12345'), '{"half": "written"}');

    const backups = listBackups('franchise', backupsDir);
    expect(backups).toHaveLength(1);
    expect(backups[0]!.id).toBe('good-1');
  });
});
