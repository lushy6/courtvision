import type { SaveHandle } from '@nba/schema';
import { readNamespace, writeNamespace } from '../../save/namespaceStore.js';

/**
 * In-season coaching adjustments — persisted state (Step 1; a GAME convention, user-approved 2026-11-18).
 *
 * Each team's coach keeps an immutable base plan (scheme, pace, shot mix, coverage, rotation identity). The
 * weekly review stores only an ACTIVE DELTA LAYER on top of it: at most one step per lever away from the base,
 * never cumulative. Every change records when it was applied, the team's cumulative stats at that moment (so
 * it is later judged only on games played since), and a reason. Full-GM user teams get a pending suggestion
 * instead of an applied change.
 *
 * Storage: the current season lives in the `save_namespace` row `coachingAdjustments` (the GATE-8 side table),
 * written inside the day's transaction, so a failed or rolled-back day restores it exactly. At season rollover
 * the finished season's log moves, unchanged, to `archive:coachingAdjustments:<season>` and the hot row resets,
 * so the weekly write never grows with seasons played.
 */
export const ADJUSTMENT_STATE_VERSION = 1;

export const TACTICAL_LEVERS = ['TEMPO', 'SHOT_MIX', 'PNR_COVERAGE', 'PNR_HUNT', 'HELP', 'TRANSITION'] as const;
export const ROTATION_LEVERS = ['ROTATION_SIZE', 'AGE_TILT'] as const;
export type TacticalLever = (typeof TACTICAL_LEVERS)[number];
export type RotationLever = (typeof ROTATION_LEVERS)[number];
export type Lever = TacticalLever | RotationLever;
export const LEVERS: readonly Lever[] = [...TACTICAL_LEVERS, ...ROTATION_LEVERS];
export const isTacticalLever = (l: Lever): l is TacticalLever => (TACTICAL_LEVERS as readonly string[]).includes(l);

/** Ordinal levers move one step from base (−1 | +1); PNR_COVERAGE, HELP and TRANSITION name a setting; PNR_HUNT is on/off. */
export type LeverValue = -1 | 1 | 'SWITCH_ALL' | 'BLITZ_AND_RECOVER' | 'DROP' | 'ICE_SIDE_PNR' | 'HIGH_HEDGE' | 'STAY_HOME' | 'NAIL_HELP' | 'PUSH' | 'SET' | boolean;

/** Cumulative team totals at a moment; differences between two snapshots give a "games since" window. */
export interface TeamStatSnapshot {
  gp: number; w: number; l: number;
  pts: number; oppPts: number;
  fga: number; fg3a: number; fg3m: number; tov: number;
  oppFga: number; oppFg3a: number; oppFg3m: number;
  poss: number;
}

export interface ActiveAdjustment {
  lever: Lever;
  value: LeverValue;
  appliedOn: string;
  /** Team games played (gp) when the change was applied: the post-change evidence window starts here. */
  appliedAtGp: number;
  snapshot: TeamStatSnapshot;
  trigger: string;
  reason: string;
}

export interface PendingSuggestion {
  lever: Lever;
  value: LeverValue;
  suggestedOn: string;
  trigger: string;
  reason: string;
}

export interface TeamAdjustmentState {
  coachId: string | null;
  active: Partial<Record<Lever, ActiveAdjustment>>;
  lastReviewOn: string | null;
  /** Rotation identity at the last review (top-3 by minutes, ≥15 MPG players, multi-week injuries) for invalidation. */
  rosterSignature: string | null;
  pendingSuggestion: PendingSuggestion | null;
  /** Set when the team's regular season ends: these active deltas are its postseason baseline. */
  frozenOn: string | null;
  /** Cumulative snapshots at the last reviews (oldest first, at most RECENT_REVIEWS): the rolling ~10-game window. */
  recent: { date: string; snapshot: TeamStatSnapshot }[];
}
export const RECENT_REVIEWS = 3;

export type AdjustmentEventKind = 'APPLY' | 'REVERT' | 'FLIP' | 'SUGGEST' | 'ACCEPT_SUGGESTION' | 'FREEZE' | 'COACH_CHANGE';
export interface AdjustmentEvent {
  id: string;
  teamId: string;
  coachId: string | null;
  date: string;
  kind: AdjustmentEventKind;
  lever: Lever | null;
  from: LeverValue | null;
  to: LeverValue | null;
  trigger: string;
  reason: string;
}

export interface CoachingAdjustmentsDoc {
  version: typeof ADJUSTMENT_STATE_VERSION;
  season: number;
  teams: Record<string, TeamAdjustmentState>;
  log: AdjustmentEvent[];
}

const KEY = 'coachingAdjustments' as const;
const ARCHIVE = (season: number) => `archive:${KEY}:${season}`;

export const emptyTeamState = (coachId: string | null = null): TeamAdjustmentState =>
  ({ coachId, active: {}, lastReviewOn: null, rosterSignature: null, pendingSuggestion: null, frozenOn: null, recent: [] });
export const emptyDoc = (season: number): CoachingAdjustmentsDoc => ({ version: ADJUSTMENT_STATE_VERSION, season, teams: {}, log: [] });

function valid(v: unknown): v is CoachingAdjustmentsDoc {
  const d = v as CoachingAdjustmentsDoc | undefined;
  return !!d && d.version === ADJUSTMENT_STATE_VERSION && Number.isInteger(d.season) && !!d.teams && typeof d.teams === 'object' && Array.isArray(d.log);
}

/** The season's shared, deep-frozen document (treat copy-on-write). Another season's row reads as empty. */
export function readAdjustments(save: SaveHandle, season: number): CoachingAdjustmentsDoc {
  const v = readNamespace(save, KEY);
  return valid(v) && v.season === season ? v : emptyDoc(season);
}

/** One team's state for the season (empty when never reviewed). */
export function teamAdjustments(save: SaveHandle, season: number, teamId: string): TeamAdjustmentState {
  return readAdjustments(save, season).teams[teamId] ?? emptyTeamState();
}

/**
 * Write the season document inside the caller's transaction. A document for a newer season first archives the
 * previous season's (so a rollover never loses a finished season's log); writing an older season is refused.
 */
export function writeAdjustments(save: SaveHandle, doc: CoachingAdjustmentsDoc): void {
  if (!valid(doc)) throw new Error('Invalid coaching adjustments document');
  const stored = readNamespace(save, KEY);
  if (valid(stored) && stored.season !== doc.season) {
    if (doc.season < stored.season) throw new Error(`Refusing to overwrite ${stored.season} coaching adjustments with ${doc.season}`);
    archiveSeason(save, stored);
  }
  writeNamespace(save, KEY, doc);
}

function archiveSeason(save: SaveHandle, doc: CoachingAdjustmentsDoc): void {
  save.sqlite.prepare('INSERT INTO save_namespace(key,doc) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET doc=excluded.doc')
    .run(ARCHIVE(doc.season), JSON.stringify(doc));
}

/** A finished season's archived document (history views), or undefined. */
export function archivedAdjustments(save: SaveHandle, season: number): CoachingAdjustmentsDoc | undefined {
  const row = save.sqlite.prepare('SELECT doc FROM save_namespace WHERE key=?').get(ARCHIVE(season)) as { doc: string } | undefined;
  if (!row) return undefined;
  const v = JSON.parse(row.doc) as unknown;
  return valid(v) ? v : undefined;
}

/** Copy-on-write update of one team's state plus appended log events; returns the written document. */
export function updateTeamAdjustments(save: SaveHandle, season: number, teamId: string,
  update: (state: TeamAdjustmentState) => TeamAdjustmentState, events: readonly AdjustmentEvent[] = []): CoachingAdjustmentsDoc {
  const doc = readAdjustments(save, season);
  const next: CoachingAdjustmentsDoc = { ...doc, teams: { ...doc.teams, [teamId]: update(doc.teams[teamId] ?? emptyTeamState()) }, log: events.length ? [...doc.log, ...events] : doc.log };
  writeAdjustments(save, next);
  return next;
}

/** Cumulative difference `b − a`: the evidence window since a change was applied. */
export function snapshotDelta(a: TeamStatSnapshot, b: TeamStatSnapshot): TeamStatSnapshot {
  const out = {} as TeamStatSnapshot;
  for (const k of Object.keys(b) as (keyof TeamStatSnapshot)[]) out[k] = b[k] - (a[k] ?? 0);
  return out;
}
