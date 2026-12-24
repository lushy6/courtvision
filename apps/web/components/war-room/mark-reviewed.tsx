'use client';

import { useTransition } from 'react';
import { markReadAction } from '../../lib/actions';

/** Recap "Mark reviewed": the existing inbox read state; separate from opening the box score. */
export function MarkReviewedButton({ id, label }: { id: string; label: string }) {
  const [pending, start] = useTransition();
  return <button type="button" disabled={pending} aria-label={`Mark reviewed: ${label}`}
    className="min-h-6 rounded-md border-transparent bg-transparent px-1.5 py-0.5 text-[11px] font-medium text-soft hover:bg-white/[.06] hover:text-fg"
    onClick={() => start(() => markReadAction(id))}>{pending ? '…' : 'Mark reviewed'}</button>;
}
