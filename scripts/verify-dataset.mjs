import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

// The invented league, as written by tools/league-import/src/fictional.ts.
export const DATASET_SHA256 = '8b5e77c7dad603dc2b9378a2be58229f04c78d3dc807bd91a86b1197436d0d83';
const bytes = await readFile(new URL('../data/league-2026-27.json', import.meta.url));
assert.equal(createHash('sha256').update(bytes).digest('hex'), DATASET_SHA256, 'League file differs from the generator output.');
console.log(`Verified league-2026-27.json SHA256 ${DATASET_SHA256}`);
