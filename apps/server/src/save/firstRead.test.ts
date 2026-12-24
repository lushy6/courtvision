import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openSaveDb, type SaveHandle } from '@nba/schema';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from './newSave.js';
import { buildTeamSnapshot, ExhibitionService } from './exhibition.js';
import { getCoachProfile, getEffectiveTactics } from '../coaching/coachService.js';
import { getOwner, checkOwnerSpendingConstraint } from '../franchise/ownerService.js';
import { getFacilities } from '../franchise/facilityService.js';

function dump(save: SaveHandle) {
  const tables = save.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[];
  return tables.map(({ name }) => [name, save.sqlite.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]);
}

describe('first franchise reads', () => {
  it.each(['snapshot', 'tactics', 'exhibition'] as const)('preserves every table on the first %s read of fresh and reopened legacy saves', async kind => {
    const dir = mkdtempSync(join(tmpdir(), 'first-read-'));
    const path = join(dir, 'save.sqlite');
    let save = createSaveFromLeague(path, JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')), { name: 'first read', saveSeed: 41 });
    try {
      expect(save.sqlite.prepare('SELECT count(*) n FROM owner').get()).toEqual({ n: 30 });
      for (const legacy of [false, true]) {
        if (legacy) {
          save.sqlite.exec("DELETE FROM facility; DELETE FROM owner; DELETE FROM coach_profile; DELETE FROM coach; DELETE FROM staff; DELETE FROM person WHERE kind='STAFF'");
          save.close();
          save = openSaveDb(path);
        }
        const before = dump(save);
        expect(getOwner(save, 'CHA').spendingAuthority).toBe('BELOW_TAX');
        expect(checkOwnerSpendingConstraint(save, 'CHA', 300_000_000, 2026).allowed).toBe(false);
        expect(getFacilities(save, 'CHA').facilities).toHaveLength(legacy ? 0 : 5);
        if (kind === 'snapshot') buildTeamSnapshot(save, 'BOS');
        if (kind === 'tactics') { getCoachProfile(save, 'BOS'); getEffectiveTactics(save, 'BOS', []); }
        if (kind === 'exhibition') {
          expect(new ExhibitionService(save).simulate({ home: 'BOS', away: 'LAL', seed: '41' }).dto.home.id).toBe('BOS');
        }
        expect(dump(save)).toEqual(before);
      }
    } finally { save.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
