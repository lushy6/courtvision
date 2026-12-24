/**
 * Position buckets for percentile standardisation (spec §6.2).
 *
 * Three buckets rather than five: only ~314 players clear the qualified-minutes bar, and the smallest
 * five-way bucket holds 52, so a 95th percentile there would rest on about three players. Membership
 * comes from the roster-sourced `positions` field, never from the CSV's own position column.
 */

export type Bucket = 'G' | 'F' | 'C' | 'LEAGUE';

export const BUCKET_OF: Readonly<Record<string, Bucket>> = { PG: 'G', SG: 'G', SF: 'F', PF: 'F', C: 'C' };

/** Below this many qualified players a bucket is too thin to rank within and collapses to LEAGUE. */
export const MIN_BUCKET_SIZE = 40;

export function bucketFor(positions: readonly string[] | undefined): Bucket {
  const primary = positions?.[0];
  if (primary === undefined) return 'LEAGUE';
  return Object.hasOwn(BUCKET_OF, primary) ? BUCKET_OF[primary]! : 'LEAGUE';
}

/**
 * Assigns each player to a bucket, collapsing any G/F/C bucket with fewer than MIN_BUCKET_SIZE
 * qualified players to LEAGUE.
 *
 * `sizes` counts qualified players per bucket **before** collapsing, so `sizes.LEAGUE` does not
 * include players moved there by a collapse; post-collapse membership comes from `bucketOf`.
 * `sizes` and `collapsed` are therefore not interchangeable — an empty bucket has `sizes` below
 * `MIN_BUCKET_SIZE` yet is deliberately absent from `collapsed`, because it relocated nobody. Code detecting
 * a collapse must read `collapsed` or `bucketOf`, never compare `sizes` against the floor.
 *
 * A G/F/C bucket collapses when it has too few qualified players to rank within, regardless of how many
 * members it has. `collapsed` reports it only when it had members to relocate to LEAGUE; an empty bucket
 * is unrankable but moves nobody, so it is not reported.
 */
export function assignBuckets(args: {
  ids: readonly string[];
  positions: ReadonlyMap<string, readonly string[]>;
  qualified: ReadonlySet<string>;
}): { bucketOf: Map<string, Bucket>; sizes: Record<Bucket, number>; collapsed: Bucket[] } {
  const { ids, positions, qualified } = args;
  const provisional = new Map<string, Bucket>(ids.map((id) => [id, bucketFor(positions.get(id))]));

  const sizes: Record<Bucket, number> = { G: 0, F: 0, C: 0, LEAGUE: 0 };
  const members: Record<Bucket, number> = { G: 0, F: 0, C: 0, LEAGUE: 0 };
  for (const id of ids) {
    const b = provisional.get(id)!;
    members[b]++;
    if (qualified.has(id)) sizes[b]++;
  }

  // Unrankable: too few QUALIFIED players to support a percentile, regardless of how many members it has.
  // No `> 0` guard here: a bucket of 100 unqualified players is unrankable and its members must go to LEAGUE.
  const unrankable = new Set<Bucket>((['G', 'F', 'C'] as const).filter((b) => sizes[b] < MIN_BUCKET_SIZE));
  // Reported only when the collapse actually moved someone. An empty bucket is unrankable but relocates
  // nobody, so naming it in `collapsed` would describe an event that did not occur.
  const collapsed = (['G', 'F', 'C'] as const).filter((b) => unrankable.has(b) && members[b] > 0);
  const bucketOf = new Map<string, Bucket>();
  for (const id of ids) {
    const b = provisional.get(id)!;
    bucketOf.set(id, unrankable.has(b) ? 'LEAGUE' : b);
  }
  return { bucketOf, sizes, collapsed: [...collapsed] };
}
