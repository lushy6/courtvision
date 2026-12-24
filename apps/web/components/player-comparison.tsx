'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { TableScroll } from './ui';

export const COMPARISON_LIMIT = 3;

export function ComparePlayerButton({ name, selected, count, onToggle }: { name: string; selected: boolean; count: number; onToggle: () => void }) {
  return <button type="button" aria-label={`Compare ${name}`} aria-pressed={selected}
    disabled={!selected && count >= COMPARISON_LIMIT} onClick={onToggle}>
    {selected ? 'Added' : 'Compare'}
  </button>;
}

export type ComparisonPlayer = { id: string; name: string; href?: string; values: readonly ReactNode[] };

export function PlayerComparison({ title, fields, players, onRemove }: {
  title: string; fields: readonly string[]; players: readonly ComparisonPlayer[]; onRemove: (id: string) => void;
}) {
  if (!players.length) return null;
  return <section aria-label={title} className="mx-4 my-3 rounded-lg border border-line bg-white/[.025]">
    <div className="flex items-center justify-between gap-3 px-3 py-2">
      <h3 className="font-semibold text-fg">{title}</h3>
      <p role="status" className="text-xs text-muted">{players.length} of {COMPARISON_LIMIT} selected</p>
    </div>
    <TableScroll><table>
      <caption className="sr-only">{title}</caption>
      <thead><tr><th scope="col">Attribute</th>{players.map(p => <th key={p.id} scope="col">
        {p.href ? <Link href={p.href} className="hover:underline">{p.name}</Link> : p.name}
        <button type="button" className="ml-2" aria-label={`Remove ${p.name} from comparison`} onClick={() => onRemove(p.id)}>Remove</button>
      </th>)}</tr></thead>
      <tbody>{fields.map((field, index) => <tr key={field}><th scope="row">{field}</th>
        {players.map(p => <td key={p.id}>{p.values[index] ?? '—'}</td>)}
      </tr>)}</tbody>
    </table></TableScroll>
  </section>;
}
