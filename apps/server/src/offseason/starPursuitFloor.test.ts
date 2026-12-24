import { readFileSync } from 'node:fs';
import { hardCapLine, minSalary, teamSalary } from '@nba/cba';
import { contract, deadMoney, playoffSeries, saveMeta, season, team, type SaveHandle } from '@nba/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { advanceOffseason } from './calendar.js';
import { rosterCounts } from './cpuFreeAgency.js';
import { nextSeasonFinancials } from './financials.js';
import { teamSigningState } from './freeAgency.js';
import { expiringContracts } from './qualifyingOffers.js';
import { writeOffseasonSettings } from './store.js';

const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8'));
const draftDone = (_s: SaveHandle, year: number) => ({ year, complete: true, unresolvedPickIds: [] });
const saves: SaveHandle[] = [];
afterEach(() => { for (const s of saves.splice(0)) if (s.sqlite.open) s.close(); });

const date = (s: SaveHandle) => s.db.select().from(saveMeta).get()!.currentDate;

/**
 * Regression for the ten-season soak failure (seed 41, S2027): a star signing through the NT mid-level exception triggered
 * MIA's APRON1 hard cap and left 4.38M under it, which cannot hold the three one-year minimums still needed to reach 14
 * standard contracts, so the rollover fill refused every candidate (HARD_CAP_RESERVE) and the 2027 season started with 11.
 * Here every CPU team's payroll is pushed to just under the first-apron line (the soak situation) at the start of free agency.
 */
describe('star pursuit keeps the hard-cap room the mandatory roster needs', { timeout: 600_000 }, () => {
  it('no CPU team is left unable to fill to 14 standard contracts under a hard cap its star signing triggered', () => {
    const s = createSaveFromLeague(':memory:', league, { name: 'spf', saveSeed: 41, userTeamId: 'CHI' });
    saves.push(s);
    const meta = s.db.select().from(saveMeta).get()!;
    s.db.update(saveMeta).set({ currentDate: '2027-06-20', settings: { ...meta.settings } }).run();
    s.db.insert(playoffSeries).values({ id: '2026-FINALS', season: 2026, round: 'FINALS', conference: null, highSeedTeamId: 'OKC', lowSeedTeamId: 'BOS', highSeed: 1, lowSeed: 1, bestOf: 7, format: '2-2-1-1-1', gameIds: [], highWins: 4, lowWins: 2, winnerTeamId: 'OKC' }).run();
    s.db.update(season).set({ phase: 'POST_FINALS_PRE_DRAFT' }).where(eq(season.season, 2026)).run();
    const declines = Object.fromEntries(expiringContracts(s, 2026).filter(e => e.qoEligible && e.c.teamId !== 'CHI')
      .map(e => [`2027:${e.c.playerId}`, { playerId: e.c.playerId, teamId: e.c.teamId, contractId: e.c.id,
        season: 2027, tendered: false, decidedBy: 'CPU_TEAM' as const, date: '2027-06-29', reason: 'Synthetic fixture: CPU declined.' }]));
    writeOffseasonSettings(s, off => ({ ...off, qualifyingOffers: { ...off.qualifyingOffers, ...declines } }));
    while (date(s) < '2027-07-02') expect(advanceOffseason(s, draftDone, 'day').stoppedReason).toBe('COMPLETED');

    const nsf = nextSeasonFinancials(s, 2027)!;
    const lf = nsf.lf;
    const line = hardCapLine('APRON1', lf);
    const salaryOf = (id: string) => teamSalary({ ...teamSigningState(s, id, 2026).books, capHolds: [] }, 2027, lf, { offseason: false });
    const cpu = s.db.select().from(team).all().map(t => t.id).filter(id => id !== 'CHI');
    // Push each CPU team so that an NT mid-level signing would leave 4.4M under the first-apron line, with 2027 dead money (booked like waived salary).
    for (const id of cpu) {
      const delta = (line - lf.ntMLE - 4_400_000) - salaryOf(id);
      if (delta <= 0) continue;
      const top = s.db.select({ c: contract }).from(contract).where(and(eq(contract.teamId, id), isNull(contract.terminatedDate))).get()!.c;
      s.db.insert(deadMoney).values({ id: `dm-spf-${id}`, teamId: id, playerId: top.playerId, contractId: null, season: 2027, amount: Math.round(delta), isStretched: false, source: 'WAIVE', setOffApplied: 0 }).run();
    }

    const unreachable: string[] = [];
    const capped = new Set<string>();
    while (date(s) < '2027-08-10') {
      expect(advanceOffseason(s, draftDone, 'day').stoppedReason).toBe('COMPLETED');
      for (const id of cpu) {
        const st = teamSigningState(s, id, 2026);
        if (st.hardCap === 'NONE') continue;
        capped.add(id);
        const std = rosterCounts(s, 2027).get(id)?.standard ?? 0;
        const need = Math.max(0, 14 - std) * minSalary(0, lf);
        if (salaryOf(id) + need > hardCapLine(st.hardCap, lf)) unreachable.push(`${date(s)} ${id} std=${std} hardCap=${st.hardCap} salary=${Math.round(salaryOf(id))} line=${Math.round(hardCapLine(st.hardCap, lf))}`);
      }
    }
    expect([...new Set(unreachable.map(u => u.split(' ').slice(1, 2).join()))], unreachable.slice(0, 6).join(' | ')).toEqual([]);
  });
});
