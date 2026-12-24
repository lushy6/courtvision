import { afterEach, describe, expect, it } from 'vitest';
import { contract, contractYear, draftPick, person, player, playerSeasonAdvanced, playerSeasonStats, rosterSlot, saveMeta, team, type SaveHandle } from '@nba/schema';
import { buildLeagueCalendar } from '@nba/cba';
import { eq } from 'drizzle-orm';
import { acceptanceFixture } from '../transactions/acceptanceFixture.js';
import { inspect, commitTrade } from '../transactions/tradeService.js';
import { setMarketTag } from './market.js';
import { findTrades } from './finder.js';
import Fastify from 'fastify';
import { registerTradeMarketRoutes } from './routes.js';

const saves: SaveHandle[] = [];
afterEach(() => { for (const s of saves.splice(0)) s.close(); });
function fixture() {
  const s = acceptanceFixture(); saves.push(s);
  s.sqlite.exec("UPDATE contract SET team_id='A' WHERE player_id='c'; UPDATE contract_year SET team_id='A' WHERE contract_id='c-c'; UPDATE roster_slot SET team_id='A' WHERE player_id='c'");
  for (const [id, teamId, bpm] of [['b', 'B', 0], ['c', 'A', 6]] as const) {
    s.db.insert(playerSeasonAdvanced).values({ playerId: id, teamId, season: 2026, seasonType: 'REGULAR_SEASON', dirty: false, computedAt: '2026-12-20', bpm }).run();
    s.db.insert(playerSeasonStats).values({ playerId: id, teamId, season: 2026, seasonType: 'REGULAR_SEASON', gp: 20, gs: 20, secondsDs: 360000, pts: 100, fgm: 40, fga: 80, fg3m: 10, fg3a: 30, ftm: 10, fta: 12, orb: 5, drb: 20, ast: 30, stl: 5, blk: 2, tov: 10, pf: 20, plusMinus: 0 }).run();
  }
  return s;
}
describe('authoritative trade finder', () => {
  it('finds deadline-day offers after an old short-term contract expires while retaining its payroll charge', () => {
    const s = fixture();
    s.db.update(saveMeta).set({ currentDate: buildLeagueCalendar(2026).keyDates.tradeDeadline }).run();
    const input = { mode: 'SHOP' as const, assets: [{ kind: 'PLAYER' as const, assetId: 'c' }] };
    const baseline = findTrades(s, input);
    expect(baseline.offers.length).toBeGreaterThan(0);
    const original = s.db.select().from(contract).where(eq(contract.playerId, 'c')).get()!;
    const year = s.db.select().from(contractYear).where(eq(contractYear.contractId, original.id)).get()!;
    s.db.insert(contract).values({ ...original, id: 'expired-short', teamId: 'B', type: 'HARDSHIP_TEN_DAY',
      signedDate: '2027-01-01', termEnd: '2027-01-10', terminatedDate: null }).run();
    s.db.insert(contractYear).values({ ...year, id: 'expired-short-year', contractId: 'expired-short', teamId: 'B',
      baseSalary: 100_000, capHit: 100_000, taxHit: 100_000, guaranteeAmount: 100_000 }).run();
    const before = s.sqlite.serialize();
    const result = findTrades(s, input);
    expect(result.offers.length, JSON.stringify(result.rejections)).toBeGreaterThan(0);
    expect(result.offers[0]!.preview.blockers.some(b => b.code === 'AMBIGUOUS_CONTRACT')).toBe(false);
    expect(result.offers[0]!.preview.validation.teams.B!.preSalary).toBe(baseline.offers[0]!.preview.validation.teams.B!.preSalary + 100_000);
    expect(s.sqlite.serialize()).toEqual(before);
  });
  it('serves authoritative finder results through the API without writes', async () => {
    const s = fixture(); const app = Fastify(); registerTradeMarketRoutes(app, s);
    const before = s.sqlite.serialize();
    try {
      const response = await app.inject({ method: 'POST', url: '/api/trades/finder', payload: { mode: 'TARGET', assets: [{ kind: 'PLAYER', assetId: 'b' }] } });
      expect(response.statusCode).toBe(200); expect(response.json().offers.length).toBeGreaterThan(0);
      expect(response.json().assetDetails).toMatchObject({ 'PLAYER:b': { label: 'b Player', player: { position: 'PG', salary: 10_000_000 } } });
      expect((await app.inject({ method: 'POST', url: '/api/trades/finder', payload: { assets: [] } })).statusCode).toBe(400);
      expect(s.sqlite.serialize()).toEqual(before);
    } finally { await app.close(); }
  });
  it.each(['SHOP', 'TARGET'] as const)('returns only ordinary committable proposals for %s without writes or RNG changes', mode => {
    const s = fixture(); const before = s.sqlite.serialize();
    const input = { mode, assets: [{ kind: 'PLAYER', assetId: mode === 'SHOP' ? 'c' : 'b' }] };
    const result = findTrades(s, input);
    expect(result.offers.length).toBeGreaterThan(0);
    for (const offer of result.offers) {
      expect(offer.preview.committable).toBe(true);
      expect(offer.preview).toEqual(inspect(s, offer.proposal).preview);
      expect(offer.preview.acceptance?.accepted).toBe(true);
    }
    expect(findTrades(s, input)).toEqual(result); expect(s.sqlite.serialize()).toEqual(before);
    const offer = result.offers[0]!;
    const cmd = { proposal: offer.proposal, expectedVersion: offer.preview.version, idempotencyKey: 'finder-review' };
    expect(commitTrade(s, cmd)).toMatchObject({ applied: true });
    expect(commitTrade(s, cmd)).toMatchObject({ applied: false });
  });
  it('filters untouchables out of generated compensation and rejects stale ownership', () => {
    const s = fixture();
    setMarketTag(s, { kind: 'PLAYER', assetId: 'c', status: 'UNTOUCHABLE' });
    expect(findTrades(s, { mode: 'TARGET', assets: [{ kind: 'PLAYER', assetId: 'b' }] }).offers).toEqual([]);
    expect(() => findTrades(s, { mode: 'SHOP', assets: [{ kind: 'PLAYER', assetId: 'c' }] })).toThrow(expect.objectContaining({ code: 'FINDER_UNTOUCHABLE' }));
    expect(() => findTrades(s, { mode: 'SHOP', assets: [{ kind: 'PLAYER', assetId: 'b' }] })).toThrow(expect.objectContaining({ code: 'FINDER_ASSET_NOT_OWNED' }));
  });
  it('returns no proposals when saved valuation evidence is missing', () => {
    const s = fixture(); s.db.delete(playerSeasonAdvanced).run();
    const result = findTrades(s, { mode: 'SHOP', assets: [{ kind: 'PLAYER', assetId: 'c' }] });
    expect(result.offers).toEqual([]);
    expect(result.rejections).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'COUNTERPARTY_ACCEPTANCE_UNAVAILABLE', count: expect.any(Number) })]));
  });
  it('checks a later franchise before the first few franchises can exhaust the search budget', () => {
    const s = fixture();
    for (let i = 0; i < 7; i++) {
      const id = `A${i}`;
      s.db.insert(team).values({ id, abbrev: id, city: id, name: id, conference: 'EAST', division: 'ATLANTIC', baeUsedSeasons: [], designatedPlayerSlotsUsed: 0 }).run();
      s.db.insert(draftPick).values(Array.from({ length: 10 }, (_, n) => ({ id: `${id}-${n}`, draftYear: 2027 + n % 7, round: 2, originalOwnerId: id, currentOwnerId: id, frozenPermanent: false, penaltyMoveToEnd: false, extinguished: false }))).run();
    }
    const result = findTrades(s, { mode: 'SHOP', assets: [{ kind: 'PLAYER', assetId: 'c' }] });
    expect(result.inspected).toBeLessThanOrEqual(120);
    expect(result.teamsChecked).toBe(8);
    expect(result.offers.some(o => o.partnerId === 'B')).toBe(true);
  });
  it('reports when every inspected deal leaves the managed team over its standard roster limit', () => {
    const s = fixture();
    const terms = s.db.select().from(contract).where(eq(contract.id, 'c-c')).get()!;
    const salary = s.db.select().from(contractYear).where(eq(contractYear.contractId, terms.id)).get()!;
    const bio = s.db.select().from(player).where(eq(player.personId, 'c')).get()!;
    const slot = s.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, 'c')).get()!;
    const addPlayer = (id: string, teamId: string) => {
      s.db.insert(person).values({ id, firstName: id, lastName: 'Player', nationality: ['USA'], kind: 'PLAYER' }).run();
      s.db.insert(player).values({ ...bio, personId: id }).run();
      s.db.insert(contract).values({ ...terms, id: `contract-${id}`, playerId: id, teamId }).run();
      s.db.insert(contractYear).values({ ...salary, id: `salary-${id}`, contractId: `contract-${id}`, teamId, baseSalary: 1_000_000, capHit: 1_000_000, taxHit: 1_000_000, guaranteeAmount: 1_000_000 }).run();
      s.db.insert(rosterSlot).values({ ...slot, id: `slot-${id}`, playerId: id, teamId }).run();
    };
    for (let i = 0; i < 15; i++) addPlayer(`extra-${i}`, 'A');
    const result = findTrades(s, { mode: 'SHOP', assets: [{ kind: 'PLAYER', assetId: 'c' }] });
    expect(result).toMatchObject({ inspected: 1, teamsChecked: 1, offers: [], rosterBlocked: true, rosterCapacityBlocked: true });
    const target = { mode: 'TARGET', assets: [{ kind: 'PLAYER', assetId: 'b' }] };
    // Give B exactly 15 standard contracts while keeping A at 16. A two-for-one now overfills B.
    for (let i = 0; i < 14; i++) addPlayer(`rival-${i}`, 'B');
    const before = s.sqlite.serialize();
    expect(findTrades(s, target)).toMatchObject({ offers: [], teamsChecked: 1, rosterCapacityBlocked: true });
    expect(s.sqlite.serialize()).toEqual(before);
    s.sqlite.exec("UPDATE contract SET team_id='C' WHERE player_id='extra-0'; UPDATE contract_year SET team_id='C' WHERE contract_id='contract-extra-0'; UPDATE roster_slot SET team_id='C' WHERE player_id='extra-0'");
    const reopened = findTrades(s, target);
    expect(reopened.offers[0]?.preview.committable).toBe(true);
    expect(reopened.rosterCapacityBlocked).toBeUndefined();
  });
  it('bounds input and refuses duplicate or malformed assets', () => {
    const s = fixture();
    for (const input of [null, {}, { mode: 'TARGET', assets: [] }, { mode: 'SHOP', assets: Array(9).fill({ kind: 'PLAYER', assetId: 'c' }) }, { mode: 'SHOP', assets: [{ kind: 'CASH', assetId: 'x' }] }])
      expect(() => findTrades(s, input)).toThrow(expect.objectContaining({ code: 'INVALID_FINDER' }));
  });
});
