import type { SaveHandle } from '@nba/schema';
import { readAcceptedCommitments } from '../save/extensionCommitments.js';
import { extensionClock } from './extensionClock.js';

export const ACCEPTED_EXTENSION_TERMINATION_UNSUPPORTED = 'ACCEPTED_EXTENSION_TERMINATION_UNSUPPORTED' as const;

export interface ExtensionTerminationBlocker {
  contractId: string;
  /** Both current contract and accepted offer identity survive a malformed agreement. */
  playerIds: string[];
  reason: string;
}

export class ExtensionTerminationError extends Error {
  readonly statusCode = 422;
  readonly code = ACCEPTED_EXTENSION_TERMINATION_UNSUPPORTED;
  constructor(readonly blockers: readonly ExtensionTerminationBlocker[]) {
    super(`Accepted extension termination is unsupported: ${blockers.map(b => `${b.contractId}: ${b.reason}`).join('; ')}. Keep the contract active until its accepted seasons have elapsed or its authority is reconciled.`);
    this.name = 'ExtensionTerminationError';
  }
}

/**
 * One canonical read for a termination pass. Every remaining season counts, including starts more
 * than one season away. Unsettled or invalid accepted authority always refuses termination; elapsed
 * dates alone cannot establish fulfillment. Only validated RESOLVED schedules can become history.
 * No guarantee forfeiture, dead-money conversion or historical salary mutation is implied here.
 */
export function readExtensionTerminationBlockers(save: SaveHandle, date: string): ExtensionTerminationBlocker[] {
  const capSeason = extensionClock(date).signingCapYear;
  const read = readAcceptedCommitments(save);
  const reasons = new Map<string, string[]>();
  for (const b of read.blockers) reasons.set(b.contractId, [...(reasons.get(b.contractId) ?? []), b.detail]);
  for (const c of read.commitments) {
    if (c.resolutionState !== 'RESOLVED' || c.schedule.some(y => y.season >= capSeason)) reasons.set(c.contractId, [...(reasons.get(c.contractId) ?? []),
      c.resolutionState !== 'RESOLVED' ? 'accepted guaranteed schedule has not been authoritatively settled' : 'remaining accepted guaranteed seasons cannot be terminated safely']);
  }
  if (!reasons.size) return [];

  // Attribute malformed/orphaned authority without trusting its parsed JSON. An entirely unattributed
  // orphan is returned with no player IDs, allowing a retirement pass to fail closed for every player.
  const identities = save.sqlite.prepare(`SELECT e.contract_id,c.player_id AS contract_player_id,o.player_id AS offer_player_id
    FROM contract_extension e LEFT JOIN contract c ON c.id=e.contract_id LEFT JOIN extension_offer o ON o.id=e.offer_id`).all() as {
    contract_id: string; contract_player_id: string | null; offer_player_id: string | null;
  }[];
  const players = new Map<string, Set<string>>();
  for (const r of identities) {
    const ids = players.get(r.contract_id) ?? new Set<string>();
    if (r.contract_player_id) ids.add(r.contract_player_id);
    if (r.offer_player_id) ids.add(r.offer_player_id);
    players.set(r.contract_id, ids);
  }
  return [...reasons].map(([contractId, why]) => ({ contractId, playerIds: [...(players.get(contractId) ?? [])].sort(), reason: [...new Set(why)].join('; ') }));
}

/** Shared actual-writer guard; callers must invoke this before their first mutation. */
export function assertExtensionTerminationSupported(save: SaveHandle, contractId: string, date: string, affectedPlayerId?: string): void {
  const read = readExtensionTerminationBlockers(save, date);
  if (!read.length) return;
  const current = save.sqlite.prepare('SELECT player_id FROM contract WHERE id=?').get(contractId) as { player_id: string } | undefined;
  // Waiver removes a player's shared roster slot and reopens free agency. A second contract identity
  // must not bypass an attached obligation; include both persisted and caller-affected player identity.
  const blockers = read.filter(b => b.contractId === contractId || !b.playerIds.length
    || b.playerIds.some(id => id === current?.player_id || id === affectedPlayerId));
  if (blockers.length) throw new ExtensionTerminationError(blockers);
}
