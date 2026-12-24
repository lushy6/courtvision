import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { LeagueFile } from '@nba/league-import';
import { agency, agencyRelationEvent, agent, player, promise, rosterSlot, type SaveHandle } from '@nba/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeagueTemplate } from '../save/saveTemplate.js';
import { AGENCY_RULES, agencyLeverage, agencyOf, agencyRelationsView, agentIdFor, ensureAgencies, recordAgencyFriction, relationshipScore } from './service.js';

describe('P11-1 agency assignment', () => {
  it('is a deterministic seeded split: about three quarters with the five agencies, the rest independent', () => {
    const ids = Array.from({ length: 2000 }, (_, i) => `p${i}`);
    expect(ids.map((id) => agentIdFor(41, id))).toEqual(ids.map((id) => agentIdFor(41, id)));
    const share = ids.filter((id) => agentIdFor(41, id).startsWith('AGENCY_')).length / ids.length;
    expect(share).toBeGreaterThan(0.68);
    expect(share).toBeLessThan(0.78);
    expect(ids.some((id) => agentIdFor(7, id) !== agentIdFor(41, id))).toBe(true);
  });
});

const league = existsSync(DEFAULT_LEAGUE) ? JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile : undefined;
describe.skipIf(!league)('P11-1 agency relationships', () => {
  const make = () => createSaveFromLeagueTemplate(':memory:', league!, { name: 'agency', saveSeed: 41, userTeamId: 'CHI' });
  const broken = (save: SaveHandle, id: string, playerId: string) => save.db.insert(promise).values({ id, playerId, teamId: 'CHI', type: 'PLAYING_TIME', params: {},
    madeDate: '2026-10-25', deadline: '2026-11-10', status: 'BROKEN', credibility: 1, resolvedDate: '2026-11-10' }).run();

  it('seeds agencies once and assigns every player and prospect idempotently', () => {
    const save = make();
    try {
      expect(ensureAgencies(save)).toBeGreaterThan(400);
      expect(ensureAgencies(save)).toBe(0);
      expect(save.db.select().from(agency).all()).toHaveLength(5);
      expect(save.db.select().from(agent).all()).toHaveLength(21);
      expect(save.db.select().from(player).where(isNull(player.agentId)).all()).toHaveLength(0);
      const p = save.db.select().from(player).get()!;
      expect(p.agentId).toBe(agentIdFor(41, p.personId));
    } finally { save.close(); }
  });

  it('records a broken promise once per promise, and an agency retaliates only below -30', () => {
    const save = make();
    try {
      const chi = save.db.select({ id: rosterSlot.playerId }).from(rosterSlot).where(eq(rosterSlot.teamId, 'CHI')).all().map((r) => r.id);
      const byAgency = new Map<string, string[]>();
      for (const id of chi) { const a = agencyOf(save, id); if (a) byAgency.set(a, [...(byAgency.get(a) ?? []), id]); }
      const [aid, clients] = [...byAgency.entries()].sort((x, y) => y[1].length - x[1].length)[0]!;
      broken(save, 'pr-1', clients[0]!);
      expect(recordAgencyFriction(save, '2026-11-12')).toBe(1);
      expect(recordAgencyFriction(save, '2026-11-19')).toBe(0);
      expect(relationshipScore(save, aid, 'CHI')).toBe(AGENCY_RULES.BROKEN_PROMISE);
      expect(agencyLeverage(save, clients[0]!, 'CHI')).toMatchObject({ retaliating: false, salaryPremium: 0, boycottsMedical: false });

      broken(save, 'pr-2', clients[0]!);
      recordAgencyFriction(save, '2026-11-19');
      expect(relationshipScore(save, aid, 'CHI')).toBe(-40);
      const lev = agencyLeverage(save, clients[0]!, 'CHI');
      expect(lev).toMatchObject({ agencyId: aid, retaliating: true, demandsFinalYearPlayerOption: true, tradeKickerPct: 0.15, boycottsMedical: true });
      expect(lev.salaryPremium).toBeGreaterThanOrEqual(0.08);
      expect(lev.salaryPremium).toBeLessThanOrEqual(0.12);
      // Another franchise's relationship with the same agency is untouched.
      expect(relationshipScore(save, aid, 'BOS')).toBe(0);
      expect(save.db.select().from(agencyRelationEvent).where(and(eq(agencyRelationEvent.agencyId, aid), eq(agencyRelationEvent.kind, 'BROKEN_PROMISE'))).all()).toHaveLength(2);
    } finally { save.close(); }
  });

  it('serves a read-only view', () => {
    const save = make();
    try {
      const before = save.sqlite.prepare('SELECT total_changes()').pluck().get();
      const view = agencyRelationsView(save);
      expect(save.sqlite.prepare('SELECT total_changes()').pluck().get()).toBe(before);
      expect(view.agencies.map((a) => a.name)).toHaveLength(5);
      expect(view.agencies.reduce((n, a) => n + a.clients, 0)).toBeGreaterThan(300);
      expect(view.note).toMatch(/generated for each save/);
    } finally { save.close(); }
  });
});
