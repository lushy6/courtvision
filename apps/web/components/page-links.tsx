import Link from 'next/link';

export type PageLink = { href: string; label: string };

const pill = 'press inline-flex min-h-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-white/[.08] bg-white/[.04] px-3.5 py-1.5 text-[13px] font-medium text-soft hover:border-white/[.16] hover:bg-white/[.08] hover:text-fg';
const Chevron = () => <svg aria-hidden="true" viewBox="0 0 12 12" className="h-3 w-3 opacity-60"><path d="M4.5 2.5 8 6l-3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>;

/** Related-screen shortcuts as quiet pill buttons (replaces "Screen → · Screen →" text links). */
export function PageLinks({ links, label = 'Related screens', className = '' }: { links: PageLink[]; label?: string; className?: string }) {
  return <nav aria-label={label} className={`flex flex-wrap items-center gap-2 ${className}`}>
    {links.map((l) => <Link key={l.href} href={l.href} className={pill}>{l.label}<Chevron /></Link>)}
  </nav>;
}

/** Single in-page shortcut in the same pill style. */
export function PillLink({ href, children, className = '' }: { href: string; children: React.ReactNode; className?: string }) {
  return <Link href={href} className={`${pill} ${className}`}>{children}<Chevron /></Link>;
}
