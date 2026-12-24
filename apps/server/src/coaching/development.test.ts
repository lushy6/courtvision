import { existsSync, readFileSync } from 'node:fs';
import type { LeagueFile } from '@nba/league-import';
import { coach, inboxMessage, type SaveHandle } from '@nba/schema';
import { eq, like } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeagueTemplate } from '../save/saveTemplate.js';
import { developCoaches, readCoachDevelopment } from './development.js';

const hasLeague = existsSync(DEFAULT_LEAGUE);

describe.skipIf(!hasLeague)('coach development (offseason rating growth)', { timeout: 120_000 }, () => {
  const league = hasLeague ? (JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile) : (undefined as never);
  const saves: SaveHandle[] = [];
  afterAll(() => { for (const s of saves) s.close(); });
  const make = () => { const s = createSaveFromLeagueTemplate(':memory:', league, { name: 'dev', saveSeed: 3, userTeamId: 'LAL' }); saves.push(s); return s; };
  const ratings = (s: SaveHandle, id: string) => s.db.select().from(coach).where(eq(coach.staffId, id)).get()!;

  it('grows young coaches toward potential, holds or declines older ones, within caps', () => {
    const s = make();
    const entries = developCoaches(s, 2026);
    expect(entries.length).toBeGreaterThan(30);
    const keys = ['tacticalOffense', 'tacticalDefense', 'playerDevelopment', 'manManagement'] as const;
    for (const e of entries) for (const k of keys) {
      const d = e.after[k] - e.before[k];
      expect(d).toBeLessThanOrEqual(4);
      if (e.age >= 60) expect(d).toBeLessThanOrEqual(0); else if (e.age > 56) expect(d).toBe(0); else expect(d).toBeGreaterThanOrEqual(0);
    }
    const young = entries.filter(e => e.age <= 40);
    expect(young.some(e => keys.some(k => e.after[k] > e.before[k]))).toBe(true);
    const redick = entries.find(e => e.staffId === 'staff-LAL-HEAD_COACH')!;
    expect(redick.age).toBe(42);
    expect(ratings(s, redick.staffId).tacticalOffense).toBe(redick.after.tacticalOffense);
    expect(s.db.select().from(inboxMessage).where(like(inboxMessage.id, 'coach-development:2026:%')).all()).toHaveLength(1);
  });

  it('is deterministic and records each season once', () => {
    const a = make(), b = make();
    expect(developCoaches(a, 2026)).toEqual(developCoaches(b, 2026));
    const doc = readCoachDevelopment(a);
    expect(developCoaches(a, 2026)).toEqual([]);
    expect(readCoachDevelopment(a)).toEqual(doc);
  });
});

describe.skipIf(!hasLeague)('real head-coach ratings in a new franchise', { timeout: 120_000 }, () => {
  it('seeds curated ratings through createSaveFromLeague, with Redick in the top tier', async () => {
    const { createSaveFromLeague } = await import('../save/newSave.js');
    const s = createSaveFromLeague(':memory:', JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile, { name: 'real', saveSeed: 9, userTeamId: 'BOS' });
    try {
      const rows = s.sqlite.prepare(`SELECT s.team_id t, (c.tactical_offense + c.tactical_defense + c.player_development + c.man_management) / 4.0 avg
        FROM coach c JOIN staff s ON s.id = c.staff_id WHERE s.role = 'HEAD_COACH' AND s.team_id IS NOT NULL ORDER BY avg DESC`).all() as { t: string; avg: number }[];
      expect(rows[0]!.t).toBe('MIA');
      expect(rows.slice(0, 8).map(r => r.t)).toContain('LAL');
      expect(s.sqlite.prepare("SELECT tactical_offense o FROM coach WHERE staff_id = 'staff-LAL-HEAD_COACH'").get()).toEqual({ o: 91 });
    } finally { s.close(); }
  });
});
