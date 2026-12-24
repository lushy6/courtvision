import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from '../sources.js';
import type { ReviewEntry } from './match.js';

export const REVIEW_MAP_PATH = join(REPO_ROOT, 'tools', 'league-import', 'data', 'ratings-name-map.json');

/**
 * Reviewed CSV-name to player-id resolutions (spec §8.1).
 *
 * This file is the ONLY sanctioned way to resolve a name the matcher refuses to guess at, and it is
 * validated strictly rather than coerced: a typo in a hand-edited entry must fail the import, not
 * silently resolve the wrong player. `matchPlayers` applies the second half of that contract by
 * rejecting an unknown player id and any duplicate key.
 */
export function loadReviewMap(path: string = REVIEW_MAP_PATH): ReviewEntry[] {
  const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof raw !== 'object' || raw === null || !('entries' in raw)) {
    throw new Error(`${path} must be an object with an "entries" array`);
  }
  const entries = (raw as { entries: unknown }).entries;
  if (!Array.isArray(entries)) throw new Error(`${path}: "entries" must be an array`);
  return entries.map((e, i) => {
    const at = `${path} entries[${i}]`;
    if (typeof e !== 'object' || e === null) throw new Error(`${at} must be an object`);
    const o = e as Record<string, unknown>;
    for (const k of ['csvName', 'csvTeam', 'playerId', 'reason'] as const) {
      if (typeof o[k] !== 'string' || o[k] === '') throw new Error(`${at}: "${k}" must be a non-empty string`);
    }
    return {
      csvName: o.csvName as string,
      csvTeam: o.csvTeam as string,
      playerId: o.playerId as string,
      reason: o.reason as string,
    };
  });
}
