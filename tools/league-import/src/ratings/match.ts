// tools/league-import/src/ratings/match.ts
import { BUCKET_OF, bucketFor, type Bucket } from './buckets.js';
import { TEAMS } from '../teams.js';

/**
 * `NAME_TEAM` is spec §8.1's "unique normalised match": a unique normalised NAME league-wide, or a
 * unique name+team when the name is shared. The label is kept for the dataset's sake.
 */
export type MatchClass = 'NAME_TEAM' | 'REVIEW_MAP' | 'UNMATCHED';

export interface PositionMismatch {
  playerId: string;
  /** The CSV's position cell as written, trimmed and upper-cased: "G", "G-F", "PG". */
  csvPosition: string;
  /** Every bucket that cell admits. A compound like "G-F" admits two. */
  csvBuckets: Bucket[];
  /** The roster `positions[0]` the bucket was actually assigned from. */
  rosterPosition: string;
  rosterBucket: Bucket;
}

/**
 * Position vocabulary the CSV may use, mapped to buckets.
 *
 * The published file does NOT use the five-value enum. Observed in the 2025-26 export: `G` (212),
 * `F` (162), `C` (57), blank (57), `G-F` (49), `F-C` (45) — already bucket-level, which lines up
 * exactly with §6.2's three buckets. The five-value keys are kept because the roster source uses them
 * and a future export might too; an unknown token resolves to nothing and is counted, never guessed.
 */
export const CSV_POSITION_BUCKET: Readonly<Record<string, Bucket>> = { ...BUCKET_OF, G: 'G', F: 'F' };

/**
 * Every bucket the CSV `position` cell admits, or undefined when none of its tokens resolve.
 *
 * Spec §6.2 makes this column a cross-check only; it never assigns a bucket. A compound cell is read
 * as a SET rather than reduced to its first token: "G-F" is the file saying "guard or forward", so a
 * roster listing that player at SF agrees with it, and flagging that as a disagreement would bury the
 * reviewer in tweeners. A flag is earned only when the roster's bucket is in none of the admitted
 * ones — "G-F" against a roster C, say — which is the case worth a human's attention.
 */
export function csvPositionBuckets(raw: string | undefined): { token: string; buckets: Bucket[] } | undefined {
  const token = raw?.trim().toUpperCase();
  if (token === undefined || token === '') return undefined;
  const buckets: Bucket[] = [];
  for (const part of token.split(/[-/]/)) {
    const k = part.trim();
    if (!Object.hasOwn(CSV_POSITION_BUCKET, k)) continue;
    const b = CSV_POSITION_BUCKET[k]!;
    if (!buckets.includes(b)) buckets.push(b);
  }
  return buckets.length === 0 ? undefined : { token, buckets };
}

export interface MatchablePlayer {
  id: string;
  name: string;
  teamId: string;
  /** Baseline-season minutes, used to decide who counts toward the match rate. */
  qualifiedMinutes: number;
  /**
   * The roster-sourced `positions` field `assignBuckets` ranks on. Supplied, the CSV's own position
   * column is cross-checked against it (spec §6.2); omitted, the player is simply not cross-checked.
   * Optional so every existing caller and test compiles unchanged.
   */
  positions?: readonly string[];
}

export interface ReviewEntry {
  csvName: string;
  csvTeam: string;
  playerId: string;
  reason: string;
}

export interface MatchResult {
  byPlayerId: Map<string, { rowIndex: number; match: Exclude<MatchClass, 'UNMATCHED'> }>;
  unmatchedPlayerIds: string[];
  /** Players claimed by two or more CSV rows at the same precedence level; neither row is used. */
  conflictedPlayerIds: string[];
  csvRowsWithoutPlayer: number[];
  /** CSV row indexes whose name+team hit two or more league players; never resolved, reporting only. */
  ambiguousRows: number[];
  /**
   * Spec §6.2 cross-check: the CSV's position disagrees with the bucket the roster assigned.
   * Reporting only — never rejects a match, never changes a bucket. Sorted by player id.
   */
  positionMismatches: PositionMismatch[];
  /**
   * Matched players whose CSV or roster position fell outside the five-value enum, so no comparison
   * was possible. Counted rather than dropped: without it an empty `positionMismatches` could mean
   * "no disagreements" or "the position vocabulary changed and nothing compared", which are opposite
   * findings. Read it against `counts.NAME_TEAM + counts.REVIEW_MAP`.
   */
  positionUnresolved: number;
  matchRate: number;
}

/** Spec §10 default A3: abort below this share of qualified players matched. */
export const MIN_MATCH_RATE = 0.9;
/** Minutes in the baseline season to count toward the match rate (mirrors QUALIFIED_MINUTES). */
export const MATCH_RATE_MINUTES = 800;

const SUFFIX = /\s+(jr|sr|i{2,3}|iv|v)$/;

export function normalizeName(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(SUFFIX, '')
    .trim();
}

const TEAM_BY_CODE = new Map<string, string>();
for (const t of TEAMS) {
  TEAM_BY_CODE.set(t.id.toUpperCase(), t.id);
  TEAM_BY_CODE.set(t.bbref.toUpperCase(), t.id);
  TEAM_BY_CODE.set(t.bsl.toUpperCase(), t.id);
}

export function resolveTeam(code: string): string {
  const hit = TEAM_BY_CODE.get(code.trim().toUpperCase());
  if (hit === undefined) throw new Error(`Unknown team code in CSV: ${code}`);
  return hit;
}

const key = (name: string, teamId: string) => `${normalizeName(name)}@${teamId}`;

export function matchPlayers(args: {
  rows: readonly ReadonlyMap<string, string>[];
  players: readonly MatchablePlayer[];
  reviewMap: readonly ReviewEntry[];
}): MatchResult {
  const { rows, players, reviewMap } = args;
  const playerIds = new Set(players.map((p) => p.id));
  for (const e of reviewMap) {
    if (!playerIds.has(e.playerId)) throw new Error(`Review map has an unknown player id: ${e.playerId} (${e.csvName})`);
  }

  // Index players by normalised NAME, and separately by name + team for the tie-break.
  //
  // Name first, team only to disambiguate, because the CSV's `team` is the player's team in the
  // BASELINE season while `teamId` is their team on the CURRENT roster. Requiring both to agree
  // misses every player who moved over the offseason: measured against the real 2025-26 export that
  // is 76 of the 314 qualified players — Giannis to MIA, Orrin Ashvale to PHI, LaMelo to MIN — and it
  // puts the match rate at 75.5%, below the 90% floor, so the import can never run. Keying on name
  // alone gives 99.7% with zero ambiguous rows. This is still the "unique hit against the league's
  // players" spec §8.1 asks for and is still fail-closed: a name held by two league players is never
  // guessed, and two rows claiming one player still conflict and are both discarded.
  const byNameKey = new Map<string, MatchablePlayer[]>();
  const byKey = new Map<string, MatchablePlayer[]>();
  for (const p of players) {
    const nk = normalizeName(p.name);
    (byNameKey.get(nk) ?? byNameKey.set(nk, []).get(nk)!).push(p);
    const k = key(p.name, p.teamId);
    (byKey.get(k) ?? byKey.set(k, []).get(k)!).push(p);
  }

  const reviewByKey = new Map<string, ReviewEntry>();
  for (const e of reviewMap) {
    const teamId = resolveTeam(e.csvTeam);
    const k = key(e.csvName, teamId);
    const prior = reviewByKey.get(k);
    if (prior !== undefined) {
      throw new Error(
        `Review map has a duplicate entry for "${e.csvName}" (${teamId}): player ids ${prior.playerId} and ${e.playerId}`,
      );
    }
    reviewByKey.set(k, e);
  }

  const byPlayerId: MatchResult['byPlayerId'] = new Map();
  const reviewHits = new Map<string, number[]>();
  const nameHits = new Map<string, number[]>();
  const claim = (m: Map<string, number[]>, id: string, row: number) => {
    (m.get(id) ?? m.set(id, []).get(id)!).push(row);
  };
  const csvRowsWithoutPlayer: number[] = [];
  const ambiguousRows: number[] = [];

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const rawName = r.get('player_name') ?? '';
    const teamId = resolveTeam(r.get('team') ?? '');
    const review = reviewByKey.get(key(rawName, teamId));
    if (review) {
      claim(reviewHits, review.playerId, i);
      continue;
    }
    const sameName = byNameKey.get(normalizeName(rawName)) ?? [];
    if (sameName.length === 1) {
      claim(nameHits, sameName[0]!.id, i);
    } else if (sameName.length === 0) {
      csvRowsWithoutPlayer.push(i);
    } else {
      // The name is shared, so team decides — and only when it leaves exactly one. Two players of the
      // same name on the same team is for the review map, never a guess (spec §8.1).
      const tie = sameName.filter((p) => p.teamId === teamId);
      if (tie.length === 1) claim(nameHits, tie[0]!.id, i);
      else ambiguousRows.push(i);
    }
  }

  // Two rows competing for one player at the same precedence level is a conflict: use neither.
  // A review-map hit outranks name+team hits for the same player; that is not a conflict.
  const conflictedPlayerIds: string[] = [];
  for (const [id, rowsHit] of reviewHits) {
    if (rowsHit.length === 1) byPlayerId.set(id, { rowIndex: rowsHit[0]!, match: 'REVIEW_MAP' });
    else conflictedPlayerIds.push(id);
  }
  for (const [id, rowsHit] of nameHits) {
    if (reviewHits.has(id)) continue;
    if (rowsHit.length === 1) byPlayerId.set(id, { rowIndex: rowsHit[0]!, match: 'NAME_TEAM' });
    else conflictedPlayerIds.push(id);
  }

  // Spec §6.2 cross-check. Deliberately after byPlayerId is final, and deliberately feeding nothing
  // back into it: this loop reads, counts and reports. Only matched players are checked, because an
  // unmatched player has no CSV row and a row without a player has no roster position.
  const positionMismatches: PositionMismatch[] = [];
  let positionUnresolved = 0;
  const playerById = new Map(players.map((p) => [p.id, p]));
  for (const [id, hit] of byPlayerId) {
    const pl = playerById.get(id)!;
    const rosterPosition = pl.positions?.[0];
    // No roster position at all is an intended condition (§6.2 routes that player to LEAGUE ranking)
    // and leaves nothing to cross-check, so it is skipped WITHOUT counting as unresolved.
    if (rosterPosition === undefined) continue;
    const rosterBucket = bucketFor(pl.positions);
    const csv = csvPositionBuckets(rows[hit.rowIndex]!.get('position'));
    // Either side unreadable: counted, so an empty mismatch list stays falsifiable. 57 rows of the
    // 2025-26 export carry a blank position, so this count is expected to be non-zero in practice.
    if (rosterBucket === 'LEAGUE' || csv === undefined) {
      positionUnresolved++;
      continue;
    }
    if (csv.buckets.includes(rosterBucket)) continue;
    positionMismatches.push({ playerId: id, csvPosition: csv.token, csvBuckets: csv.buckets, rosterPosition, rosterBucket });
  }
  // Map iteration order is insertion order over two precedence passes: deterministic, but not
  // meaningful here. Sort so the manifest reads as a reviewable list.
  positionMismatches.sort((a, b) => (a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0));

  const unmatchedPlayerIds = players.filter((p) => !byPlayerId.has(p.id)).map((p) => p.id);
  const qualified = players.filter((p) => p.qualifiedMinutes >= MATCH_RATE_MINUTES);
  const matchedQualified = qualified.filter((p) => byPlayerId.has(p.id)).length;
  const matchRate = qualified.length === 0 ? 1 : matchedQualified / qualified.length;

  return {
    byPlayerId, unmatchedPlayerIds, conflictedPlayerIds, csvRowsWithoutPlayer, ambiguousRows,
    positionMismatches, positionUnresolved, matchRate,
  };
}
