import { afterEach, describe, expect, it } from 'vitest';
import { person, player, playerAttributes, saveMeta, staff, openSaveDb } from '@nba/schema';
import { and, eq } from 'drizzle-orm';
import { cleanup, fixture, tempPath } from '../draft/testFixture.js';
import { ensureCoachingProfiles } from './coachService.js';
import { ensureCoachingEcosystem, coachingMarket } from './ecosystem.js';
import { ensureFranchiseOwners } from '../franchise/ownerService.js';
import { scheduleRetiredCoaches, enterRetiredCoaches } from './retiredPipeline.js';
afterEach(cleanup);
function setup(path?: string) {
  const save = fixture({ open: false, ...(path ? { path } : {}) }); ensureCoachingProfiles(save); ensureFranchiseOwners(save); ensureCoachingEcosystem(save);
  for (let i = 0; i < 40; i++) {
    const id = `retiree-${i}`;
    save.db.insert(person).values({ id, firstName: 'Retired', lastName: String(i), kind: 'RETIRED', nationality: [] }).run();
    save.db.insert(player).values({ personId: id, positions: i % 2 ? ['PG'] : ['C'], yos: 12, noTradeClause: false, injuryStatus: 'HEALTHY', retiredSeason: 2026 }).run();
    for (const attrKey of ['basketballIQ', 'helpIQ', 'playmaking', 'rimProtection'] as const) save.db.insert(playerAttributes).values({ playerId: id, attrKey, current: 90, potential: 90, lastDelta: 0, updatedAt: '2027-10-01', dataQuality: 'GENERATED' }).run();
  }
  return save;
}
describe('retired player coaching pipeline', () => {
  it('recognizes the existing Drop Coverage Anchor badge without inventing a defensive badge', () => {
    const save = setup(), id = 'retiree-0';
    save.db.update(player).set({ yos: 3 }).where(eq(player.personId, id)).run();
    save.db.update(playerAttributes).set({ current: 40 }).where(eq(playerAttributes.playerId, id)).run();
    for (const [attrKey,current] of [['helpIQ',80],['rimProtection',85]] as const) save.db.update(playerAttributes).set({ current }).where(and(eq(playerAttributes.playerId, id), eq(playerAttributes.attrKey, attrKey))).run();
    save.db.insert(playerAttributes).values({ playerId: id, attrKey: 'interiorDefense', current: 85, potential: 85, lastDelta: 0, updatedAt: '2027-10-01', dataQuality: 'GENERATED' }).run();
    const d = scheduleRetiredCoaches(save, [id], 2026)[0]!;
    expect(d.iq).toBe(80);
    expect(d.qualified).toBe(true);
    expect(d.eligibilitySources).toContain('BADGE_DROP_COVERAGE_ANCHOR');
  });
  it('qualifies a 15-season career on service alone, but not a 14-season one', () => {
    const save = setup(), ids = ['retiree-0', 'retiree-1'];
    for (const [i, id] of ids.entries()) {
      save.db.update(player).set({ yos: 15 - i }).where(eq(player.personId, id)).run();
      save.db.update(playerAttributes).set({ current: 40 }).where(eq(playerAttributes.playerId, id)).run();
    }
    const [long, short] = scheduleRetiredCoaches(save, ids, 2026);
    expect(long!.eligibilitySources).toEqual(['LONG_CAREER']);
    expect(short!.qualified).toBe(false);
  });
  it('preserves decisions and links after reopening without duplicate admissions', () => {
    const path = tempPath(), save = setup(path);
    const ids = Array.from({ length: 40 }, (_, i) => `retiree-${i}`);
    const queue = scheduleRetiredCoaches(save, ids, 2026);
    save.close();
    const reopened = openSaveDb(path);
    try {
      expect(scheduleRetiredCoaches(reopened, ids, 2026)).toEqual(queue);
      const admitted = enterRetiredCoaches(reopened, 2029);
      expect(admitted.length).toBeGreaterThan(0);
      const before = reopened.sqlite.serialize();
      expect(enterRetiredCoaches(reopened, 2030)).toEqual([]);
      expect(reopened.sqlite.serialize()).toEqual(before);
    } finally { reopened.close(); }
  });
  it('persists one deterministic decision per retiree and enforces a full 1–2 season gap', () => {
    const save = setup(), ids = Array.from({ length: 40 }, (_, i) => `retiree-${i}`);
    const queue = scheduleRetiredCoaches(save, ids, 2026);
    expect(queue.filter(c => c.entrySeason !== null).length).toBeGreaterThan(0);
    expect(queue.filter(c => c.entrySeason !== null).length).toBeLessThan(40);
    expect(queue.every(c => c.entrySeason === null || [2028, 2029].includes(c.entrySeason))).toBe(true);
    const bytes = save.sqlite.serialize();
    expect(scheduleRetiredCoaches(save, ids.slice().reverse(), 2026)).toEqual(queue);
    expect(save.sqlite.serialize()).toEqual(bytes);
    expect(enterRetiredCoaches(save, 2027)).toEqual([]);
    const admitted = enterRetiredCoaches(save, 2029);
    expect(admitted.length).toBe(queue.filter(c => c.entrySeason !== null).length);
    expect(enterRetiredCoaches(save, 2029)).toEqual([]);
    const market = coachingMarket(save).candidates.filter(c => c.source === 'RETIRED_PLAYER');
    expect(market).toHaveLength(admitted.length);
    expect(market.every(c => c.playerId?.startsWith('retiree-') && c.record?.wins === 0)).toBe(true);
    expect(save.db.select().from(person).where(eq(person.id, 'retiree-0')).get()!.kind).toBe('RETIRED');
  });
  it('rolls back queued entries and all coach records with a rollover preview', () => {
    const save = setup(), before = save.sqlite.serialize();
    expect(() => save.sqlite.transaction(() => { scheduleRetiredCoaches(save, ['retiree-0', 'retiree-1'], 2026); enterRetiredCoaches(save, 2029); throw new Error('preview'); })()).toThrow('preview');
    expect(save.sqlite.serialize()).toEqual(before);
    expect(save.db.select().from(staff).all().some(s => s.id.startsWith('coach-retired-'))).toBe(false);
  });
  it('ignores active players and rejects low-IQ non-leaders without rerolling', () => {
    const save = setup();
    save.db.update(player).set({ retiredSeason: null }).where(eq(player.personId, 'retiree-0')).run();
    save.db.update(player).set({ yos: 3 }).where(eq(player.personId, 'retiree-1')).run();
    save.db.update(playerAttributes).set({ current: 40 }).where(eq(playerAttributes.playerId, 'retiree-1')).run();
    const decisions = scheduleRetiredCoaches(save, ['retiree-0', 'retiree-1'], 2026);
    expect(decisions).toHaveLength(1); expect(decisions[0]!.entrySeason).toBeNull();
    expect(save.db.select().from(saveMeta).get()!.settings.retiredCoaching).toBeDefined();
  });
});
