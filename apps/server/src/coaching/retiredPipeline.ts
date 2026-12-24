import { deriveSeed, Rng } from '@nba/core';
import { computePlayerBadgeBitmask, PlayerBadgeBit } from '@nba/engine';
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';
import { player, playerAttributes, saveMeta, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { addRetiredCoach } from './ecosystem.js';
import { savedMetaColumns } from '../save/settingsMemo.js';

export interface RetiredCoachingDecision {
  playerId: string;
  retiredSeason: number;
  entrySeason: number | null;
  archetype: 'PNR_TACTICIAN' | 'RIM_PROTECTION' | 'CULTURE_LEADER';
  iq: number;
  leadership: number;
  entered: boolean;
  qualified?: boolean;
  eligibilitySources?: string[];
}
interface Pipeline { version: 1; decisions: Record<string, RetiredCoachingDecision> }
const read = (save: SaveHandle): Pipeline => save.db.select().from(saveMeta).get()!.settings.retiredCoaching as Pipeline ?? { version: 1, decisions: {} };
function write(save: SaveHandle, pipeline: Pipeline) {
  const meta = save.db.select().from(saveMeta).get()!;
  save.db.update(saveMeta).set({ settings: { ...meta.settings, retiredCoaching: pipeline } }).run();
}

/** GAME: 35% of qualifying retirees return after 1–2 complete intervening seasons. Persist misses too. */
export function scheduleRetiredCoaches(save: SaveHandle, playerIds: readonly string[], endingSeason: number): RetiredCoachingDecision[] {
  const pipeline = read(save), decisions = { ...pipeline.decisions };
  const seed = savedMetaColumns(save).saveSeed;
  let changed = false;
  for (const id of [...new Set(playerIds)].sort()) {
    if (decisions[id]) continue;
    const p = save.db.select().from(player).where(eq(player.personId, id)).get();
    if (!p || p.retiredSeason !== endingSeason) continue;
    const attrs = new Map(save.db.select().from(playerAttributes).where(eq(playerAttributes.playerId, id)).all().map(a => [a.attrKey, a.current]));
    const iq = Math.max(attrs.get('basketballIQ') ?? 0, attrs.get('helpIQ') ?? 0, attrs.get('playmaking') ?? 0);
    const leadership = attrs.get('composure') ?? 50;
    const badges = computePlayerBadgeBitmask({ attrs: Int16Array.from(ATTRIBUTE_KEYS.map(k => attrs.get(k) ?? 50)) });
    const eligibilitySources = [
      ...(iq >= 85 ? ['HIGH_IQ'] : []),
      ...(p.yos >= 10 && leadership >= 70 ? ['VETERAN_LEADERSHIP'] : []),
      ...(p.yos >= 15 ? ['LONG_CAREER'] : []),
      ...(badges & PlayerBadgeBit.FLOOR_GENERAL ? ['BADGE_FLOOR_GENERAL'] : []),
      ...(badges & PlayerBadgeBit.DROP_COVERAGE_ANCHOR ? ['BADGE_DROP_COVERAGE_ANCHOR'] : []),
    ];
    const qualified = eligibilitySources.length > 0;
    const rng = new Rng(deriveSeed(seed, 'retired-coach-entry-v1', endingSeason, id));
    const accepted = qualified && rng.nextInt(1, 100) <= 35;
    decisions[id] = { playerId: id, retiredSeason: endingSeason, entrySeason: accepted ? endingSeason + 1 + rng.nextInt(1, 2) : null,
      archetype: p.positions.includes('PG') && (attrs.get('playmaking') ?? 0) >= 75 ? 'PNR_TACTICIAN' : p.positions.some(pos => pos === 'C' || pos === 'PF') && (attrs.get('rimProtection') ?? 0) >= 75 ? 'RIM_PROTECTION' : 'CULTURE_LEADER',
      iq, leadership, entered: false, qualified, eligibilitySources };
    changed = true;
  }
  if (changed) write(save, { ...pipeline, decisions });
  return Object.values(decisions).sort((a, b) => a.playerId.localeCompare(b.playerId));
}

/** Caller owns the rollover transaction, including rollback-only readiness previews. */
export function enterRetiredCoaches(save: SaveHandle, enteringSeason: number): string[] {
  const pipeline = read(save), decisions = { ...pipeline.decisions }, admitted: string[] = [];
  for (const row of Object.values(decisions).sort((a, b) => a.playerId.localeCompare(b.playerId))) {
    if (row.entered || row.entrySeason === null || row.entrySeason > enteringSeason) continue;
    const retired = save.db.select().from(player).where(eq(player.personId, row.playerId)).get();
    if (retired?.retiredSeason !== row.retiredSeason) continue;
    admitted.push(addRetiredCoach(save, row));
    decisions[row.playerId] = { ...row, entered: true };
  }
  if (admitted.length) write(save, { ...pipeline, decisions });
  return admitted;
}
