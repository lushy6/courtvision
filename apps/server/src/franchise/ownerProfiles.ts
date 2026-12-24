import { deriveSeed, Rng } from '@nba/core';
import { eq } from 'drizzle-orm';
import { owner, saveMeta, team, type SaveHandle } from '@nba/schema';
import { savedSettingsIfAny } from '../save/settingsMemo.js';

export type SpendingAppetite = 'PENNY_PINCHER' | 'PRAGMATIC_CONTENDER' | 'BLANK_CHECK_BILLIONAIRE';
export type CompetitivePatience = 'WIN_NOW_IMPATIENT' | 'BALANCED_STEADY' | 'REBUILD_PATIENT';
export type InterventionStyle = 'HANDS_OFF' | 'STAR_PROTECTIVE' | 'HEADLINE_HUNTER';
export interface FranchiseOwnerProfile {
  spending: SpendingAppetite; patience: CompetitivePatience; intervention: InterventionStyle;
  protectedPlayerId: string | null; rationale: string; source: 'GAME';
}
export interface OwnerProfiles { version: 1; teams: Record<string, FranchiseOwnerProfile> }

/** GAME roster strength: mean of best eight source OVRs, falling back to current attribute mean.
 * Ties use franchise/player IDs, so SQL order and unrelated RNG draws never affect a mandate. */
export function ownerRosterEvidence(save: SaveHandle) {
  return save.sqlite.prepare(`SELECT r.team_id AS teamId, r.player_id AS playerId,
    COALESCE(p.source_overall, (SELECT AVG(a.current) FROM player_attributes a WHERE a.player_id=r.player_id)) AS overall,
    n.birth_date AS birthDate FROM roster_slot r JOIN player p ON p.person_id=r.player_id
    JOIN person n ON n.id=p.person_id WHERE r.slot_type='STANDARD'`).all() as
    { teamId: string; playerId: string; overall: number | null; birthDate: string | null }[];
}
/** Read-only (deep-frozen) view through the settings memo: the document is parsed once per distinct saved state, not per call. */
export function ownerProfiles(save: SaveHandle): Readonly<OwnerProfiles> | undefined {
  const value = savedSettingsIfAny(save)?.ownerProfiles as OwnerProfiles | undefined;
  return value?.version === 1 ? value : undefined;
}
/** Explicit creation/open migration only; readers and transaction previews never write defaults.
 * GAME spending appetite reuses the existing financial policy. Other axes use independent seed streams.
 * These fictional group traits describe game policy, not real individual owners. */
export function ensureOwnerProfiles(save: SaveHandle): void {
  const meta = save.db.select().from(saveMeta).get();
  if (!meta) return;
  const stored = ownerProfiles(save);
  const data: OwnerProfiles = stored ? structuredClone(stored) : { version: 1 as const, teams: {} };
  const roster = ownerRosterEvidence(save);
  let changed = false;
  for (const t of save.db.select().from(team).all()) {
    if (data.teams[t.id]) continue;
    const policy = save.db.select().from(owner).where(eq(owner.teamId, t.id)).get();
    const patience = (['WIN_NOW_IMPATIENT', 'BALANCED_STEADY', 'REBUILD_PATIENT'] as const)[new Rng(deriveSeed(meta.saveSeed, 'owner-patience-v1', t.id)).nextInt(0, 2)]!;
    const intervention = (['HANDS_OFF', 'STAR_PROTECTIVE', 'HEADLINE_HUNTER'] as const)[new Rng(deriveSeed(meta.saveSeed, 'owner-intervention-v1', t.id)).nextInt(0, 2)]!;
    const face = roster.filter(p => p.teamId === t.id && p.overall !== null).sort((a, b) => b.overall! - a.overall! || a.playerId.localeCompare(b.playerId))[0];
    data.teams[t.id] = { spending: policy?.spendingAuthority === 'NO_LIMIT' ? 'BLANK_CHECK_BILLIONAIRE' : (policy?.budgetTolerance ?? 0) === 0 ? 'PENNY_PINCHER' : 'PRAGMATIC_CONTENDER',
      patience, intervention, protectedPlayerId: intervention === 'STAR_PROTECTIVE' ? face?.playerId ?? null : null,
      rationale: intervention === 'STAR_PROTECTIVE' ? `GAME franchise face: highest available creation-time OVR; ID breaks ties (${face?.overall ?? 'unavailable'}).` : 'GAME seeded intervention policy; no individual personality inferred.', source: 'GAME' };
    changed = true;
  }
  if (changed) save.db.update(saveMeta).set({ settings: { ...meta.settings, ownerProfiles: data } }).run();
}
export function ownerTradeProtection(save: SaveHandle, teamId: string, playerId: string): boolean {
  const profile = ownerProfiles(save)?.teams[teamId];
  return profile?.intervention === 'STAR_PROTECTIVE' && profile.protectedPlayerId === playerId;
}
