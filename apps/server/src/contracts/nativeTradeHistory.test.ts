import { afterEach, describe, expect, it } from 'vitest';
import { cbaEvidence, playerSeasonAdvanced, playerSeasonStats, type SaveHandle } from '@nba/schema';
import type { Trade } from '@nba/cba';
import { like } from 'drizzle-orm';
import { cleanup, track } from '../draft/testFixture.js';
import { acceptanceFixture } from '../transactions/acceptanceFixture.js';
import { commitTrade, inspect } from '../transactions/tradeService.js';
import { extensionClock } from './extensionClock.js';
import { NATIVE_MODEL, NATIVE_PROVENANCE } from './extensionProducerAuthority.js';
import { projectProducerHistoryAt, writeNativeHistoryPairInTransaction } from './extensionHistoryProducer.js';

afterEach(cleanup);
const DAY = '2026-12-20', NOON = extensionClock(DAY).evidenceAsOf;
const proposal: Trade = { teams: ['A', 'B'], assets: [{ kind: 'PLAYER', playerId: 'c', from: 'A', to: 'B' }, { kind: 'PLAYER', playerId: 'b', from: 'B', to: 'A' }] };

/** Fictional one-year contract c-c held by A, with a verified native signing pair recorded today. */
function world(): SaveHandle {
  const s = track(acceptanceFixture());
  s.sqlite.exec("UPDATE contract SET team_id='A' WHERE player_id='c'; UPDATE contract_year SET team_id='A' WHERE contract_id='c-c'; UPDATE roster_slot SET team_id='A' WHERE player_id='c'");
  for (const [id, teamId, bpm] of [['b', 'B', 0], ['c', 'A', 6]] as const) {
    s.db.insert(playerSeasonAdvanced).values({ playerId: id, teamId, season: 2026, seasonType: 'REGULAR_SEASON', dirty: false, computedAt: DAY, bpm }).run();
    s.db.insert(playerSeasonStats).values({ playerId: id, teamId, season: 2026, seasonType: 'REGULAR_SEASON', gp: 20, gs: 20, secondsDs: 600 * 600, pts: 100, fgm: 40, fga: 80, fg3m: 10, fg3a: 30, ftm: 10, fta: 12, orb: 5, drb: 20, ast: 30, stl: 5, blk: 2, tov: 10, pf: 20, plusMinus: 0 }).run();
  }
  const y = { season: 2026, baseSalary: 10e6, capHit: 10e6, taxHit: 10e6, guaranteeType: 'FULL' as const, guaranteeAmount: 10e6, optionType: 'NONE' as const, optionExercised: null, likelyBonus: 0, unlikelyBonus: 0 };
  s.sqlite.transaction(() => writeNativeHistoryPairInTransaction(s, { contractId: 'c-c', event: 'NATIVE_SIGNING', eventId: 'sign-c-c', eventDate: DAY, predecessor: null,
    history: { playerId: 'c', teamId: 'A', originalExecutedOn: '2025-07-10', originalTermSeasons: [2026], latestExtension: null, latestRenegotiation: null, etoExercised: false, optionResolution: { kind: 'NO_OPTION' },
      firstContractTeamId: 'A', firstContractSeason: 2022, movements: [], completionBird: 'NOT_FULL_BIRD', isCurrentUnterminatedContract: true, priorSeasonOpeners: [],
      coverage: { firstSeason: 2022, through: NOON, originalTerm: true, latestExtendedTerm: true, movements: true, renegotiations: true, options: true }, termYears: [y], provenance: { ...NATIVE_PROVENANCE } },
    service: { playerId: 'c', yosAtSigning: 4, yosAtExtensionStart: null, completionBird: 'NOT_FULL_BIRD', firstSeason: 2022, through: NOON, creditPolicyRef: 'fixture native signing', provenance: { ...NATIVE_PROVENANCE } } })).immediate();
  return s;
}

describe('1C5b2 native trade history through the public trade commit', () => {
  it('appends the actual TRADE movement once, leaves untracked counterparts alone and replays as a no-op', () => {
    const s = world();
    expect(projectProducerHistoryAt(s, 'c-c', NOON)).toMatchObject({ status: 'KNOWN', history: { value: { teamId: 'A' } } });
    const command = { proposal, expectedVersion: inspect(s, proposal).preview.version, idempotencyKey: 'move' };
    expect(commitTrade(s, command)).toEqual({ tradeId: 'trade-move', applied: true });
    const p = projectProducerHistoryAt(s, 'c-c', NOON);
    expect(p).toMatchObject({ status: 'KNOWN', model: NATIVE_MODEL, projected: false });
    if (p.status !== 'KNOWN') throw new Error('unreachable');
    expect(p.history.value).toMatchObject({ teamId: 'B', firstContractTeamId: 'A', movements: [{ kind: 'TRADE', fromTeamId: 'A', toTeamId: 'B', at: NOON, season: 2026 }] });
    expect(p.service.value).toMatchObject({ yosAtSigning: 4, firstSeason: 2022 });
    expect(projectProducerHistoryAt(s, 'c-b', NOON)).toEqual({ status: 'NOT_PRODUCER' });
    const rows = () => s.db.select().from(cbaEvidence).where(like(cbaEvidence.id, '%NATIVE_TRADE%')).all();
    expect(rows()).toHaveLength(2);
    expect(commitTrade(s, command).applied).toBe(false);
    expect(rows()).toHaveLength(2);
  });

  it('records nothing for a moved contract whose saved facts no longer match its head, so it reads stale', () => {
    const s = world();
    s.sqlite.exec("UPDATE player SET yos=5 WHERE person_id='c'"); // an unrecorded change after the signing
    commitTrade(s, { proposal, expectedVersion: inspect(s, proposal).preview.version, idempotencyKey: 'stale' });
    expect(s.db.select().from(cbaEvidence).where(like(cbaEvidence.id, '%NATIVE_TRADE%')).all()).toEqual([]);
    expect(projectProducerHistoryAt(s, 'c-c', NOON)).toMatchObject({ status: 'STALE' });
  });
});
