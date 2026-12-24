import { readFileSync } from 'node:fs';
import { capHold, freeAgent, playoffSeries, saveMeta, season, team, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { advanceOffseason } from './calendar.js';
import { renounceTeamHoldDeferred, teamSigningState } from './freeAgency.js';
import { offseasonContext } from './options.js';
import { signingStateMemo } from './signingStateMemo.js';
import { expiringContracts } from './qualifyingOffers.js';
import { writeOffseasonSettings } from './store.js';

const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8'));
const draftDone = (_s: SaveHandle, year: number) => ({ year, complete: true, unresolvedPickIds: [] });
const saves: SaveHandle[] = [];
afterEach(() => { for (const s of saves.splice(0)) if (s.sqlite.open) s.close(); });

function fixtureAtJuly2(): SaveHandle {
  const s = createSaveFromLeague(':memory:', league, { name: 'ssm', saveSeed: 41, userTeamId: 'CHI' });
  saves.push(s);
  const meta = s.db.select().from(saveMeta).get()!;
  s.db.update(saveMeta).set({ currentDate: '2027-06-20', settings: { ...meta.settings } }).run();
  s.db.insert(playoffSeries).values({ id: '2026-FINALS', season: 2026, round: 'FINALS', conference: null, highSeedTeamId: 'OKC', lowSeedTeamId: 'BOS', highSeed: 1, lowSeed: 1, bestOf: 7, format: '2-2-1-1-1', gameIds: [], highWins: 4, lowWins: 2, winnerTeamId: 'OKC' }).run();
  s.db.update(season).set({ phase: 'POST_FINALS_PRE_DRAFT' }).where(eq(season.season, 2026)).run();
  const declines = Object.fromEntries(expiringContracts(s, 2026).filter(e => e.qoEligible && e.c.teamId !== 'CHI')
    .map(e => [`2027:${e.c.playerId}`, { playerId: e.c.playerId, teamId: e.c.teamId, contractId: e.c.id,
      season: 2027, tendered: false, decidedBy: 'CPU_TEAM' as const, date: '2027-06-29', reason: 'Synthetic fixture: CPU declined.' }]));
  writeOffseasonSettings(s, off => ({ ...off, qualifyingOffers: { ...off.qualifyingOffers, ...declines } }));
  while (s.db.select().from(saveMeta).get()!.currentDate < '2027-07-02') expect(advanceOffseason(s, draftDone, 'day').stoppedReason).toBe('COMPLETED');
  return s;
}

describe('signingStateMemo', { timeout: 300_000 }, () => {
  it('equals an unmemoized read, reuses it without writes, refreshes after a write, and survives a rolled-back trial', () => {
    const s = fixtureAtJuly2();
    const ctx = offseasonContext(s);
    const teams = s.db.select().from(team).all().map(t => t.id).filter(id => id !== 'CHI');
    const memo = signingStateMemo(s, ctx.season);
    const fresh = (id: string) => JSON.parse(JSON.stringify(teamSigningState(s, id, ctx.season)));
    const memoed = (id: string) => JSON.parse(JSON.stringify(memo.state(id)));

    for (const id of teams) expect(memoed(id)).toEqual(fresh(id));
    expect(memo.state(teams[0]!)).toBe(memo.state(teams[0]!));             // no write: the same shared entry

    // A write (a kept renounce) invalidates every entry; the memo then equals a fresh read again.
    const hold = s.db.select({ h: capHold, fa: freeAgent }).from(capHold).innerJoin(freeAgent, eq(freeAgent.capHoldId, capHold.id)).all()
      .find(({ h, fa }) => !h.renounced && !fa.signedContractId && h.teamId !== 'CHI' && h.season === ctx.nextSeason)!;
    const before = memo.state(hold.h.teamId);
    renounceTeamHoldDeferred(s, ctx, hold.h.teamId, hold.fa.playerId);
    expect(memo.state(hold.h.teamId)).not.toBe(before);
    for (const id of teams) expect(memoed(id)).toEqual(fresh(id));

    // Rolled-back trial: state read inside it must not leak out; state read before it is valid again.
    const pre = memo.state(teams[1]!);
    const preSnapshot = fresh(teams[1]!);
    const holds2 = s.db.select({ h: capHold, fa: freeAgent }).from(capHold).innerJoin(freeAgent, eq(freeAgent.capHoldId, capHold.id)).all()
      .filter(({ h, fa }) => !h.renounced && !fa.signedContractId && h.teamId !== 'CHI' && h.season === ctx.nextSeason);
    const victim = holds2[0]!;
    const rollback = memo.beginTrial();
    s.sqlite.exec('SAVEPOINT t');
    renounceTeamHoldDeferred(s, ctx, victim.h.teamId, victim.fa.playerId);
    const inside = JSON.parse(JSON.stringify(memo.state(victim.h.teamId)));
    expect(inside).toEqual(fresh(victim.h.teamId));
    s.sqlite.exec('ROLLBACK TO t; RELEASE t');
    rollback();
    if (victim.h.teamId !== teams[1]) expect(memo.state(teams[1]!)).toBe(pre);   // pre-trial entry is valid again (reused, not recomputed)
    expect(memoed(teams[1]!)).toEqual(preSnapshot);

    // A later kept write may bring the connection back to the version an in-trial entry was computed at: it must not be reused
    // (the victim team's in-trial entry is deliberately not read between the rollback and this write).
    const other = holds2.find(x => x.h.teamId !== victim.h.teamId)!;
    renounceTeamHoldDeferred(s, ctx, other.h.teamId, other.fa.playerId);
    for (const id of teams) expect(memoed(id)).toEqual(fresh(id));
    expect(memoed(victim.h.teamId)).not.toEqual(inside);

    // Entries are frozen: a caller mutating a shared state fails loudly.
    expect(() => { (memo.state(teams[2]!) as unknown as { books: { capHolds: unknown[] } }).books.capHolds.push(1); }).toThrow();
  });
});
