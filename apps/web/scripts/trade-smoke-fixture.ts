/** Synthetic in-memory host for trade-smoke.py only. Never opens a user save or dataset. */
import Fastify from 'fastify';
import { contract, contractYear, draftPick, leagueFinancials, openSaveDb, person, player, playerSeasonAdvanced, playerSeasonStats, playerPhysical, rosterSlot, saveMeta, season, team } from '@nba/schema';
import { financialsRowFor } from '../../server/src/draft/testFixture.js';
import { SaveReader } from '../../server/src/save/readModel.js';
import { registerTradeRoutes } from '../../server/src/transactions/routes.js';

const save = openSaveDb(':memory:');
for (const id of ['A', 'B']) save.db.insert(team).values({ id, abbrev: id, city: id === 'A' ? 'Alpha City' : 'Beta City', name: 'Club', conference: 'EAST', division: 'ATLANTIC', baeUsedSeasons: [], designatedPlayerSlotsUsed: 0 }).run();
save.db.insert(saveMeta).values({ id: 'save', name: 'Synthetic trade smoke', saveSeed: 41, engineVersion: 'test', schemaVersion: 1, currentDate: '2026-12-20', dayIndex: 80, userTeamId: 'A', createdAt: '2026-10-01', settings: {} }).run();
save.db.insert(season).values({ season: 2026, phase: 'REGULAR_SEASON_PRE_DEADLINE' }).run();
save.db.insert(leagueFinancials).values(financialsRowFor(2026, [])).run();
save.db.insert(draftPick).values({ id: '2028-2-A', draftYear: 2028, round: 2, originalOwnerId: 'A', currentOwnerId: 'A', frozenPermanent: false, penaltyMoveToEnd: false, extinguished: false }).run();
for (const [id, teamId, salary, firstName] of [['a', 'A', 10e6, 'Alpha'], ['g', 'A', 10e6, 'Gamma'], ['b', 'B', 10e6, 'Beta'], ['aa', 'A', 160e6, 'Alpha Reserve'], ['bb', 'B', 170e6, 'Beta Reserve']] as const) {
  save.db.insert(person).values({ id, firstName, lastName: 'Player', nationality: ['USA'], kind: 'PLAYER' }).run();
  save.db.insert(player).values({ personId: id, positions: ['PG'], yos: 4, noTradeClause: id === 'a', injuryStatus: 'HEALTHY' }).run();
  save.db.insert(playerPhysical).values({ playerId: id, heightIn: 78, weightLb: 220, lateGrowthFlag: false }).run();
  save.db.insert(contract).values({ id: `c-${id}`, playerId: id, teamId, type: 'STANDARD', mechanism: 'CAP_ROOM', signedDate: '2025-07-10', startSeason: 2026, tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false }).run();
  save.db.insert(contractYear).values({ id: `y-${id}`, contractId: `c-${id}`, teamId, season: 2026, baseSalary: salary, capHit: salary, taxHit: salary, guaranteeType: 'FULL', guaranteeAmount: salary, optionType: 'NONE', likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false }).run();
  save.db.insert(rosterSlot).values({ id: `slot-${id}`, playerId: id, teamId, slotType: 'STANDARD', since: '2025-07-10', twoWayActiveGames: 0, isInactive: false }).run();
}
const app = Fastify();
const reader = new SaveReader(save);
app.get('/api/league', () => reader.league());
app.get('/api/teams', () => reader.teams());
app.get<{ Params: { id: string } }>('/api/teams/:id/roster', req => reader.roster(req.params.id));
app.get<{ Params: { id: string } }>('/api/teams/:id/picks', req => reader.picks(req.params.id));
// Transport-only UI fault injection. This never authorizes or executes a trade.
let transportPreview = false;
let failCommit = false;
const commitRequests: unknown[] = [];
app.post('/api/test/transport-preview', () => { transportPreview = true; return { ok: true }; });
// Adds explicit synthetic public evidence, then uses the unmodified production gate and commit.
app.post('/api/test/trusted-evidence', () => {
  transportPreview = false;
  for (const [id, teamId, bpm] of [['g','A',6], ['b','B',0]] as const) {
    save.db.insert(playerSeasonAdvanced).values({ playerId:id, teamId, season:2026, seasonType:'REGULAR_SEASON', dirty:false, computedAt:'2026-12-20', bpm }).run();
    save.db.insert(playerSeasonStats).values({ playerId:id, teamId, season:2026, seasonType:'REGULAR_SEASON', gp:20, gs:20, secondsDs:600*600,
      pts:100, fgm:40, fga:80, fg3m:10, fg3a:30, ftm:10, fta:12, orb:5, drb:20, ast:30, stl:5, blk:2, tov:10, pf:20, plusMinus:0 }).run();
  }
  return {ok:true};
});
app.post('/api/test/fail-commit', () => { failCommit = true; return { ok: true }; });
app.get('/api/test/requests', () => commitRequests);
app.addHook('onSend', async (req, _reply, payload) => {
  if (transportPreview && req.url === '/api/trades/validate' && typeof payload === 'string') {
    const preview = JSON.parse(payload);
    return JSON.stringify({ ...preview, committable: true, blockers: [] });
  }
  return payload;
});
app.addHook('preHandler', async (req, reply) => {
  if (req.url === '/api/trades/commit') {
    commitRequests.push(req.body);
    if (failCommit) { failCommit = false; return reply.code(503).send({ message: 'Synthetic uncertain response; no trade executed.' }); }
  }
});
registerTradeRoutes(app, save);
app.addHook('onClose', () => save.close());
await app.listen({ host: '127.0.0.1', port: Number(process.env.TRADE_SMOKE_PORT ?? 4017) });
