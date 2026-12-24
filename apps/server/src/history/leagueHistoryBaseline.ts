import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { player, rosterSlot, saveMeta, type SaveHandle } from '@nba/schema';
import type { LeagueFile } from '@nba/league-import';
import asset from './league-history-baseline.json' with { type: 'json' };
import { isVerifiedNbaImportProfile } from '../awards/officialAwardHistory.js';
import { savedSettingsIfAny } from '../save/settingsMemo.js';
import { historyDisplayThroughSeason } from './historyDisplay.js';
import { franchiseLeaderTable } from './preSaveCareers.js';

const TEAM_IDS = 'ATL BKN BOS CHA CHI CLE DAL DEN DET GSW HOU IND LAC LAL MEM MIA MIL MIN NOP NYK OKC ORL PHI PHX POR SAC SAS TOR UTA WAS';
type Source = { url: string; title: string; retrievedOn: string; kind: 'OFFICIAL' | 'PUBLIC_SECONDARY'; sha256?: string };
interface Coverage { status: 'VERIFIED' | 'UNAVAILABLE'; throughSeason: number; sourceRefs: string[]; reason?: string }
export interface LeaderCoverage extends Coverage { holder?: string; total?: number; retrievedOn?: string; sourceUrl?: string }
interface Count extends Coverage { value: number; seasons: number[] }
interface Jersey { number: string; honorees: string[]; scope: 'FRANCHISE' | 'LEGACY' | 'HONORED' | 'LEAGUE'; protected: boolean; sourceRefs: string[] }
interface Franchise {
  teamId: string; name: string;
  lineage: Coverage & { names: string[]; excluded: string[]; policy: string };
  championships: Count; finalsAppearances: Count; conferenceTitles: Count;
  allTimeTotals: Record<'points' | 'rebounds' | 'assists' | 'steals' | 'blocks', LeaderCoverage>;
  rateRecords: Coverage; bestRecord: Coverage; worstRecord: Coverage;
  retiredJerseys: Coverage & { entries: Jersey[] };
  announcedJerseys: { number: string; honoree: string; sourceRefs: string[]; status: string }[];
}
export interface LeagueHistoryBaseline {
  schemaVersion: 1; baselineVersion: string; throughSeason: number; cutoffDate: string;
  seasonKey: 'START_YEAR'; competition: 'NBA_BAA'; conferenceTitlePolicy: string;
  sources: Record<string, Source>; leagueRestrictions: Jersey[]; grandfatheringPolicy: string;
  franchises: Franchise[];
}
const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const strings = (x: unknown): x is string[] => Array.isArray(x) && x.every(v => typeof v === 'string' && v.trim().length > 0);
const jerseyNumber = (x: unknown): x is string => typeof x === 'string' && /^(?:0|00|[1-9]\d?)$/.test(x);

/** Reject an incomplete or contradictory asset rather than silently seeding partial authority. */
export function validateLeagueHistoryBaseline(input: unknown): LeagueHistoryBaseline {
  assert(object(input), 'Baseline must be an object');
  assert(input.schemaVersion === 1 && typeof input.baselineVersion === 'string' && input.baselineVersion.length > 0, 'Unsupported baseline version');
  assert(input.throughSeason === 2025 && input.cutoffDate === '2026-06-30', 'Unsupported baseline cutoff');
  assert(input.seasonKey === 'START_YEAR' && input.competition === 'NBA_BAA', 'Baseline season/competition convention required');
  assert(typeof input.conferenceTitlePolicy === 'string' && typeof input.grandfatheringPolicy === 'string', 'Baseline policies required');
  assert(object(input.sources) && Object.keys(input.sources).length > 0, 'Source registry required');
  const sources = input.sources, throughSeason = input.throughSeason;
  for (const [id, s] of Object.entries(sources)) {
    assert(object(s) && typeof s.url === 'string' && /^https:\/\//.test(s.url) && typeof s.title === 'string' && s.title.length > 0, `Invalid source ${id}`);
    assert(typeof s.retrievedOn === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.retrievedOn) && ['OFFICIAL', 'PUBLIC_SECONDARY'].includes(String(s.kind)), `Invalid source metadata ${id}`);
    assert(s.sha256 === undefined || typeof s.sha256 === 'string' && /^[a-f0-9]{64}$/.test(s.sha256), `Invalid source digest ${id}`);
  }
  function refs(x: unknown, required: boolean) {
    assert(strings(x) && (!required || x.length > 0) && x.every(id => Object.hasOwn(sources, id)), 'Unresolved or missing source reference');
  }
  function coverage(x: unknown) {
    assert(object(x) && x.throughSeason === throughSeason && ['VERIFIED', 'UNAVAILABLE'].includes(String(x.status)), 'Invalid category coverage/cutoff');
    refs(x.sourceRefs, x.status === 'VERIFIED');
    if (x.status === 'UNAVAILABLE') assert(typeof x.reason === 'string' && x.reason.length > 0 && !('value' in x), 'Unavailable category must explain missing evidence without a value');
    return x;
  }
  function count(x: unknown, conference = false) {
    const c = coverage(x);
    assert(c.status === 'VERIFIED' && Number.isInteger(c.value) && Number(c.value) >= 0 && Array.isArray(c.seasons), 'Invalid historical count');
    assert(c.seasons.length === c.value && new Set(c.seasons).size === c.seasons.length && c.seasons.every(y => Number.isInteger(y) && y >= (conference ? 1970 : 1946) && y <= 2025), 'Historical seasons/count mismatch');
    return c.seasons as number[];
  }
  function jersey(x: unknown, league = false) {
    assert(object(x) && jerseyNumber(x.number) && strings(x.honorees) && x.honorees.length > 0 && new Set(x.honorees).size === x.honorees.length, 'Invalid jersey number/honorees');
    refs(x.sourceRefs, true);
    assert(typeof x.protected === 'boolean' && (league ? x.scope === 'LEAGUE' : ['FRANCHISE', 'LEGACY', 'HONORED'].includes(String(x.scope))), 'Invalid jersey scope');
    assert(x.protected === (x.scope === 'FRANCHISE' || x.scope === 'LEAGUE'), 'Jersey lock/scope mismatch');
  }
  assert(Array.isArray(input.leagueRestrictions), 'League restrictions required');
  input.leagueRestrictions.forEach(j => jersey(j, true));
  assert(new Set(input.leagueRestrictions.map(j => j.number)).size === input.leagueRestrictions.length, 'Duplicate league restriction');
  assert(Array.isArray(input.franchises) && input.franchises.length === 30, 'All 30 franchises required');
  assert(input.franchises.map(f => object(f) ? f.teamId : '').sort().join(' ') === TEAM_IDS, 'Invalid/duplicate franchise identities');
  for (const f of input.franchises) {
    assert(object(f) && typeof f.name === 'string', 'Invalid franchise');
    const lineage = coverage(f.lineage);
    assert(strings(lineage.names) && lineage.names.length > 0 && Array.isArray(lineage.excluded) && lineage.excluded.every(x => typeof x === 'string') && typeof lineage.policy === 'string', 'Explicit franchise lineage required');
    const titles = count(f.championships), finals = count(f.finalsAppearances), conferences = count(f.conferenceTitles, true);
    assert(titles.every(y => finals.includes(y)) && conferences.join(',') === finals.filter(y => y >= 1970).join(','), 'Inconsistent title/Finals/conference seasons');
    assert(object(f.allTimeTotals), 'Career total coverage required');
    // v1 intentionally withholds unverified totals/rates/W–L records. A future schema must validate their evidence and units.
    for (const stat of ['points', 'rebounds', 'assists', 'steals', 'blocks']) assert(coverage(f.allTimeTotals[stat]).status === 'UNAVAILABLE', 'v1 does not authorize statistical record values');
    for (const category of ['rateRecords', 'bestRecord', 'worstRecord']) assert(coverage(f[category]).status === 'UNAVAILABLE', 'v1 does not authorize statistical record values');
    const retired = coverage(f.retiredJerseys);
    assert(retired.status === 'VERIFIED' && Array.isArray(retired.entries), 'Retired jersey coverage required');
    retired.entries.forEach(j => jersey(j));
    assert(new Set(retired.entries.map(j => `${j.scope}:${j.number}`)).size === retired.entries.length, 'Duplicate jersey; combine honorees for one number');
    assert(Array.isArray(f.announcedJerseys), 'Announcement coverage required');
    for (const j of f.announcedJerseys) { assert(object(j) && jerseyNumber(j.number) && typeof j.honoree === 'string' && typeof j.status === 'string', 'Invalid announced jersey'); refs(j.sourceRefs, true); }
  }
  return input as unknown as LeagueHistoryBaseline;
}

/** JSON import is bundled by esbuild: desktop/new-save creation needs no network or repository path. */
export function loadLeagueHistoryBaseline(): LeagueHistoryBaseline { return validateLeagueHistoryBaseline(structuredClone(asset)); }
const digest = (snapshot: LeagueHistoryBaseline) => createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
interface PinnedBaseline { version: string; sha256: string; importedOn: string; snapshot: LeagueHistoryBaseline; grandfathered: { playerId: string; teamId: string; number: string }[] }
// O4: the result is a pure function of the saved baseline and rafters objects, which the settings memo keeps
// identical until settings change; skip re-validating and re-hashing the whole snapshot on every jersey lookup.
const pinnedMemo = new WeakMap<object, { raw: unknown; result: PinnedBaseline }>();
export function readLeagueHistoryBaseline(save: SaveHandle): PinnedBaseline | null {
  const value = savedSettingsIfAny(save)?.leagueHistoryBaseline;
  if (value === undefined) return null; // no legacy read-time import
  const rafters = savedSettingsIfAny(save)?.franchiseRafters;
  const hit = object(value) ? pinnedMemo.get(value) : undefined;
  if (hit && hit.raw === rafters) return hit.result;
  const result = readPinned(save, value);
  if (object(value)) pinnedMemo.set(value, { raw: rafters, result });
  return result;
}
function readPinned(save: SaveHandle, value: unknown): PinnedBaseline {
  assert(object(value) && object(value.snapshot) && Array.isArray(value.grandfathered), 'Malformed saved history baseline');
  const snapshot = validateLeagueHistoryBaseline(value.snapshot);
  assert(value.version === snapshot.baselineVersion && value.sha256 === digest(snapshot), 'Saved history baseline digest/version mismatch');
  assert(typeof value.importedOn === 'string' && value.grandfathered.every(g => object(g) && typeof g.playerId === 'string' && typeof g.teamId === 'string' && jerseyNumber(g.number)), 'Invalid history baseline import receipt');
  const raw = savedSettingsIfAny(save)?.franchiseRafters as unknown as Record<string, unknown> | undefined;
  const ceremonies = Object.values((raw?.ceremonies ?? raw ?? {}) as Record<string, { teamId: string; name: string; announcedHonoree?: string; number: string | null; status: string }>);
  const effective = withoutRetractedHonors(snapshot);
  return { ...(value as unknown as PinnedBaseline), snapshot: { ...effective, franchises: effective.franchises.map(f => ({ ...f,
    announcedJerseys: f.announcedJerseys.filter(j => !ceremonies.some(c => c.teamId === f.teamId && (c.announcedHonoree ?? c.name) === j.honoree && c.number === j.number && c.status === 'COMPLETED')),
  })) } };
}
/** Museum fallback for old League saves; gameplay continues to use the saved pin exclusively. */
export function readLeagueHistoryDisplayBaseline(save: SaveHandle): LeagueHistoryBaseline | null {
  const pinned = readLeagueHistoryBaseline(save);
  let base: LeagueHistoryBaseline | null = pinned ? pinned.snapshot : null;
  if (!base) {
    if (historyDisplayThroughSeason(save) !== 2025) return null;
    const meta = save.db.select().from(saveMeta).get();
    if (!meta || meta.currentDate < '2026-07-01') return null;
    base = loadLeagueHistoryBaseline();
  }
  const raw = savedSettingsIfAny(save)?.franchiseRafters as Record<string, unknown> | undefined;
  const ceremonies = Object.values((raw?.ceremonies ?? raw ?? {}) as Record<string, { teamId: string; name: string; announcedHonoree?: string; number: string | null; status: string }>);
  return { ...base, franchises: base.franchises.map(f => {
    const leaders = franchiseLeaderTable.franchises[f.teamId];
    const allTimeTotals: Record<'points' | 'rebounds' | 'assists' | 'steals' | 'blocks', LeaderCoverage> = {
      points: leaders?.points[0]
        ? { status: 'VERIFIED', throughSeason: 2025, sourceRefs: [], holder: leaders.points[0].name, total: leaders.points[0].total, retrievedOn: leaders.retrievedOn, sourceUrl: leaders.sourceUrl }
        : { status: 'UNAVAILABLE', throughSeason: 2025, sourceRefs: [], reason: 'Historical points baseline unavailable.' },
      rebounds: leaders?.rebounds[0]
        ? { status: 'VERIFIED', throughSeason: 2025, sourceRefs: [], holder: leaders.rebounds[0].name, total: leaders.rebounds[0].total, retrievedOn: leaders.retrievedOn, sourceUrl: leaders.sourceUrl }
        : { status: 'UNAVAILABLE', throughSeason: 2025, sourceRefs: [], reason: 'Historical rebounds baseline unavailable.' },
      assists: leaders?.assists[0]
        ? { status: 'VERIFIED', throughSeason: 2025, sourceRefs: [], holder: leaders.assists[0].name, total: leaders.assists[0].total, retrievedOn: leaders.retrievedOn, sourceUrl: leaders.sourceUrl }
        : { status: 'UNAVAILABLE', throughSeason: 2025, sourceRefs: [], reason: 'Historical assists baseline unavailable.' },
      steals: { status: 'UNAVAILABLE', throughSeason: 2025, sourceRefs: [], reason: 'Data not imported: career steals leaders are not included in the historical baseline asset.' },
      blocks: { status: 'UNAVAILABLE', throughSeason: 2025, sourceRefs: [], reason: 'Data not imported: career blocks leaders are not included in the historical baseline asset.' },
    };
    return {
      ...f,
      allTimeTotals,
      announcedJerseys: f.announcedJerseys.filter(j => !ceremonies.some(c => c.teamId === f.teamId && (c.announcedHonoree ?? c.name) === j.honoree && c.number === j.number && c.status === 'COMPLETED')),
    };
  }) };
}
/** Honor-only entries never protect a number, so ones later retracted from the shipped asset (e.g. MIA Marino #13) are dropped from older pinned saves. */
function withoutRetractedHonors(snapshot: LeagueHistoryBaseline): LeagueHistoryBaseline {
  const shipped = new Map(loadLeagueHistoryBaseline().franchises.map(f => [f.teamId, f.retiredJerseys.entries]));
  const kept = (teamId: string, j: Jersey) => j.protected || (shipped.get(teamId) ?? []).some(s => s.number === j.number && s.scope === j.scope && s.honorees.join() === j.honorees.join());
  const same = (a: Jersey, b: Jersey) => a.number === b.number && a.scope === b.scope && a.honorees.join() === b.honorees.join();
  const shippedFranchises = new Map(loadLeagueHistoryBaseline().franchises.map(f => [f.teamId, f]));
  return { ...snapshot, franchises: snapshot.franchises.map(f => {
    // Franchise retirements added to the shipped asset later (e.g. TOR Lowry #7) also reach older saves.
    const added = (shipped.get(f.teamId) ?? []).filter(s => s.scope === 'FRANCHISE' && !f.retiredJerseys.entries.some(j => same(j, s)));
    const entries = [...f.retiredJerseys.entries.filter(j => kept(f.teamId, j)), ...added];
    const announced = f.announcedJerseys.filter(a => !added.some(s => s.number === a.number && s.honorees.includes(a.honoree)) && (shippedFranchises.get(f.teamId)?.announcedJerseys ?? []).some(x => x.number === a.number && x.honoree === a.honoree));
    return { ...f, retiredJerseys: { ...f.retiredJerseys, entries }, announcedJerseys: announced };
  }) };
}
/** Called once inside new-franchise creation, after imported player identity and roster rows exist. */
export function seedLeagueHistoryBaseline(save: SaveHandle, league: LeagueFile, startDate: string) {
  assert(save.sqlite.inTransaction, 'History baseline import requires an outer transaction');
  if (!isVerifiedNbaImportProfile(league) || startDate < '2026-07-01' || readLeagueHistoryBaseline(save)) return;
  const snapshot = loadLeagueHistoryBaseline(), meta = save.db.select().from(saveMeta).get()!;
  const grandfathered = league.players.flatMap(p => p.teamId && jerseyNumber(p.jersey) ? [{ playerId: p.id, teamId: p.teamId, number: p.jersey }] : []);
  const pinned: PinnedBaseline = { version: snapshot.baselineVersion, sha256: digest(snapshot), importedOn: startDate, snapshot, grandfathered };
  save.db.update(saveMeta).set({ settings: { ...meta.settings, leagueHistoryBaseline: pinned } }).where(eq(saveMeta.id, meta.id)).run();
}
/** Number strings preserve the distinct League jerseys 0 and 00. No assignment path may infer an exception. */
export function historicalJerseyAvailability(save: SaveHandle, teamId: string, number: string, playerId?: string): { available: boolean | null; reason: string } {
  if (!jerseyNumber(number)) return { available: false, reason: 'Use 0, 00, or a jersey number from 1 to 99.' };
  const raw = savedSettingsIfAny(save)?.franchiseRafters as unknown as Record<string, unknown> | undefined;
  const ceremonies = (raw?.ceremonies ?? raw ?? {}) as Record<string, { teamId: string; number: string | null; status: string; grandfathered: string[] }>;
  const retired = Object.values(ceremonies).filter(c => c.teamId === teamId && c.number === number && c.status === 'COMPLETED');
  if (retired.length) {
    const slot = playerId ? save.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, playerId)).get() : undefined;
    const grandfathered = playerId && slot?.teamId === teamId && recordedJerseyNumber(save, teamId, playerId) === number && retired.every(c => c.grandfathered.includes(playerId));
    if (!grandfathered) return { available: false, reason: 'Permanently retired by a simulated franchise ceremony.' };
    return { available: true, reason: 'Existing ceremony wearer explicitly grandfathered until departure or number change.' };
  }
  const pinned = readLeagueHistoryBaseline(save), f = pinned?.snapshot.franchises.find(f => f.teamId === teamId);
  if (!pinned || !f) return { available: null, reason: 'Historical number restrictions are unavailable for this franchise.' };
  const locks = [...pinned.snapshot.leagueRestrictions, ...f.retiredJerseys.entries].filter(j => j.protected && j.number === number);
  if (!locks.length) return { available: true, reason: 'No sourced historical restriction.' };
  if (playerId && pinned.grandfathered.some(g => g.playerId === playerId && g.teamId === teamId && g.number === number)) return { available: true, reason: 'Existing imported wearer preserved by the saved game grandfathering policy.' };
  return { available: false, reason: `Retired ${locks.map(j => `${j.scope === 'LEAGUE' ? 'league-wide' : 'by this franchise'} for ${j.honorees.join(' / ')}`).join('; ')}.` };
}

/** Preserve imported 00 and subsequent string assignments despite the legacy numeric player column. */
export function recordedJerseyNumber(save: SaveHandle, teamId: string, playerId: string): string | null {
  const numeric = save.db.select().from(player).where(eq(player.personId, playerId)).get()?.jerseyNumber;
  if (numeric === null || numeric === undefined) return null;
  const settings = savedSettingsIfAny(save);
  const assigned = (settings?.jerseyAssignments as Record<string, string | null> | undefined)?.[`${teamId}:${playerId}`];
  if (assigned !== null && assigned !== undefined && Number(assigned) === numeric) return assigned;
  const imported = numeric === 0 ? readLeagueHistoryBaseline(save)?.grandfathered.find(g => g.playerId === playerId && g.teamId === teamId && Number(g.number) === numeric) : undefined;
  return imported?.number ?? String(numeric);
}
