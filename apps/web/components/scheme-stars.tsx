import type { FreeAgencyDto } from '@nba/server/api';
import { label } from '../lib/format';

export function SchemeStars({ stars, scheme }: { stars: number | null; scheme: FreeAgencyDto['offensiveScheme'] }) {
  if (stars == null) return <span className="text-xs text-muted" title="Playstyle fit unavailable">—</span>;
  const description = `${stars} of 5 stars for ${scheme ? label(scheme) : 'offensive fit'}`;
  return <span className="inline-flex gap-0.5 whitespace-nowrap" role="img" aria-label={description} title={description}>
    <span aria-hidden="true" className="text-ochre">{'★'.repeat(stars)}</span>
    <span aria-hidden="true" className="text-muted">{'☆'.repeat(5 - stars)}</span>
  </span>;
}
