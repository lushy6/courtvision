/** Read-only source, disposable-copy public-host reproduction; never advances a user save. */
import assert from 'node:assert/strict';
import { constants, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { buildHost } from '../apps/server/src/host.js';
import { DEFAULT_LEAGUE } from '../apps/server/src/paths.js';

const [sourceArg, workArg] = process.argv.slice(2);
assert.ok(sourceArg && workArg, 'Usage: npx tsx scripts/reproduce-offer-sheet-blocker.ts <preserved-save> <new-temp-directory>');
const source = resolve(sourceArg);
const work = resolve(workArg);
const savesDir = join(work, 'saves');
const copy = join(savesDir, 'repro.sqlite');
assert.notEqual(source, copy);
const hash = () => createHash('sha256').update(readFileSync(source)).digest('hex');
const sourceSha256 = hash();
mkdirSync(savesDir, { recursive: true });
copyFileSync(source, copy, constants.COPYFILE_EXCL);
const host = await buildHost({ savesDir, leaguePath: DEFAULT_LEAGUE, autoload: 'repro' });
const db = new Database(copy, { readonly: true, fileMustExist: true });
const snapshot = () => {
  const digest = createHash('sha256');
  for (const table of ['save_meta', 'season', 'contract', 'contract_year', 'roster_slot', 'free_agent',
    'offer_sheet', 'cap_hold', 'cap_exception', 'inbox_message', 'transaction_ledger']) {
    digest.update(table);
    for (const row of db.prepare(`select * from ${table}`).iterate()) digest.update(JSON.stringify(row));
  }
  return digest.digest('hex');
};
const results = [];
try {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const before = snapshot();
    const r = await host.inject({ method: 'POST', url: '/api/offseason/advance', payload: { mode: 'day' } });
    const after = snapshot();
    const body = r.json();
    results.push({ attempt, status: r.statusCode, body, before, after });
    assert.equal(r.statusCode, 409);
    assert.equal(body.code, 'OFFER_SHEET_UNSIGNABLE');
    assert.equal(after, before, 'Failed day must roll back the copied scenario');
  }
} finally {
  db.close();
  await host.close();
  const sourceSha256After = hash();
  writeFileSync(join(work, 'reproduction.json'), JSON.stringify({ source, copy, sourceSha256, sourceSha256After, results }, null, 2));
  assert.equal(sourceSha256After, sourceSha256, 'Preserved source bytes changed');
}
console.log(`Confirmed binding-state blocker and atomic retry on a disposable copy; source SHA256 ${sourceSha256}`);
