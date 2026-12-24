import { existsSync, readFileSync } from 'node:fs';
import type { LeagueFile } from '@nba/league-import';
import { game, saveMeta } from '@nba/schema';
import { and, eq, or } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { clearSavedActiveLists } from '../season/activeLists.js';
import { ensureSchedule } from '../season/loop.js';
import { requireActiveListLeague } from '../season/activeListsTestGate.js';
import { getActiveList, putActiveList } from './activeListService.js';

const hasLeague = existsSync(DEFAULT_LEAGUE);
requireActiveListLeague(hasLeague);

describe.skipIf(!hasLeague)('Task 4A PUT replay scope', () => {
  it.each(['overwrite', 'clear'])('returns 409 STALE_VERSION for an old request after %s changes its base list', (change) => {
    const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
    const s = createSaveFromLeague(':memory:', league, { name: 'put-replay', saveSeed: 51, userTeamId: 'BOS' });
    try {
      ensureSchedule(s);
      const today = s.db.select().from(saveMeta).get()!.currentDate;
      const g = s.db.select().from(game).where(and(eq(game.status, 'SCHEDULED'), or(eq(game.homeTeamId, 'BOS'), eq(game.awayTeamId, 'BOS')))).orderBy(game.date).all()
        .find(g => g.date >= today)!;
      const staff = getActiveList(s, g.id, 'BOS');
      expect(staff.activeIds.length).toBeGreaterThanOrEqual(14);
      const base = putActiveList(s, g.id, { teamId: 'BOS', activePlayerIds: staff.activeIds.slice(0, 12), expectedVersion: staff.expectedVersion, idempotencyKey: 'replay-base' });
      const request = { teamId: 'BOS', activePlayerIds: staff.activeIds.slice(0, 13), expectedVersion: base.expectedVersion, idempotencyKey: 'replay-key-one' };
      const saved = putActiveList(s, g.id, request);
      expect(putActiveList(s, g.id, request)).toEqual(saved);
      if (change === 'overwrite') putActiveList(s, g.id, {
        teamId: 'BOS', activePlayerIds: staff.activeIds.slice(0, 14), expectedVersion: saved.expectedVersion, idempotencyKey: 'replay-key-two',
      });
      else expect(clearSavedActiveLists(s, ['BOS'])).toBe(1);
      const beforeReplay = getActiveList(s, g.id, 'BOS');
      expect(beforeReplay.expectedVersion).not.toBe(request.expectedVersion);
      expect(() => putActiveList(s, g.id, request)).toThrow(expect.objectContaining({
        statusCode: 409, code: 'STALE_VERSION',
        message: expect.stringContaining('PUT replay holds only while the stored row is unchanged'),
      }));
      expect(getActiveList(s, g.id, 'BOS')).toEqual(beforeReplay);
    } finally { s.close(); }
  });
});
