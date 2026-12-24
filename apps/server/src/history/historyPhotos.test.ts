import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PHOTOS_DIR, loadHistoryPhotos, parseHistoryPhotos } from '../cli/restore-history-photos.js';

const photo = { nbaId: 123, name: 'Example Player', url: 'https://cdn.nba.com/123.png', sha256: 'a'.repeat(64), status: 'AVAILABLE' };

describe('history photo manifests', () => {
  it('parses manifests and deduplicates by League ID, preferring available evidence', () => {
    expect(parseHistoryPhotos([
      JSON.stringify({ photos: [{ ...photo, status: 'SOURCE_PLACEHOLDER' }], missingPhotos: [] }),
      JSON.stringify({ photos: [photo, photo] }),
    ])).toEqual([photo]);
  });

  it('rejects malformed manifests and unsafe IDs', () => {
    expect(() => parseHistoryPhotos(['{}'])).toThrow(/photos/);
    expect(() => parseHistoryPhotos([JSON.stringify({ photos: [{ ...photo, nbaId: '../123' }] })])).toThrow(/photo/);
    expect(() => parseHistoryPhotos([JSON.stringify({ photos: [{ ...photo, sha256: 'bad' }] })])).toThrow(/photo/);
  });

  it('rejects conflicting available hashes for the same League ID', () => {
    expect(() => parseHistoryPhotos([JSON.stringify({ photos: [photo, { ...photo, sha256: 'b'.repeat(64) }] })])).toThrow(/Conflicting/);
  });
});

const directory = process.env.HISTORY_PHOTOS_DIR ?? DEFAULT_PHOTOS_DIR;
const hasPhotos = existsSync(directory) && readdirSync(directory).some(name => /^nba-\d+\.png$/.test(name));
it.skipIf(!hasPhotos)('every AVAILABLE manifest photo exists with its recorded SHA256 (skipped when no nba-*.png assets are installed; run npm run history:photos)', () => {
  const failures: string[] = [];
  for (const photo of loadHistoryPhotos().filter(photo => photo.status === 'AVAILABLE')) {
    const path = join(directory, `nba-${photo.nbaId}.png`);
    if (!existsSync(path)) failures.push(`${photo.name} (${photo.nbaId}): missing`);
    else if (createHash('sha256').update(readFileSync(path)).digest('hex') !== photo.sha256) {
      failures.push(`${photo.name} (${photo.nbaId}): SHA256 mismatch`);
    }
  }
  expect(failures).toEqual([]);
});
