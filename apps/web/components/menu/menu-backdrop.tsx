import Link from 'next/link';
import type { ReactNode } from 'react';

/** Full-window title frame over the shared neutral steel backdrop. */
export function MenuBackdrop({ children }: { teamId?: string | null; children: ReactNode }) {
  return <div className="relative min-h-dvh overflow-hidden bg-transparent">{children}</div>;
}

export function MenuHeader({ title, back = '/menu', aside }: { title: string; back?: string; aside?: ReactNode }) {
  return <header className="flex items-center justify-between gap-6 px-10 pt-9 pb-6">
    <div className="flex items-center gap-5">
      <Link href={back} className="press grid h-10 w-10 place-items-center rounded-full border border-line-strong text-soft hover:border-soft hover:text-fg" aria-label="Back">
        <svg aria-hidden="true" viewBox="0 0 16 16" className="h-4 w-4"><path d="M10 3 5 8l5 5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </Link>
      <h1 className="font-display text-4xl font-semibold uppercase tracking-[0.04em] text-fg">{title}</h1>
    </div>
    {aside}
  </header>;
}
