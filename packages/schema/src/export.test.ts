import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CorruptSaveError,
  EXPORT_MAGIC,
  exportSaveToBuffer,
  exportSaveToFile,
  importSaveFromBuffer,
  openSaveDb,
  SaveExistsError,
  SaveTooNewError,
  SCHEMA_VERSION,
  validateExportPackage,
} from './index.js';

describe('save export and import container', () => {
  let dir: string;
  let savesDir: string;
  let savePath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nba-export-test-'));
    savesDir = join(dir, 'saves');
    mkdirSync(savesDir, { recursive: true });
    savePath = join(savesDir, 'franchise.sqlite');
    const h = openSaveDb(savePath);
    h.sqlite.exec("CREATE TABLE test_data (id INT PRIMARY KEY, val TEXT); INSERT INTO test_data VALUES (1, 'saved_value');");
    h.close();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('exports and imports a save round-trip preserving all contents', () => {
    const pkgBuffer = exportSaveToBuffer({ savePath });
    expect(pkgBuffer.subarray(0, EXPORT_MAGIC.length)).toEqual(EXPORT_MAGIC);

    const imported = importSaveFromBuffer(pkgBuffer, savesDir, { newName: 'imported-franchise' });
    expect(imported.name).toBe('imported-franchise');
    expect(imported.manifest.schemaVersion).toBe(SCHEMA_VERSION);

    const importedDb = new Database(imported.savePath, { readonly: true });
    try {
      const rows = importedDb.prepare('SELECT * FROM test_data').all() as { id: number; val: string }[];
      expect(rows).toEqual([{ id: 1, val: 'saved_value' }]);
    } finally {
      importedDb.close();
    }
  });

  it('refuses to overwrite an existing save on import', () => {
    const pkgBuffer = exportSaveToBuffer({ savePath });
    const before = readFileSync(savePath);
    expect(() => importSaveFromBuffer(pkgBuffer, savesDir, { newName: 'franchise' })).toThrowError(SaveExistsError);
    // Without newName the package's own name is used, and that save exists too.
    expect(() => importSaveFromBuffer(pkgBuffer, savesDir)).toThrowError(SaveExistsError);
    expect(readFileSync(savePath)).toEqual(before);
    expect(readdirSync(savesDir).filter((f) => f.includes('.import-'))).toEqual([]);
  });

  it('refuses packages whose manifest lacks required fields', () => {
    const pkg = exportSaveToBuffer({ savePath });
    const len = pkg.readUInt32BE(EXPORT_MAGIC.length);
    const manifest = JSON.parse(pkg.subarray(EXPORT_MAGIC.length + 4, EXPORT_MAGIC.length + 4 + len).toString('utf8')) as Record<string, unknown>;
    delete manifest.backupSha256;
    const body = Buffer.from(JSON.stringify(manifest), 'utf8');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(body.length, 0);
    const broken = Buffer.concat([EXPORT_MAGIC, lenBuf, body, pkg.subarray(EXPORT_MAGIC.length + 4 + len)]);
    expect(() => importSaveFromBuffer(broken, savesDir, { newName: 'broken' })).toThrowError(CorruptSaveError);
    expect(existsSync(join(savesDir, 'broken.sqlite'))).toBe(false);
  });

  it('refuses a package whose real database is newer than this build even if the manifest says otherwise', () => {
    const newer = join(dir, 'newer.sqlite');
    const db = new Database(newer);
    db.exec(`CREATE TABLE t (id INT); PRAGMA user_version = ${SCHEMA_VERSION + 1};`);
    db.close();
    const dbBytes = readFileSync(newer);
    const manifest = {
      format: 'nba-save-export-v1', saveName: 'newer', schemaVersion: SCHEMA_VERSION, engineVersion: 'x', datasetSha256: 'x',
      appVersion: 'x', createdAt: new Date().toISOString(), backupSha256: createHash('sha256').update(dbBytes).digest('hex'), sizeBytes: dbBytes.length,
    };
    const body = Buffer.from(JSON.stringify(manifest), 'utf8');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(body.length, 0);
    const lying = Buffer.concat([EXPORT_MAGIC, lenBuf, body, dbBytes]);
    expect(() => importSaveFromBuffer(lying, savesDir, { newName: 'lying' })).toThrowError(SaveTooNewError);
    expect(existsSync(join(savesDir, 'lying.sqlite'))).toBe(false);
  });

  it('refuses tampered export packages', () => {
    const pkgBuffer = exportSaveToBuffer({ savePath });
    const tampered = Buffer.from(pkgBuffer);
    // Flip byte in sqlite payload area (at the end)
    tampered[tampered.length - 10] = (tampered[tampered.length - 10] ?? 0) ^ 0xff;

    expect(() => validateExportPackage(tampered)).toThrowError(CorruptSaveError);
    expect(() => importSaveFromBuffer(tampered, savesDir, { newName: 'tampered-copy' })).toThrowError(CorruptSaveError);
  });

  it('refuses too-new export packages', () => {
    const pkgBuffer = exportSaveToBuffer({ savePath });
    const manifestLen = pkgBuffer.readUInt32BE(EXPORT_MAGIC.length);
    const manifestJson = pkgBuffer.subarray(EXPORT_MAGIC.length + 4, EXPORT_MAGIC.length + 4 + manifestLen).toString('utf8');
    const manifest = JSON.parse(manifestJson) as { schemaVersion: number };
    manifest.schemaVersion = SCHEMA_VERSION + 50;

    const newManifestBuf = Buffer.from(JSON.stringify(manifest), 'utf8');
    const newLenBuf = Buffer.alloc(4);
    newLenBuf.writeUInt32BE(newManifestBuf.length, 0);

    const dbBytes = pkgBuffer.subarray(EXPORT_MAGIC.length + 4 + manifestLen);
    const tooNewPkg = Buffer.concat([EXPORT_MAGIC, newLenBuf, newManifestBuf, dbBytes]);

    expect(() => validateExportPackage(tooNewPkg)).toThrowError(SaveTooNewError);
    expect(() => importSaveFromBuffer(tooNewPkg, savesDir, { newName: 'too-new-copy' })).toThrowError(SaveTooNewError);
  });
});
