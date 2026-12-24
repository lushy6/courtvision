import { deriveSeed, Rng } from '@nba/core';
import { overallRating, type Attributes } from '@nba/engine';
import { freeAgent, person, player, playerAttributes, playerPhysical, type SaveHandle } from '@nba/schema';
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';
import { and, eq, like } from 'drizzle-orm';

/**
 * Ruling 2026-11-14 (seed-41 soak, 2027 rollover): when the free-agent pool cannot bring every CPU team to 14
 * standard contracts, the league generates replacement-level free agents. GAME_CONVENTION, not a CBA rule:
 * 0 YOS, overall 64–67, healthy, unrestricted, no Bird rights. Deterministic from the save seed and season.
 */
export const REPLACEMENT_FA_CONVENTION = 'GAME_CONVENTION:REPLACEMENT_FREE_AGENT_V1';
const POSITIONS = ['PG', 'SG', 'SF', 'PF', 'C'] as const;
const HEIGHTS = { PG: 75, SG: 77, SF: 79, PF: 81, C: 83 } as const;

/** Writes `count` new players and their next-season free-agent rows; returns their ids in creation order. */
export function generateReplacementFreeAgents(save: SaveHandle, season: number, date: string, count: number, saveSeed: number): string[] {
  const prefix = `repl-${season}-`;
  const existing = save.db.select({ id: person.id }).from(person).where(like(person.id, `${prefix}%`)).all().length;
  const ids: string[] = [];
  for (let k = 0; k < count; k++) {
    const i = existing + k;
    const id = `${prefix}${String(i + 1).padStart(3, '0')}`;
    const rng = new Rng(deriveSeed(saveSeed, 'replacement-fa', season, i));
    const target = rng.nextInt(64, 67);
    const position = POSITIONS[i % POSITIONS.length]!;
    const age = rng.nextInt(23, 27);
    const attrs = Object.fromEntries(ATTRIBUTE_KEYS.map((key) => [key, Math.max(25, Math.min(90, target + rng.nextInt(-6, 6)))])) as Attributes;
    const offset = target - overallRating(attrs);
    save.db.insert(person).values({ id, firstName: 'Replacement', lastName: `${season}-${i + 1}`, birthDate: `${season - age}-01-15`, nationality: [],
      kind: 'PLAYER', externalId: null, dataQuality: { all: 'GENERATED', convention: REPLACEMENT_FA_CONVENTION } as never }).run();
    save.db.insert(player).values({ personId: id, positions: [position], yos: 0, noTradeClause: false, injuryStatus: 'HEALTHY', overallOffset: offset,
      dataQuality: { all: 'GENERATED', convention: REPLACEMENT_FA_CONVENTION } as never }).run();
    for (const key of ATTRIBUTE_KEYS) {
      const v = (attrs as Record<string, number>)[key]!;
      save.db.insert(playerAttributes).values({ playerId: id, attrKey: key, current: v, potential: v, lastDelta: 0, updatedAt: date, dataQuality: 'GENERATED' }).run();
    }
    save.db.insert(playerPhysical).values({ playerId: id, heightIn: HEIGHTS[position], weightLb: 215, lateGrowthFlag: false,
      dataQuality: { heightIn: 'GENERATED', weightLb: 'GENERATED', wingspanIn: 'GENERATED' } }).run();
    if (!save.db.select().from(freeAgent).where(and(eq(freeAgent.playerId, id), eq(freeAgent.season, season))).get()) {
      save.db.insert(freeAgent).values({ id: `fa-${season}-${id}`, playerId: id, season, type: 'UFA', priorTeamId: null, birdLevel: 'NONE', capHoldId: null, signedContractId: null }).run();
    }
    ids.push(id);
  }
  return ids;
}
