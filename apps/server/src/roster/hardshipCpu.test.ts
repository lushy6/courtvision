import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { contract, game, inboxMessage, injury, player, rosterSlot, saveMeta, transactionLedger, type SaveHandle } from '@nba/schema';
import { and, eq, or } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { advance, ensureSchedule } from '../season/loop.js';
import { cpuHardshipSignings } from './hardshipCpu.js';
import { releaseBenchPlayers } from './hardshipTestFixtures.js';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const today = (s: SaveHandle) => s.db.select().from(saveMeta).get()!.currentDate;
const finals = (s: SaveHandle, t: string) => s.db.select().from(game).where(and(or(eq(game.homeTeamId, t), eq(game.awayTeamId, t)), eq(game.status, 'FINAL'))).all().length;
const hardship = (s: SaveHandle, t: string) => s.db.select().from(contract).where(and(eq(contract.teamId, t), eq(contract.type, 'HARDSHIP_TEN_DAY'))).all();

describe.skipIf(!existsSync(DEFAULT_LEAGUE))('CPU hardship policy', { timeout: 600_000 }, () => {
  it('fills a qualifying shortage once per day through the shared gates, ignores an ineligible team, and never duplicates', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-hardship-cpu-')); dirs.push(dir);
    const s: SaveHandle = createSaveFromLeague(join(dir, 'c.sqlite'), JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')), { name: 'C', saveSeed: 9, userTeamId: 'BOS' });
    ensureSchedule(s);
    const hurt = (teamId: string, n: number) => {
      const ids = s.db.select().from(rosterSlot).where(and(eq(rosterSlot.teamId, teamId), eq(rosterSlot.slotType, 'STANDARD'))).all().map((r) => r.playerId).slice(-n);
      for (const id of ids) {
        s.db.insert(injury).values({ id: `inj-c-${id}`, playerId: id, class: 'MODERATE', bodyPart: 'Knee', gameId: null, dateOccurred: today(s), expectedReturn: '2099-01-01', actualReturn: null, permanentEffects: null, earlyReturnOverride: false }).run();
        s.db.update(player).set({ injuryStatus: 'Out (knee)' }).where(eq(player.personId, id)).run();
      }
    };
    releaseBenchPlayers(s, ['UTA', 'WAS'], 2, today(s)); // rated free agents (imported pool has only unrated stubs)
    hurt('NYK', 5); // shortage: 10 healthy standard players, two grants once the absences are receipted
    hurt('LAL', 3); // three out: never eligible
    for (let guard = 0; finals(s, 'NYK') < 3 && guard < 20; guard++) advance(s, 'day');
    advance(s, 'day'); // the policy runs at the start of the next processed day
    const nyk = hardship(s, 'NYK');
    expect(nyk.length).toBeGreaterThanOrEqual(1);
    expect(nyk.length).toBeLessThanOrEqual(2);
    expect(hardship(s, 'LAL')).toHaveLength(0);
    // One signing per team per day; a replayed day signs nothing new and writes no extra ledger rows.
    expect(new Set(nyk.map((k) => k.signedDate)).size).toBe(nyk.length);
    const ledger = () => s.db.select().from(transactionLedger).where(and(eq(transactionLedger.type, 'HARDSHIP_SIGN'), eq(transactionLedger.teamId, 'NYK'))).all().length;
    const before = ledger();
    s.sqlite.transaction(() => cpuHardshipSignings(s, nyk[nyk.length - 1]!.signedDate))();
    expect(hardship(s, 'NYK')).toHaveLength(nyk.length);
    expect(ledger()).toBe(before);
    // CPU signings never alert the user's inbox.
    expect(s.db.select().from(inboxMessage).all().filter((m) => m.id.startsWith('hardship-eligible-NYK'))).toHaveLength(0);
    s.close();
  });
});
