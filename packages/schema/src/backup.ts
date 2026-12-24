import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import Database from 'better-sqlite3';
import { CorruptSaveError, verifySave } from './db.js';

export const APPROVED_DATASET_SHA256 = '81754b93677d79dc0cede0549aa26ccbb3a22e9b37a97c911fddfa2b611496cf';
export const DEFAULT_APP_VERSION = '0.0.0';

export interface BackupManifest {
  id: string;
  saveName: string;
  schemaVersion: number;
  engineVersion: string;
  datasetSha256: string;
  appVersion: string;
  createdAt: string;
  backupSha256: string;
  sizeBytes: number;
}

export interface BackupItem extends BackupManifest {
  sqlitePath: string;
  manifestPath: string;
  verified: boolean;
  verifyError?: string | undefined;
}

export interface CreateBackupOptions {
  savePath: string;
  sqlite?: Database.Database | undefined;
  backupsDir?: string | undefined;
  retention?: number | undefined;
  datasetSha256?: string | undefined;
  appVersion?: string | undefined;
  engineVersion?: string | undefined;
  schemaVersion?: number | undefined;
  createdAt?: Date | undefined;
  id?: string | undefined;
}

const stamp = (date = new Date()) => date.toISOString().replace(/[:.]/g, '-');

/**
 * Returns the default backups directory next to the saves folder.
 * E.g., for `.../saves/foo.sqlite` returns `.../backups`.
 */
export function defaultBackupsDir(savePath: string): string {
  const dir = dirname(savePath);
  return basename(dir) === 'saves' ? join(dirname(dir), 'backups') : join(dir, 'backups');
}

/**
 * Creates a consistent, verified backup of a save with an atomic write and JSON manifest.
 */
export function createBackup(opts: CreateBackupOptions): BackupManifest {
  const saveName = basename(opts.savePath, extname(opts.savePath));
  const rootBackupsDir = opts.backupsDir ?? defaultBackupsDir(opts.savePath);
  const saveBackupsDir = join(rootBackupsDir, saveName);
  mkdirSync(saveBackupsDir, { recursive: true });

  const createdAt = opts.createdAt ?? new Date();
  let id = opts.id ?? stamp(createdAt);
  let counter = 1;
  while (existsSync(join(saveBackupsDir, `${id}.sqlite`)) || existsSync(join(saveBackupsDir, `${id}.json`))) {
    id = `${stamp(createdAt)}-${counter++}`;
  }

  const tempId = randomUUID();
  const tempSqlitePath = join(saveBackupsDir, `${id}.sqlite.tmp-${tempId}`);
  const tempJsonPath = join(saveBackupsDir, `${id}.json.tmp-${tempId}`);
  const finalSqlitePath = join(saveBackupsDir, `${id}.sqlite`);
  const finalJsonPath = join(saveBackupsDir, `${id}.json`);

  try {
    if (opts.sqlite) {
      opts.sqlite.prepare('VACUUM INTO ?').run(tempSqlitePath);
    } else {
      // Typed error (CORRUPT_SAVE / SAVE_TOO_NEW) before reading anything; the source is opened read-only.
      verifySave(opts.savePath);
      const ro = new Database(opts.savePath, { readonly: true, fileMustExist: true });
      try {
        ro.prepare('VACUUM INTO ?').run(tempSqlitePath);
      } finally {
        ro.close();
      }
    }

    const bytes = readFileSync(tempSqlitePath);
    const backupSha256 = createHash('sha256').update(bytes).digest('hex');

    // Verify written snapshot integrity before finalizing
    verifySave(tempSqlitePath);

    let schemaVer = opts.schemaVersion;
    if (schemaVer === undefined) {
      const checkDb = new Database(tempSqlitePath, { readonly: true });
      try {
        schemaVer = checkDb.pragma('user_version', { simple: true }) as number;
      } finally {
        checkDb.close();
      }
    }

    const engineVer = opts.engineVersion ?? (
      opts.sqlite
        ? `sqlite ${opts.sqlite.pragma('sqlite_version', { simple: true })} / node ${process.version}`
        : `node ${process.version}`
    );

    const manifest: BackupManifest = {
      id,
      saveName,
      schemaVersion: schemaVer,
      engineVersion: engineVer,
      datasetSha256: opts.datasetSha256 ?? APPROVED_DATASET_SHA256,
      appVersion: opts.appVersion ?? DEFAULT_APP_VERSION,
      createdAt: createdAt.toISOString(),
      backupSha256,
      sizeBytes: bytes.length,
    };

    writeFileSync(tempJsonPath, JSON.stringify(manifest, null, 2), 'utf8');

    // Atomic promotion: the database first, the manifest last. A backup is only listed once its
    // manifest exists, so a crash between the two renames leaves an orphan database, never a listed half-backup.
    renameSync(tempSqlitePath, finalSqlitePath);
    renameSync(tempJsonPath, finalJsonPath);

    // Verify hash after writing
    const postWriteHash = createHash('sha256').update(readFileSync(finalSqlitePath)).digest('hex');
    if (postWriteHash !== backupSha256) {
      rmSync(finalJsonPath, { force: true });
      rmSync(finalSqlitePath, { force: true });
      throw new CorruptSaveError('Backup hash verification failed after write');
    }

    // Apply bounded retention
    const retention = opts.retention ?? 5;
    pruneBackups(saveName, rootBackupsDir, retention);

    return manifest;
  } catch (error) {
    rmSync(tempSqlitePath, { force: true });
    rmSync(tempJsonPath, { force: true });
    throw error;
  }
}

/**
 * Validates a backup's integrity and hash against its manifest.
 */
export function verifyBackup(backup: { sqlitePath: string; manifestPath?: string | undefined; manifest?: BackupManifest | undefined }): { valid: boolean; error?: string | undefined } {
  try {
    let manifest = backup.manifest;
    if (!manifest) {
      if (!backup.manifestPath || !existsSync(backup.manifestPath)) {
        return { valid: false, error: 'Manifest file missing' };
      }
      manifest = JSON.parse(readFileSync(backup.manifestPath, 'utf8')) as BackupManifest;
    }
    if (
      !manifest ||
      typeof manifest.id !== 'string' ||
      typeof manifest.backupSha256 !== 'string' ||
      typeof manifest.schemaVersion !== 'number'
    ) {
      return { valid: false, error: 'Malformed manifest' };
    }
    if (!existsSync(backup.sqlitePath)) {
      return { valid: false, error: 'Backup database file missing' };
    }

    const bytes = readFileSync(backup.sqlitePath);
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (hash !== manifest.backupSha256) {
      return { valid: false, error: `Hash mismatch: expected ${manifest.backupSha256}, got ${hash}` };
    }

    verifySave(backup.sqlitePath);
    return { valid: true };
  } catch (error) {
    return { valid: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Lists all backups for a given save name, verifying each and returning newest first.
 * Ignores any temporary or half-written files left behind by crashes.
 */
export function listBackups(saveName: string, backupsDir: string): BackupItem[] {
  const saveBackupsDir = join(backupsDir, saveName);
  if (!existsSync(saveBackupsDir)) return [];

  const files = readdirSync(saveBackupsDir);
  const jsonFiles = files.filter((f) => f.endsWith('.json') && !f.includes('.tmp'));

  const items: BackupItem[] = [];
  for (const jsonFile of jsonFiles) {
    const id = jsonFile.slice(0, -'.json'.length);
    const manifestPath = join(saveBackupsDir, jsonFile);
    const sqlitePath = join(saveBackupsDir, `${id}.sqlite`);

    if (!existsSync(sqlitePath)) continue;

    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as BackupManifest;
      if (!manifest || typeof manifest.id !== 'string' || typeof manifest.backupSha256 !== 'string') continue;

      const check = verifyBackup({ sqlitePath, manifest });
      items.push({
        ...manifest,
        sqlitePath,
        manifestPath,
        verified: check.valid,
        verifyError: check.error,
      });
    } catch {
      // Corrupt JSON sidecar is excluded from clean listing
      continue;
    }
  }

  return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * Retains the newest `retention` backups per save. The newest backup that verifies is always kept,
 * even outside the window, so pruning can never leave a save without a verified backup.
 */
export function pruneBackups(
  saveName: string,
  backupsDir: string,
  retention = 5,
): { kept: string[]; removed: string[] } {
  const backups = listBackups(saveName, backupsDir); // newest first
  const window = Math.max(1, Math.floor(retention));
  const newestVerified = backups.find((b) => b.verified)?.id;
  const kept: string[] = [];
  const removed: string[] = [];
  backups.forEach((item, i) => {
    if (i < window || item.id === newestVerified) { kept.push(item.id); return; }
    removed.push(item.id);
    rmSync(item.manifestPath, { force: true }); // manifest first: an interrupted prune never leaves a listed backup without its database
    rmSync(item.sqlitePath, { force: true });
  });
  return { kept, removed };
}

export interface QuarantineRecord {
  saveName: string;
  quarantinedAt: string;
  originalPath: string;
  quarantinePath: string;
  sha256: string;
  sizeBytes: number;
  reason: string;
}

/**
 * Puts a byte-for-byte copy of a corrupt or unreadable save (and any `-wal`/`-shm` sidecars, which can
 * hold committed pages) aside in `quarantineDir`, with its SHA256 recorded in a JSON sidecar.
 * The original file is only read, never moved, written, truncated or deleted. Quarantining the same
 * bytes twice returns the existing record instead of piling up copies.
 */
export function quarantineSave(
  savePath: string,
  quarantineDir: string,
  reason: string,
): QuarantineRecord {
  if (!existsSync(savePath)) throw new CorruptSaveError(`Cannot quarantine a missing save: ${savePath}`);
  const saveName = basename(savePath, extname(savePath));
  const bytes = readFileSync(savePath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const previous = getLatestQuarantine(saveName, quarantineDir);
  if (previous && previous.sha256 === sha256 && existsSync(previous.quarantinePath)) return previous;

  mkdirSync(quarantineDir, { recursive: true });
  const quarantinedAt = new Date();
  let id = `${saveName}--${stamp(quarantinedAt)}`;
  for (let n = 1; existsSync(join(quarantineDir, `${id}.json`)) || existsSync(join(quarantineDir, `${id}.sqlite`)); n++) {
    id = `${saveName}--${stamp(quarantinedAt)}-${n}`;
  }
  const destSqlite = join(quarantineDir, `${id}.sqlite`);
  const destMeta = join(quarantineDir, `${id}.json`);
  const tmp = `.tmp-${randomUUID()}`;

  // Copy from the bytes already hashed so the record always matches the quarantined copy.
  writeFileSync(`${destSqlite}${tmp}`, bytes);
  renameSync(`${destSqlite}${tmp}`, destSqlite);
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(`${savePath}${suffix}`)) copyFileSync(`${savePath}${suffix}`, `${destSqlite}${suffix}`);
  }

  const record: QuarantineRecord = {
    saveName,
    quarantinedAt: quarantinedAt.toISOString(),
    originalPath: savePath,
    quarantinePath: destSqlite,
    sha256,
    sizeBytes: bytes.length,
    reason,
  };
  writeFileSync(`${destMeta}${tmp}`, JSON.stringify(record, null, 2), 'utf8');
  renameSync(`${destMeta}${tmp}`, destMeta);
  return record;
}

/**
 * Returns the most recent quarantine record for a save, if any exists.
 */
export function getLatestQuarantine(saveName: string, quarantineDir: string): QuarantineRecord | null {
  if (!existsSync(quarantineDir)) return null;
  // `--` separates the save name from the stamp, so `my-team` never matches `my`'s records.
  const records = readdirSync(quarantineDir)
    .filter((f) => f.startsWith(`${saveName}--`) && f.endsWith('.json'))
    .flatMap((f) => {
      try {
        const r = JSON.parse(readFileSync(join(quarantineDir, f), 'utf8')) as QuarantineRecord;
        return r && r.saveName === saveName && typeof r.sha256 === 'string' && typeof r.quarantinedAt === 'string' ? [r] : [];
      } catch {
        return [];
      }
    });
  return records.sort((a, b) => b.quarantinedAt.localeCompare(a.quarantinedAt))[0] ?? null;
}

