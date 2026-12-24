import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { contract, contractYear, playoffSeries, saveMeta, season, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { ensureCapProjection } from './financials.js';
import { offseasonContext } from './options.js';
import { expiringContracts, qoAmountOffer } from './qualifyingOffers.js';
import { writeOffseasonSettings } from './store.js';

/**
 * The restricted-free-agency season fixture shared by `rfaSeason.seed{41,7,42}.test.ts` and the offseason probe CLI
 * (`cli/offseasonProbe.ts`), so the test and the recorded replay hashes run the same save.
 *
 * Every CPU team's QO-eligible expiring contract is given supported saved STANDARD evidence (a
 * synthetic fixture, not imported history), so CPU front offices tender on their seeded policy
 * and the season exercises QO acceptance, CPU offer sheets (cap room or NT-MLE) and CPU matching on
 * the real imported books, with no synthetic room. The
 * user's (CHI) undecided players lapse at the deadline, so no user decision stops the calendar.
 */
let league: unknown;
export function rfaSeasonFixture(seed: number, file = ':memory:'): SaveHandle {
  league ??= JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8'));
  const s = createSaveFromLeague(file, league as Parameters<typeof createSaveFromLeague>[1], { name: 'rfa-season', saveSeed: seed, userTeamId: 'CHI' });
  s.db.update(saveMeta).set({ currentDate: '2027-06-20' }).run();
  s.db.insert(playoffSeries).values({ id: '2026-FINALS', season: 2026, round: 'FINALS', conference: null, highSeedTeamId: 'OKC', lowSeedTeamId: 'BOS', highSeed: 1, lowSeed: 1, bestOf: 7, format: '2-2-1-1-1', gameIds: [], highWins: 4, lowWins: 2, winnerTeamId: 'OKC' }).run();
  s.db.update(season).set({ phase: 'POST_FINALS_PRE_DRAFT' }).where(eq(season.season, 2026)).run();
  for (const e of expiringContracts(s, 2026).filter(x => x.qoEligible && x.c.teamId !== 'CHI')) {
    s.db.update(contract).set({ type: 'STANDARD', signedDate: '2023-06-30', dataQuality: { signedDate: 'REAL' } }).where(eq(contract.id, e.c.id)).run();
    s.db.update(contractYear).set({ likelyBonus: 0, unlikelyBonus: 0 }).where(eq(contractYear.id, e.y.id)).run();
  }
  ensureCapProjection(s, offseasonContext(s));
  // Where exact QO terms still cannot be stated (e.g. the starter criteria need history the save
  // lacks), record an explicit synthetic CPU decline instead of inventing evidence.
  const declines = Object.fromEntries(expiringContracts(s, 2026).filter(e => e.qoEligible && e.c.teamId !== 'CHI' && !qoAmountOffer(s, e, 2027).offer)
    .map(e => [`2027:${e.c.playerId}`, { playerId: e.c.playerId, teamId: e.c.teamId, contractId: e.c.id,
      season: 2027, tendered: false, decidedBy: 'CPU_TEAM' as const, date: '2027-06-29', reason: 'Synthetic fixture: exact QO terms unavailable; CPU declined.' }]));
  writeOffseasonSettings(s, off => ({ ...off, qualifyingOffers: { ...off.qualifyingOffers, ...declines } }));
  return s;
}

/** Per-table and overall sha256 over every row of every table (rows sorted), for replay comparison. */
export function saveStateHash(s: SaveHandle): { hash: string; tables: Record<string, { rows: number; hash: string }> } {
  const names = s.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").pluck().all() as string[];
  const all = createHash('sha256');
  const tables: Record<string, { rows: number; hash: string }> = {};
  for (const t of names) {
    const rows = (s.sqlite.prepare(`SELECT * FROM "${t}"`).all() as unknown[]).map(r => JSON.stringify(r)).sort();
    const hash = createHash('sha256').update(rows.join('\n')).digest('hex').slice(0, 16);
    tables[t] = { rows: rows.length, hash };
    all.update(`${t}:${hash}\n`);
  }
  return { hash: all.digest('hex'), tables };
}
