import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildLeagueCalendar } from '@nba/cba';
import type { LeagueFile } from '@nba/league-import';
import { game, rosterSlot, saveMeta, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeagueTemplate } from '../save/saveTemplate.js';
import { inspect } from '../transactions/tradeService.js';
import { setMarketTag } from './market.js';
import { warRoomClock, warRoomTick, warRoomView, WAR_ROOM_TICKS } from './warRoom.js';

const deadline = buildLeagueCalendar(2026).keyDates.tradeDeadline;
const CONTENDERS = ['BOS', 'NYK', 'OKC', 'DEN'];
const WEAK = ['WAS', 'UTA', 'BKN', 'POR'];

function setup(seed: number): SaveHandle {
  const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
  const save = createSaveFromLeagueTemplate(':memory:', league, { name: 'war-room', saveSeed: seed, userTeamId: 'CHI' });
  let n = 0;
  for (const h of CONTENDERS) for (const a of WEAK) {
    save.db.insert(game).values({ id: `wr-${n++}`, season: 2026, seasonType: 'REGULAR_SEASON', date: '2026-11-01', homeTeamId: h, awayTeamId: a,
      neutralSite: false, status: 'FINAL', isPlayoffs: false, isCupGame: false, userInvolved: false, homeScore: 110, awayScore: 100 }).run();
  }
  save.db.update(saveMeta).set({ currentDate: deadline }).run();
  for (const s of save.db.select().from(rosterSlot).where(eq(rosterSlot.teamId, 'CHI')).all().filter((x) => x.slotType === 'STANDARD').slice(0, 3)) {
    setMarketTag(save, { kind: 'PLAYER', assetId: s.playerId, status: 'ON_THE_BLOCK' });
  }
  return save;
}

describe.skipIf(!existsSync(DEFAULT_LEAGUE))('P11-2 trade deadline war room', () => {
  it('is closed away from deadline day', () => {
    const save = setup(41);
    try {
      save.db.update(saveMeta).set({ currentDate: '2026-12-01' }).run();
      expect(warRoomView(save)).toMatchObject({ open: false, tick: 0, clock: '12:00 PM' });
      expect(() => warRoomTick(save)).toThrow(/opens on trade deadline day/);
    } finally { save.close(); }
  });

  it('runs 12:00–3:00 PM; only contenders bid, every bid is committable, and replays are identical', () => {
    const run = () => {
      const save = setup(41);
      try {
        const view = warRoomView(save);
        expect(view.open).toBe(true);
        expect(view.contenders).toEqual([...CONTENDERS].sort());
        expect(view.block).toHaveLength(3);
        let last = view;
        for (let i = 0; i < WAR_ROOM_TICKS; i++) last = warRoomTick(save);
        expect(last).toMatchObject({ tick: 12, clock: '3:00 PM', closed: true });
        expect(() => warRoomTick(save)).toThrow(/3:00 PM deadline has passed/);
        for (const b of last.bids) {
          expect(CONTENDERS).toContain(b.teamId);
          expect(inspect(save, b.proposal, { version: false }).preview.committable).toBe(true);
          if (b.sweetened) expect(b.proposal.assets.some((a) => a.kind === 'PICK' && a.from === b.teamId && a.to === 'CHI')).toBe(true);
        }
        return last.bids;
      } finally { save.close(); }
    };
    const a = run();
    expect(a.length).toBeGreaterThan(0);
    expect(run()).toEqual(a);
  }, 300_000);

  it('formats the clock in 15-minute ticks', () => {
    expect([0, 1, 4, 9, 12].map(warRoomClock)).toEqual(['12:00 PM', '12:15 PM', '1:00 PM', '2:15 PM', '3:00 PM']);
  });
});
