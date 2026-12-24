import { contract, contractYear, leagueFinancials, openSaveDb, person, player, rosterSlot, saveMeta, season, team } from '@nba/schema';
import type { Trade } from '@nba/cba';
import { financialsRowFor } from '../draft/testFixture.js';
export function acceptanceFixture() {
  const s = openSaveDb(':memory:');
  for (const id of ['A', 'B', 'C']) s.db.insert(team).values({ id, abbrev: id, city: id, name: id, conference: 'EAST', division: 'ATLANTIC', baeUsedSeasons: [], designatedPlayerSlotsUsed: 0 }).run();
  s.db.insert(saveMeta).values({ id: 'save', name: 'Acceptance gate test', saveSeed: 41, engineVersion: 'test', schemaVersion: 1, currentDate: '2026-12-20', dayIndex: 80, userTeamId: 'A', createdAt: '2026-10-01', settings: { accepted: true, aiAcceptance: { accepted: true } } }).run();
  s.db.insert(season).values({ season: 2026, phase: 'REGULAR_SEASON_PRE_DEADLINE' }).run();
  s.db.insert(leagueFinancials).values(financialsRowFor(2026, [])).run();
  for (const [id, owner] of [['b', 'B'], ['c', 'C']] as const) {
    s.db.insert(person).values({ id, firstName: id, lastName: 'Player', nationality: ['USA'], kind: 'PLAYER' }).run();
    s.db.insert(player).values({ personId: id, positions: ['PG'], yos: 4, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
    s.db.insert(contract).values({ id: `c-${id}`, playerId: id, teamId: owner, type: 'STANDARD', mechanism: 'CAP_ROOM', signedDate: '2025-07-10', startSeason: 2026, tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false }).run();
    s.db.insert(contractYear).values({ id: `y-${id}`, contractId: `c-${id}`, teamId: owner, season: 2026, baseSalary: 10e6, capHit: 10e6, taxHit: 10e6, guaranteeType: 'FULL', guaranteeAmount: 10e6, optionType: 'NONE', likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false }).run();
    s.db.insert(rosterSlot).values({ id: `slot-${id}`, playerId: id, teamId: owner, slotType: 'STANDARD', since: '2025-07-10', twoWayActiveGames: 0, isInactive: false }).run();
  }
  return s;
}
export const acceptanceProposals: { name: string; proposal: Trade }[] = [
  { name: 'three-team $1 token plus B/C player swap', proposal: { teams: ['A', 'B', 'C'], assets: [{ kind: 'CASH', amount: 1, from: 'A', to: 'B' }, { kind: 'PLAYER', playerId: 'b', from: 'B', to: 'C' }, { kind: 'PLAYER', playerId: 'c', from: 'C', to: 'B' }] } },
  { name: 'take the AI player for nothing', proposal: { teams: ['A', 'B'], assets: [{ kind: 'PLAYER', playerId: 'b', from: 'B', to: 'A' }] } },
  { name: 'ordinary two-team cash proposal', proposal: { teams: ['A', 'B'], assets: [{ kind: 'CASH', amount: 1, from: 'A', to: 'B' }] } },
];
