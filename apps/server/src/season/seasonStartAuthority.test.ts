import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deriveLeagueFinancials, nextSeasonCap } from '@nba/cba';
import { deriveSeed, Rng } from '@nba/core';
import { inboxMessage, openSaveDb, saveMeta, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { CAP_GROWTH } from '../offseason/financials.js';
import { offseasonSettings } from '../offseason/store.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { seasonFinancials } from '../save/financials.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { advance } from './loop.js';
import { persistSeasonStartAuthority } from './nextSeasonAuthority.js';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const league = () => JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8'));
const inbox = (s: SaveHandle) => s.db.select().from(inboxMessage).where(eq(inboxMessage.id, 'cap-projection-2027')).all().length;

describe.skipIf(!existsSync(DEFAULT_LEAGUE))('season-start next-season cap projection (user ruling 2026-11-18, option A)', () => {
  it('persists at save creation exactly the figures the season-close draw produced, without an announcement', () => {
    const s = createSaveFromLeague(':memory:', league(), { name: 'Start authority', saveSeed: 27, userTeamId: 'BOS' });
    try {
      const p = offseasonSettings(s).financials![2027]!;
      // The pre-change close-time calculation, recomputed independently for the same seed.
      const base = seasonFinancials(s, 2026);
      if (!base.ok) throw new Error('missing 2026');
      const growth = Math.min(CAP_GROWTH.max, Math.max(CAP_GROWTH.min, new Rng(deriveSeed(27, 'cap-growth', 2027)).nextNormal(CAP_GROWTH.mean, CAP_GROWTH.sd)));
      expect(p).toMatchObject({ version: 1, season: 2027, growth, priorCap: base.lf.cap });
      expect(p.lf).toEqual(deriveLeagueFinancials(2027, nextSeasonCap(base.lf.cap, growth), { isProjection: true }));
      expect(inbox(s)).toBe(0);
      expect(offseasonSettings(s).events?.['2026:CAP_PROJECTION:2027']).toBeUndefined();
    } finally { s.close(); }
  });

  it('skips the eager write without repairing anything when current or saved next-season authority is unsound', () => {
    const s = createSaveFromLeague(':memory:', league(), { name: 'Unsound', saveSeed: 5, userTeamId: 'BOS' });
    try {
      const all = s.db.select().from(saveMeta).get()!.settings as Record<string, any>;
      // Malformed saved next-season entry: left byte-identical.
      s.db.update(saveMeta).set({ settings: { ...all, offseason: { ...all.offseason, financials: { 2027: { version: 1, season: 2027, lf: 'bad' } } } } }).run();
      const malformed = JSON.stringify(s.db.select().from(saveMeta).get()!.settings);
      expect(s.sqlite.transaction(() => persistSeasonStartAuthority(s)).immediate()).toBe(false);
      expect(JSON.stringify(s.db.select().from(saveMeta).get()!.settings)).toBe(malformed);
      // Missing current-season authority: no projection is drawn.
      s.db.update(saveMeta).set({ settings: { ...all, offseason: { ...all.offseason, financials: {} } } }).run();
      s.sqlite.exec('DELETE FROM league_financials WHERE season=2026');
      expect(s.sqlite.transaction(() => persistSeasonStartAuthority(s)).immediate()).toBe(false);
      expect(seasonFinancials(s, 2027)).toEqual({ ok: false, reason: 'MISSING' });
    } finally { s.close(); }
  });

  it('backfills a live mid-season save on its next advance, idempotently, and survives reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-start-auth-')); dirs.push(dir);
    const path = join(dir, 'mid.sqlite');
    let s = createSaveFromLeague(path, league(), { name: 'Mid season', saveSeed: 9, userTeamId: 'BOS' });
    const created = offseasonSettings(s).financials![2027]!;
    // Model an older save that never stored the season-start projection.
    const all = s.db.select().from(saveMeta).get()!.settings as Record<string, any>;
    s.db.update(saveMeta).set({ settings: { ...all, offseason: { ...all.offseason, financials: {} } } }).run();
    expect(seasonFinancials(s, 2027)).toEqual({ ok: false, reason: 'MISSING' });
    advance(s, 'day');
    expect(offseasonSettings(s).financials![2027]).toEqual({ ...created, date: offseasonSettings(s).financials![2027]!.date });
    expect(offseasonSettings(s).financials![2027]!.lf).toEqual(created.lf);
    const bytes = JSON.stringify(offseasonSettings(s).financials);
    expect(s.sqlite.transaction(() => persistSeasonStartAuthority(s)).immediate()).toBe(false);
    s.close(); s = openSaveDb(path);
    try {
      expect(JSON.stringify(offseasonSettings(s).financials)).toBe(bytes);
      expect(inbox(s)).toBe(0);
    } finally { s.close(); }
  });
});
