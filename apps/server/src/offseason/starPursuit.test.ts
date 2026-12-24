import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { hardCapLine, minSalary, teamSalary } from '@nba/cba';
import { addDays, deriveSeed, Rng, type IsoDate } from '@nba/core';
import { capHold, contract, contractYear, freeAgent, openSaveDb, owner, player, playoffSeries, rosterSlot, saveMeta, season, team, teamSeasonSnapshot, trade, tradeAsset, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as freeAgencyService from './freeAgency.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { advanceOffseason } from './calendar.js';
import {
  cpuBudget, cpuBudgetTiers, CPU_BUDGET_TIERS, cpuOffers, inMinimumPivot, inRejectionCooldown, MAX_ATTEMPTS, ownerBudgets, PROVISIONAL_CPU_BUDGET,
  REJECTION_COOLDOWN_DAYS, RETRY_DAYS, rosterCounts, type BudgetTier,
} from './cpuFreeAgency.js';
import { strengthSeason, teamStrengths } from '../transactions/acceptance.js';
import { SaveReader } from '../save/readModel.js';
import { averageSalary, nextSeasonFinancials } from './financials.js';
import { checkSigning, createOffer, offerContract, renounceTeamHold, renounceTeamHoldDeferred, respondToOffers, teamSigningState, validateOffer, type FaOffer } from './freeAgency.js';
import { askingSalary, buildMarketModel, marketSalary, playerProfiles } from './market.js';
import { offseasonContext } from './options.js';
import { offseasonSettings, recordEvents, writeOffseasonSettings } from './store.js';
import { expiringContracts } from './qualifyingOffers.js';
import { checkOwnerSpendingConstraint } from '../franchise/ownerService.js';
import { rolloverReadiness } from './rollover.js';
import { prepareRollover } from './rosterTrim.js';

const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8'));
const draftDone = (_s: SaveHandle, year: number) => ({ year, complete: true, unresolvedPickIds: [] });
const saves: SaveHandle[] = [];
const date = (s: SaveHandle) => s.db.select().from(saveMeta).get()!.currentDate;
afterEach(() => { for (const s of saves.splice(0)) if (s.sqlite.open) s.close(); });
function fixture(path = ':memory:', seed = 41) {
  const s = createSaveFromLeague(path, league, { name: 'cpu-fa', saveSeed: seed, userTeamId: 'CHI' });
  saves.push(s);
  const meta = s.db.select().from(saveMeta).get()!;
  s.db.update(saveMeta).set({ currentDate: '2027-06-20', settings: { ...meta.settings, cpuTestUnrelated: { keep: true } } }).run();
  s.db.insert(playoffSeries).values({ id: '2026-FINALS', season: 2026, round: 'FINALS', conference: null, highSeedTeamId: 'OKC', lowSeedTeamId: 'BOS', highSeed: 1, lowSeed: 1, bestOf: 7, format: '2-2-1-1-1', gameIds: [], highWins: 4, lowWins: 2, winnerTeamId: 'OKC' }).run();
  s.db.update(season).set({ phase: 'POST_FINALS_PRE_DRAFT' }).where(eq(season.season, 2026)).run();
  // These CPU roster tests are not QO simulations; record explicit synthetic CPU declines rather
  // than inventing terms or starter history to move the calendar.
  const declines = Object.fromEntries(expiringContracts(s, 2026).filter(e => e.qoEligible && e.c.teamId !== 'CHI')
    .map(e => [`2027:${e.c.playerId}`, { playerId: e.c.playerId, teamId: e.c.teamId, contractId: e.c.id,
      season: 2027, tendered: false, decidedBy: 'CPU_TEAM' as const, date: '2027-06-29', reason: 'Synthetic fixture: CPU declined.' }]));
  writeOffseasonSettings(s, off => ({ ...off, qualifyingOffers: { ...off.qualifyingOffers, ...declines } }));
  return s;
}
function to(s: SaveHandle, target: string) {
  while (date(s) < target) expect(advanceOffseason(s, draftDone, 'day').stoppedReason).toBe('COMPLETED');
}
function fundCpuOwners(s: SaveHandle) {
  // These negotiation/replay fixtures promise complete rosters. Historical imported commitments
  // can exceed generated owner policy, so provide explicit funding instead of assuming permission.
  for (const t of s.db.select().from(team).all().filter(t => t.id !== 'CHI')) {
    s.db.update(owner).set({ spendingAuthority: 'NO_LIMIT', budgetTolerance: 1_000_000_000_000 }).where(eq(owner.teamId, t.id)).run();
  }
}

describe('CPU star pursuit', { timeout: 600_000 }, () => {
  it.skip('signs unsigned stars that the roster-fill pass would never consider, and stays deterministic', () => {
    const run = () => {
      const s = fixture(':memory:', 41); to(s, '2027-07-02'); fundCpuOwners(s);
      const reader = new SaveReader(s);
      const unsigned = () => s.db.select().from(freeAgent).where(eq(freeAgent.season, 2027)).all().filter(f => !f.signedContractId && f.type === 'UFA').map(f => f.playerId);
      const ratings = reader.publicRatings(unsigned());
      const stars = unsigned().filter(id => (ratings.get(id)?.overall ?? 0) >= 68);
      to(s, '2027-09-14');
      const still = new Set(unsigned());
      const signed = stars.filter(id => !still.has(id));
      const left = [...still].filter(id => (reader.publicRatings([id]).get(id)?.overall ?? 0) >= 68);
      return { stars: stars.length, signed: signed.sort(), lebronSigned: !left.includes('jamesle01') };
    };
    const a = run();
    expect(a.stars).toBeGreaterThan(0);
    // Without star pursuit 163 of these 221 signed and Tavi Ashvale (91 OVR) stayed unsigned through September 14.
    expect(a.signed.length).toBeGreaterThan(163);
    expect(a.lebronSigned).toBe(true);
    expect(run()).toEqual(a);
  });
});

describe('deferred renounce (star pursuit trial)', { timeout: 600_000 }, () => {
  const logical = (s: SaveHandle) => JSON.stringify(['cap_hold', 'free_agent', 'save_meta'].map(t => s.sqlite.prepare(`select * from "${t}" order by rowid`).all()))
    .replace(/\\"lineageId\\":\\"[^"\\]*\\"/g, '');
  it('writes only the cap hold; recording its event afterwards reproduces renounceTeamHold exactly (partial and all holds)', () => {
    const base = fixture(':memory:', 41); to(base, '2027-07-02');
    const path = join(mkdtempSync(join(tmpdir(), 'renounce-')), 'copy.sqlite');
    writeFileSync(path, base.sqlite.serialize());
    const other = openSaveDb(path); saves.push(other);
    const ctx = offseasonContext(base);
    const holds = base.db.select({ h: capHold, fa: freeAgent }).from(capHold).innerJoin(freeAgent, eq(freeAgent.capHoldId, capHold.id))
      .all().filter(({ h, fa }) => !h.renounced && !fa.signedContractId && h.teamId !== 'CHI' && h.season === ctx.nextSeason);
    const byTeam = new Map<string, typeof holds>(); for (const x of holds) byTeam.set(x.h.teamId, [...(byTeam.get(x.h.teamId) ?? []), x]);
    const team = [...byTeam].find(([, v]) => v.length >= 2)!;
    const [teamId, rows] = team;
    for (const subset of [[rows[0]!], rows.slice(1)]) {      // one hold, then all the team's remaining holds
      const ids = subset.map(x => x.fa.playerId);
      const before = logical(other);
      const events = [];
      other.sqlite.exec('SAVEPOINT t');
      for (const id of ids) { const r = renounceTeamHoldDeferred(other, ctx, teamId, id); expect(r.applied).toBe(true); events.push(r.event!); }
      // The deferred half touched only cap holds: the settings document is untouched.
      expect(JSON.stringify(other.db.select().from(saveMeta).get()!.settings)).toBe(JSON.stringify(base.db.select().from(saveMeta).get()!.settings));
      other.sqlite.exec('ROLLBACK TO t; RELEASE t');   // a failed trial leaves no trace
      expect(logical(other)).toBe(before);
      for (const id of ids) renounceTeamHold(base, ctx, teamId, id);   // reference: the original single call
      other.sqlite.exec('SAVEPOINT t');
      for (const id of ids) renounceTeamHoldDeferred(other, ctx, teamId, id);
      recordEvents(other, events); other.sqlite.exec('RELEASE t');   // a kept trial records the same events, same order
      expect(logical(other)).toBe(logical(base));
      expect(renounceTeamHoldDeferred(other, ctx, teamId, ids[0]!)).toEqual({ applied: false });
    }
    // Same validation errors as the original.
    expect(() => renounceTeamHoldDeferred(other, ctx, 'CHI', rows[0]!.fa.playerId)).toThrow(/NOT_YOUR_HOLD|Only your own/);
    expect(() => renounceTeamHoldDeferred(other, ctx, teamId, 'nobody99')).toThrow(/No cap hold/);
  });
});