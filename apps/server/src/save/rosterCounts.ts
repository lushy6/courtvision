import { contract, contractYear, type SaveHandle } from '@nba/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { readAcceptedCommitments } from './extensionCommitments.js';
import { declinedContractsBy } from './liveContractYears.js';
import { savedMetaColumns } from './settingsMemo.js';

/** Per-team occupied player places, including accepted obligations not yet materialized (U4). */
export function readRosterCounts(save: SaveHandle, season: number) {
  const players = new Map<string, Map<string, 'STANDARD' | 'TWO_WAY'>>();
  const add = (teamId: string, playerId: string, type: string) => {
    const mine = players.get(teamId) ?? new Map<string, 'STANDARD' | 'TWO_WAY'>();
    // One place per player even if restored data contains multiple live contract identities.
    // Readiness independently reports that identity corruption; counting must not invent players.
    if (type !== 'TWO_WAY' || !mine.has(playerId)) mine.set(playerId, type === 'TWO_WAY' ? 'TWO_WAY' : 'STANDARD');
    players.set(teamId, mine);
  };
  const ended = declinedContractsBy(save, season);
  // Plan 1A: a dated 10-day (hardship included) occupies a place only through its last day.
  const today = savedMetaColumns(save).currentDate;
  for (const r of save.db.select({ teamId: contract.teamId, playerId: contract.playerId, type: contract.type, contractId: contract.id, termEnd: contract.termEnd }).from(contractYear)
    .innerJoin(contract, eq(contract.id, contractYear.contractId))
    .where(and(eq(contractYear.season, season), isNull(contract.terminatedDate))).all()) {
    if (!ended.has(r.contractId) && !(r.termEnd !== null && r.termEnd < today)) add(r.teamId, r.playerId, r.type);
  }
  const read = readAcceptedCommitments(save);
  for (const c of read.commitments) {
    if (!c.terminated && c.schedule.some(y => y.season === season)) add(c.teamId, c.playerId, 'STANDARD');
  }
  const counts = new Map<string, { standard: number; twoWay: number }>();
  for (const [teamId, mine] of players) {
    const standard = [...mine.values()].filter(type => type === 'STANDARD').length;
    counts.set(teamId, { standard, twoWay: mine.size - standard });
  }
  return { counts, blockers: read.blockers };
}
