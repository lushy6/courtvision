import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REVIEW_MAP_PATH, loadReviewMap } from './reviewMap.js';

async function fixture(text: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'reviewmap-'));
  const path = join(dir, 'map.json');
  await writeFile(path, text, 'utf8');
  return path;
}

const ENTRY = { csvName: 'Jaren Jackson', csvTeam: 'MEM', playerId: 'jacksja02', reason: 'suffix ambiguity' };

describe('loadReviewMap', () => {
  it('reads the committed file, which starts empty', async () => {
    // An empty list is the correct steady state: it means nothing needed manual resolution.
    expect(loadReviewMap(REVIEW_MAP_PATH)).toEqual([]);
  });

  it('returns well-formed entries', async () => {
    const path = await fixture(JSON.stringify({ entries: [ENTRY] }));
    expect(loadReviewMap(path)).toEqual([ENTRY]);
  });

  it('rejects a malformed entry instead of coercing it', async () => {
    // A typo in a hand-edited override must fail the import. Coercing it would resolve some OTHER
    // player and the dataset would carry one wrong row with no sign that anything went wrong.
    for (const bad of [
      { entries: [{ ...ENTRY, playerId: 42 }] },
      { entries: [{ ...ENTRY, csvTeam: '' }] },
      { entries: [{ csvName: 'x', csvTeam: 'MEM', playerId: 'p' }] },
      { entries: ['jacksja02'] },
      { entries: {} },
      { notEntries: [] },
    ]) {
      const path = await fixture(JSON.stringify(bad));
      expect(() => loadReviewMap(path), JSON.stringify(bad)).toThrow();
    }
  });
});
