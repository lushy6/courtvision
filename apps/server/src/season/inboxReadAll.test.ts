import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { LeagueFile } from '@nba/league-import';
import { inboxMessage, saveMeta } from '@nba/schema';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeagueTemplate } from '../save/saveTemplate.js';
import { markAllRead } from './views.js';

const league = existsSync(DEFAULT_LEAGUE) ? JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile : undefined;
describe.skipIf(!league)('bulk inbox read', () => {
  it('marks every unread message up to the save date in one call, never future-dated ones', () => {
    const save = createSaveFromLeagueTemplate(':memory:', league!, { name: 'inbox', saveSeed: 41, userTeamId: 'CHI' });
    try {
      const today = save.db.select().from(saveMeta).get()!.currentDate;
      const msg = (id: string, date: string) => save.db.insert(inboxMessage).values({ id, date, category: 'LEAGUE', from: 'test', subject: id, body: '', actions: [], read: false, resolved: false }).run();
      msg('a', today); msg('b', today); msg('future', '2099-01-01');
      expect(markAllRead(save)).toBeGreaterThanOrEqual(2);
      const rows = save.db.select().from(inboxMessage).all();
      expect(rows.filter((r) => r.date <= today).every((r) => r.read)).toBe(true);
      expect(rows.find((r) => r.id === 'future')!.read).toBe(false);
      expect(markAllRead(save)).toBe(0);
    } finally { save.close(); }
  }, 300_000);
});
