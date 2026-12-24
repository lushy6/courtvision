import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import Database from 'better-sqlite3';
import { APPROVED_DATASET_SHA256, DEFAULT_APP_VERSION } from './backup.js';
import { CorruptSaveError, SaveExistsError, SaveTooNewError, SCHEMA_VERSION, verifySave } from './db.js';

export const EXPORT_MAGIC = Buffer.from('NBAEXPORT1\0', 'ascii');

export interface ExportManifest {
  format: 'nba-save-export-v1';
  saveName: string;
  schemaVersion: number;
  engineVersion: string;
  datasetSha256: string;
  appVersion: string;
  createdAt: string;
  backupSha256: string;
  sizeBytes: number;
}

export interface ExportOptions {
  savePath: string;
  sqlite?: Database.Database | undefined;
  datasetSha256?: string | undefined;
  appVersion?: string | undefined;
  engineVersion?: string | undefined;
}

/**
 * Packages a save database and manifest into a single binary export buffer.
 */
export function exportSaveToBuffer(opts: ExportOptions): Buffer {
  if (!existsSync(opts.savePath) && !opts.sqlite) {
    throw new CorruptSaveError(`Cannot export non-existent save: ${opts.savePath}`);
  }
  const saveName = basename(opts.savePath, extname(opts.savePath));
  const tempPath = join(dirname(opts.savePath), `${saveName}.export-${randomUUID()}.tmp`);

  try {
    if (opts.sqlite) {
      opts.sqlite.prepare('VACUUM INTO ?').run(tempPath);
    } else {
      verifySave(opts.savePath);
      const ro = new Database(opts.savePath, { readonly: true, fileMustExist: true });
      try {
        ro.prepare('VACUUM INTO ?').run(tempPath);
      } finally {
        ro.close();
      }
    }

    const { userVersion } = verifySave(tempPath);
    const dbBytes = readFileSync(tempPath);
    const hash = createHash('sha256').update(dbBytes).digest('hex');

    const engineVer = opts.engineVersion ?? (
      opts.sqlite
        ? `sqlite ${opts.sqlite.pragma('sqlite_version', { simple: true })} / node ${process.version}`
        : `node ${process.version}`
    );

    const manifest: ExportManifest = {
      format: 'nba-save-export-v1',
      saveName,
      schemaVersion: userVersion,
      engineVersion: engineVer,
      datasetSha256: opts.datasetSha256 ?? APPROVED_DATASET_SHA256,
      appVersion: opts.appVersion ?? DEFAULT_APP_VERSION,
      createdAt: new Date().toISOString(),
      backupSha256: hash,
      sizeBytes: dbBytes.length,
    };

    const manifestBuffer = Buffer.from(JSON.stringify(manifest), 'utf8');
    const lenBuffer = Buffer.alloc(4);
    lenBuffer.writeUInt32BE(manifestBuffer.length, 0);

    return Buffer.concat([EXPORT_MAGIC, lenBuffer, manifestBuffer, dbBytes]);
  } finally {
    rmSync(tempPath, { force: true });
  }
}

/**
 * Exports a save database plus manifest to a single target file.
 */
export function exportSaveToFile(
  savePath: string,
  targetExportPath: string,
  opts: Omit<ExportOptions, 'savePath'> = {},
): ExportManifest {
  const buf = exportSaveToBuffer({
    savePath,
    sqlite: opts.sqlite,
    datasetSha256: opts.datasetSha256,
    appVersion: opts.appVersion,
    engineVersion: opts.engineVersion,
  });
  const tempExport = `${targetExportPath}.tmp-${randomUUID()}`;
  writeFileSync(tempExport, buf);
  renameSync(tempExport, targetExportPath);

  const manifestLen = buf.readUInt32BE(EXPORT_MAGIC.length);
  const manifestJson = buf.subarray(EXPORT_MAGIC.length + 4, EXPORT_MAGIC.length + 4 + manifestLen).toString('utf8');
  return JSON.parse(manifestJson) as ExportManifest;
}

/**
 * Validates an export package buffer against its header, manifest, schema version, and SHA256.
 */
export function validateExportPackage(buffer: Buffer): { manifest: ExportManifest; dbBytes: Buffer } {
  if (buffer.length < EXPORT_MAGIC.length + 4) {
    throw new CorruptSaveError('Export package is too small or invalid');
  }
  const magic = buffer.subarray(0, EXPORT_MAGIC.length);
  if (!magic.equals(EXPORT_MAGIC)) {
    throw new CorruptSaveError('Export package has invalid header magic');
  }

  const manifestLen = buffer.readUInt32BE(EXPORT_MAGIC.length);
  if (buffer.length < EXPORT_MAGIC.length + 4 + manifestLen) {
    throw new CorruptSaveError('Export package manifest is truncated');
  }

  const manifestBytes = buffer.subarray(EXPORT_MAGIC.length + 4, EXPORT_MAGIC.length + 4 + manifestLen);
  let manifest: ExportManifest;
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8')) as ExportManifest;
  } catch {
    throw new CorruptSaveError('Export package contains malformed manifest JSON');
  }
  if (
    !manifest || manifest.format !== 'nba-save-export-v1' || typeof manifest.saveName !== 'string'
    || !Number.isInteger(manifest.schemaVersion) || typeof manifest.backupSha256 !== 'string'
    || !/^[0-9a-f]{64}$/.test(manifest.backupSha256)
  ) {
    throw new CorruptSaveError('Export package manifest is missing required fields');
  }

  if (manifest.schemaVersion > SCHEMA_VERSION) {
    throw new SaveTooNewError(`Exported save schema v${manifest.schemaVersion} is newer than this build (v${SCHEMA_VERSION})`);
  }

  const dbBytes = buffer.subarray(EXPORT_MAGIC.length + 4 + manifestLen);
  const hash = createHash('sha256').update(dbBytes).digest('hex');
  if (hash !== manifest.backupSha256) {
    throw new CorruptSaveError(`Tampered export package: database hash mismatch (expected ${manifest.backupSha256}, got ${hash})`);
  }

  return { manifest, dbBytes };
}

export interface ImportOptions {
  newName?: string | undefined;
}

const SAVE_NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/;

/**
 * Imports a save from a package buffer under a NEW name. It never overwrites an existing save,
 * and refuses tampered bytes, newer schema versions and databases that fail `integrity_check`.
 */
export function importSaveFromBuffer(
  packageBuffer: Buffer,
  savesDir: string,
  options: ImportOptions = {},
): { name: string; manifest: ExportManifest; savePath: string } {
  const { manifest, dbBytes } = validateExportPackage(packageBuffer);

  const targetName = options.newName ?? manifest.saveName;
  if (!SAVE_NAME.test(targetName)) {
    throw new CorruptSaveError(`Invalid target save name: ${targetName}`);
  }

  const targetPath = join(savesDir, `${targetName}.sqlite`);
  const taken = () => ['', '-wal', '-shm'].some((s) => existsSync(`${targetPath}${s}`));
  if (taken()) throw new SaveExistsError(`A save named "${targetName}" already exists`);

  mkdirSync(savesDir, { recursive: true });
  const tempPath = join(savesDir, `.${targetName}.import-${randomUUID()}.tmp`);
  try {
    writeFileSync(tempPath, dbBytes);
    // The real bytes decide, not the manifest: integrity and user_version are checked on disk.
    verifySave(tempPath, { full: true });
    // linkSync fails with EEXIST instead of replacing, so a save created after the check above is
    // still never overwritten (renameSync would silently replace it on POSIX).
    try {
      linkSync(tempPath, targetPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new SaveExistsError(`A save named "${targetName}" already exists`);
      }
      throw error;
    }
    return { name: targetName, manifest, savePath: targetPath };
  } finally {
    rmSync(tempPath, { force: true });
  }
}
