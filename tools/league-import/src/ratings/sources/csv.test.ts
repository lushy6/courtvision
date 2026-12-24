// tools/league-import/src/ratings/sources/csv.test.ts
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readCsv, splitCsvLine } from './csv.js';

const HEADER = ['season', 'player_name', 'minutes'] as const;
const BODY = 'season,player_name,minutes\n2025,Test Player,1200\n';

async function fixture(text: string): Promise<{ path: string; sha: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'csvtest-'));
  const path = join(dir, 'in.csv');
  await writeFile(path, text, 'utf8');
  return { path, sha: createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex') };
}

describe('readCsv', () => {
  it('parses rows and reports identity when checksum and header match', async () => {
    const { path, sha } = await fixture(BODY);
    const out = await readCsv({ path, expectedSha256: sha, expectedHeader: HEADER });
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0]!.get('player_name')).toBe('Test Player');
    expect(out.identity.computedSha256).toBe(sha);
    expect(out.identity.rowCount).toBe(1);
    expect(out.identity.header).toBe('season,player_name,minutes');
  });

  it('aborts on a checksum mismatch before parsing', async () => {
    // A body with no valid header: if parsing ran first, a header error would surface.
    const { path } = await fixture('garbage\n');
    const err = await readCsv({ path, expectedSha256: 'a'.repeat(64), expectedHeader: HEADER }).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toMatch(/checksum/i);
    expect(err!.message).not.toMatch(/header/i);
  });

  it('aborts on an unterminated quote in a row', async () => {
    const { path, sha } = await fixture('season,player_name,minutes\n2025,Name,"1200\n');
    await expect(readCsv({ path, expectedSha256: sha, expectedHeader: HEADER })).rejects.toThrow(/quote/i);
  });

  it('aborts when a column is missing', async () => {
    const { path, sha } = await fixture('season,player_name\n2025,Test Player\n');
    await expect(readCsv({ path, expectedSha256: sha, expectedHeader: HEADER })).rejects.toThrow(/minutes/);
  });

  it('aborts when columns are reordered', async () => {
    const { path, sha } = await fixture('player_name,season,minutes\nTest Player,2025,1200\n');
    await expect(readCsv({ path, expectedSha256: sha, expectedHeader: HEADER })).rejects.toThrow(/order/i);
  });

  it('aborts when a row has the wrong field count', async () => {
    const { path, sha } = await fixture(BODY + '2025,Broken Row\n');
    await expect(readCsv({ path, expectedSha256: sha, expectedHeader: HEADER })).rejects.toThrow(/field count/i);
  });

  it('handles quoted fields containing commas', async () => {
    const { path, sha } = await fixture('season,player_name,minutes\n2025,"Player, Jr.",1200\n');
    const out = await readCsv({ path, expectedSha256: sha, expectedHeader: HEADER });
    expect(out.rows[0]!.get('player_name')).toBe('Player, Jr.');
  });
});

describe('splitCsvLine', () => {
  it('unescapes doubled quotes inside a quoted field', () => {
    expect(splitCsvLine('"a""b"')).toEqual(['a"b']);
  });

  it('keeps commas inside a quoted field', () => {
    expect(splitCsvLine('x,"a,b",y')).toEqual(['x', 'a,b', 'y']);
  });

  it('returns an empty string for an empty quoted field', () => {
    expect(splitCsvLine('""')).toEqual(['']);
    expect(splitCsvLine('a,"",b')).toEqual(['a', '', 'b']);
  });

  it('throws on an unterminated quote', () => {
    expect(() => splitCsvLine('2025,Name,"1200')).toThrow(/quote/i);
  });
});
