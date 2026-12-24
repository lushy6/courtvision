import { ATTRIBUTE_KEYS, player, playerAttributes, prospect, type SaveHandle } from '@nba/schema';
import type { OffensiveSystem } from '@nba/schema/enums';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { scoutSchemeStars, type SchemePlayer } from '../coaching/schemeFit.js';

const attributeIndex = new Map(ATTRIBUTE_KEYS.map((key, index) => [key, index]));

export function marketSchemeFits(save: SaveHandle, ids: readonly string[], scheme: OffensiveSystem): Map<string, number> {
  if (!ids.length) return new Map();
  const rows = save.db.select({ id: player.personId, positions: player.positions, attr: playerAttributes.attrKey, value: playerAttributes.current })
    .from(player).innerJoin(playerAttributes, eq(playerAttributes.playerId, player.personId))
    .leftJoin(prospect, eq(prospect.personId, player.personId))
    .where(and(inArray(player.personId, [...ids]), isNull(prospect.personId), isNull(player.retiredSeason))).all();
  const candidates = new Map<string, SchemePlayer>();
  for (const row of rows) {
    let candidate = candidates.get(row.id);
    if (!candidate) {
      candidate = { playerId: row.id, name: row.id, positions: row.positions, attrs: new Int16Array(ATTRIBUTE_KEYS.length).fill(50), usage: 0 };
      candidates.set(row.id, candidate);
    }
    candidate.attrs[attributeIndex.get(row.attr)!] = Math.round(row.value);
  }
  return new Map([...candidates].map(([id, candidate]) => [id, scoutSchemeStars(candidate, scheme)]));
}
