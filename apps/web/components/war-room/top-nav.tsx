'use client';

import Link from 'next/link';
import { navigationVisible } from '../../lib/navigation-visibility';
import { usePathname } from 'next/navigation';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { useNotifyOnIncrease, useOpenCloseSound } from '../../lib/sound';

type NavLink = { title: string; href: string; count?: number; sub?: string };

/** League-wide screens. */
const LEAGUE: readonly NavLink[] = [
  { title: 'Standings', href: '/standings', sub: 'Conference and division standings' },
  { title: 'Player stats', href: '/stats', sub: 'Per-game averages, totals and advanced stats' },
  { title: 'Playoffs', href: '/playoffs', sub: 'Play-in, bracket and series' },
  { title: 'League Cup', href: '/cup', sub: 'Group standings and knockout bracket' },
  { title: 'All-Star', href: '/all-star', sub: 'Weekend dates, rosters and game results' },
  { title: 'Awards', href: '/awards', sub: 'Races, ballots and winners' },
  { title: 'History', href: '/history', sub: 'Champions, archives and records' },
  { title: 'Insider feed', href: '/media', sub: 'League news and reactions' },
];

/** Front-office work: deals, your GM ledger and the draft/offseason calendar. */
const FRONT_OFFICE: readonly NavLink[] = [
  { title: 'Decision Center', href: '/offseason#decision-center', sub: 'Options, restricted rights and prospect deadlines' },
  { title: 'Free agency', href: '/free-agency', sub: 'Unsigned players and legal offers' },
  { title: 'Cap-space worksheet', href: '/offseason/cap-plan', sub: 'Plan cap space, options and signings' },
  { title: 'Coaching staff', href: '/coaching', sub: 'Head coach, philosophy and hiring market' },
  { title: 'Trade machine', href: '/trades', sub: 'Build deals, finder and trading block' },
  { title: 'GM profile', href: '/gm-profile', sub: 'Career record, reputation and achievements' },
  { title: 'Draft lottery', href: '/draft-lottery', sub: 'Odds, results and first-round order' },
  { title: 'Draft board', href: '/draft', sub: 'Prospects, scouting and draft projections' },
  { title: 'Draft room', href: '/draft/room', sub: 'On the clock, selections and order' },
  { title: 'Offseason checklist', href: '/offseason', sub: 'Readiness and team options' },
];

const teamLinks = (id: string): NavLink[] => [
  { title: 'Roster', href: `/teams/${id}`, sub: 'Players, ratings and contracts' },
  { title: 'Schedule', href: `/teams/${id}/schedule`, sub: 'Results and upcoming games' },
  { title: 'Game plan', href: `/teams/${id}/tactics`, sub: 'Tactics and minutes' },
  { title: 'Cap sheet', href: `/teams/${id}/cap-sheet`, sub: 'Contracts, exceptions and extensions' },
  { title: 'Draft picks', href: `/teams/${id}/picks`, sub: 'Owned and traded picks' },
];

const linkClass = (active: boolean) =>
  `header-nav-control press inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-[13px] 2xl:px-2.5 font-medium ${active ? 'bg-white/10 text-fg' : 'text-muted hover:bg-white/5 hover:text-soft'}`;

/** Five top-level destinations: Home, Team, League, Front Office, Inbox. Sub-screens live in the menus. */
export function TopNav({ unread, teamId, offseasonActive = false, phase }: { unread: number; teamId: string | null; offseasonActive?: boolean; phase?: string | undefined }) {
  const pathname = usePathname().toLowerCase();
  useNotifyOnIncrease(unread);
  const isActive = (href: string) => pathname === href.toLowerCase();
  const item = ({ title, href, count }: NavLink) => {
    const active = isActive(href);
    return <Link key={href} href={href} prefetch={false} aria-current={active ? 'page' : undefined} className={linkClass(active)}>
      {title}
      {count ? <span aria-label={`${count} unread`} className="min-w-5 rounded-full bg-ochre px-1.5 text-center text-[11px] font-bold leading-[18px] text-bg">{count}</span> : null}
    </Link>;
  };
  return <nav aria-label="Screens" className="flex max-w-full shrink-0 flex-wrap items-center gap-1 xl:flex-nowrap">
    {item({ title: 'Home', href: '/' })}
    {teamId && <GroupMenu label="Team" links={teamLinks(teamId)} pathname={pathname} isActive={isActive} />}
    <GroupMenu label="League" links={LEAGUE} pathname={pathname} isActive={isActive} />
    <GroupMenu label="Front Office" links={FRONT_OFFICE.filter(link => navigationVisible(link.href, phase))} pathname={pathname} isActive={isActive} />
    {offseasonActive && teamId && <Link href="/offseason#decision-center" prefetch={false} className="badge warning" aria-label="Review offseason decisions">Decisions</Link>}
    {item({ title: 'Inbox', href: '/inbox', count: unread })}
  </nav>;
}

function GroupMenu({ label, links: group, pathname, isActive }: { label: string; links: readonly NavLink[]; pathname: string; isActive: (href: string) => boolean }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const current = group.find((l) => isActive(l.href));
  const links = () => [...(root.current?.querySelectorAll<HTMLAnchorElement>('[data-offseason-link]') ?? [])];

  // Close on navigation and on any pointer press outside the group.
  useEffect(() => { setOpen(false); }, [pathname]);
  useOpenCloseSound(open);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [open]);

  const focusLink = (index: number) => {
    const all = links();
    all[(index + all.length) % all.length]?.focus();
  };
  const onButtonKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    setOpen(true);
    // The panel becomes visible on this render; focus once it is laid out.
    requestAnimationFrame(() => focusLink(e.key === 'ArrowDown' ? 0 : -1));
  };
  const onPanelKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const all = links();
    const at = all.indexOf(document.activeElement as HTMLAnchorElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); focusLink(at + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); focusLink(at - 1); }
    else if (e.key === 'Home') { e.preventDefault(); focusLink(0); }
    else if (e.key === 'End') { e.preventDefault(); focusLink(-1); }
  };
  const onGroupKey = (e: KeyboardEvent<HTMLDivElement>) => {
    // preventDefault tells the pause menu (Esc) that this key press was already handled.
    if (e.key === 'Escape' && open) { e.preventDefault(); setOpen(false); button.current?.focus(); }
  };

  return <div ref={root} className="relative" onKeyDown={onGroupKey}
    onBlur={(e) => { if (open && !root.current?.contains(e.relatedTarget as Node | null)) setOpen(false); }}>
    <button ref={button} type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen((v) => !v)} onKeyDown={onButtonKey}
      aria-current={current ? 'true' : undefined} title={current ? `${label}: ${current.title}` : undefined}
      className={`${linkClass(!!current)} cursor-pointer border-0 bg-transparent`}>
      {label}
      <svg aria-hidden="true" viewBox="0 0 12 12" className={`h-3 w-3 transition-transform duration-200 ease-out ${open ? 'rotate-180' : ''}`}>
        <path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
    <div id={id} hidden={!open} onKeyDown={onPanelKey}
      className="enter-pop absolute left-0 top-full z-40 mt-1.5 w-72 origin-top-left rounded-[var(--radius-panel)] border border-[var(--glass-edge)] bg-[#1c1c1f] p-1.5 shadow-[0_0.75rem_2rem_rgb(0_0_0/.55)]">
      <ul className="m-0 list-none p-0">
        {group.map(({ title, href, sub }) => {
          const active = isActive(href);
          return <li key={href}>
            <Link href={href} prefetch={false} data-offseason-link="" aria-current={active ? 'page' : undefined} onClick={() => setOpen(false)}
              className={`press block rounded-md px-3 py-2 focus-visible:bg-white/5 ${active ? 'bg-white/10' : 'hover:bg-white/5'}`}>
              <span className={`block text-[13px] font-medium ${active ? 'text-fg' : 'text-soft'}`}>{title}</span>
              <span className="block text-[11px] text-muted">{sub}</span>
            </Link>
          </li>;
        })}
      </ul>
    </div>
  </div>;
}
