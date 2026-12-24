import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const MANIFEST_DIR = fileURLToPath(new URL('../history/', import.meta.url));
export const DEFAULT_PHOTOS_DIR = fileURLToPath(new URL('../../../web/public/media/players/', import.meta.url));

export interface HistoryPhoto {
  nbaId: number;
  name: string;
  url: string;
  sha256: string;
  status: string;
}

/** Available evidence wins over placeholders; conflicting available digests are unsafe. */
export function parseHistoryPhotos(manifests: readonly string[]): HistoryPhoto[] {
  const photos = new Map<number, HistoryPhoto>();
  for (const source of manifests) {
    const manifest: unknown = JSON.parse(source);
    if (!manifest || typeof manifest !== 'object' || !('photos' in manifest) || !Array.isArray(manifest.photos)) {
      throw new Error('Manifest must contain a photos array');
    }
    for (const entry of manifest.photos) {
      if (!entry || !Number.isSafeInteger(entry.nbaId) || entry.nbaId <= 0 ||
          typeof entry.name !== 'string' || typeof entry.url !== 'string' ||
          typeof entry.status !== 'string' || typeof entry.sha256 !== 'string' ||
          !/^[a-f0-9]{64}$/i.test(entry.sha256)) {
        throw new Error('Invalid manifest photo');
      }
      const photo: HistoryPhoto = { nbaId: entry.nbaId, name: entry.name, url: entry.url, sha256: entry.sha256.toLowerCase(), status: entry.status };
      const previous = photos.get(photo.nbaId);
      if (previous?.status === 'AVAILABLE' && photo.status === 'AVAILABLE' && previous.sha256 !== photo.sha256) {
        throw new Error(`Conflicting photo hashes for ${photo.name} (${photo.nbaId})`);
      }
      if (!previous || previous.status !== 'AVAILABLE') photos.set(photo.nbaId, photo);
    }
  }
  return [...photos.values()];
}

export function loadHistoryPhotos(): HistoryPhoto[] {
  const files = readdirSync(MANIFEST_DIR).filter(name => /^nba-history-.*-manifest\.json$/.test(name)).sort();
  if (files.length === 0) throw new Error(`No history manifests in ${MANIFEST_DIR}`);
  return parseHistoryPhotos(files.map(name => readFileSync(join(MANIFEST_DIR, name), 'utf8')));
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export async function restoreHistoryPhotos(out: string) {
  const photos = loadHistoryPhotos().filter(photo => photo.status === 'AVAILABLE');
  await mkdir(out, { recursive: true });
  let restored = 0, skipped = 0, next = 0;
  const failures: string[] = [];
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < photos.length) {
      const photo = photos[next++]!;
      const path = join(out, `nba-${photo.nbaId}.png`);
      try {
        let existing: Buffer | undefined;
        try { existing = await readFile(path); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        if (existing && sha256(existing) === photo.sha256) { skipped++; continue; }
        const response = await fetch(photo.url, { signal: AbortSignal.timeout(30_000) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const bytes = new Uint8Array(await response.arrayBuffer());
        const actual = sha256(bytes);
        if (actual !== photo.sha256) throw new Error(`SHA256 mismatch: expected ${photo.sha256}, got ${actual}`);
        await writeFile(path, bytes);
        restored++;
      } catch (error) {
        failures.push(`${photo.name} (${photo.nbaId}): ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }));
  console.log(`History photos: restored=${restored} skipped=${skipped} failed=${failures.length}`);
  for (const failure of failures) console.error(failure);
  return { restored, skipped, failed: failures.length, failures };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { values } = parseArgs({ options: { out: { type: 'string', default: DEFAULT_PHOTOS_DIR } } });
  try {
    const result = await restoreHistoryPhotos(resolve(values.out));
    if (result.failed) process.exitCode = 1;
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
