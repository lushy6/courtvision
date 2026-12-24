'use client';

import { useEffect, useRef, useState } from 'react';
import { teamColor } from '../lib/teams';

/**
 * Team logos ship in public/team-logos; headshots use the local media cache
 * (filled by `npm run media -w @nba/web`). Images degrade gracefully to initials,
 * so a missing file or an empty cache never shows a broken image.
 */

const initials = (name: string) => name.split(/\s+/).filter(Boolean).map((w) => w[0]).slice(0, 2).join('').toUpperCase();

/** Catches images that failed before hydration (onError fired before React attached). */
function useBrokenCheck(onBroken: () => void) {
  const ref = useRef<HTMLImageElement>(null);
  useEffect(() => {
    const img = ref.current;
    if (img && img.complete && img.naturalWidth === 0) onBroken();
  }, [onBroken]);
  return ref;
}

export function PlayerPhoto({ id, name, teamId, size: requestedSize = 32, className = '' }: { id: string; name: string; teamId?: string | null | undefined; size?: number; className?: string }) {
  const size = Math.max(4, Math.round(requestedSize * 1.2 / 4) * 4);
  const sources = [`/media/players/${encodeURIComponent(id)}.png`, `/media/players/${encodeURIComponent(id)}.jpg`];
  const [step, setStep] = useState(0);
  const next = () => setStep((s) => s + 1);
  const ref = useBrokenCheck(next);
  const box = { width: size, height: size };
  if (step >= sources.length) {
    return <span aria-hidden="true" style={{ ...box, backgroundColor: teamId ? teamColor(teamId) : undefined, fontSize: Math.max(10, size * 0.36) }}
      className={`player-photo inline-grid shrink-0 place-items-center rounded-full bg-raised font-display font-semibold tracking-wide text-fg ring-1 ring-white/15 shadow-[inset_0_1px_0_rgba(255,255,255,.07)] ${className}`}>{initials(name)}</span>;
  }
  // ESPN headshots are wide transparent cut-outs; crop to the face and sit them on a neutral disc.
  return <img ref={ref} key={sources[step]} src={sources[step]} alt="" aria-hidden="true" width={size} height={size} loading="lazy" decoding="async" onError={next} draggable={false}
    style={box} className={`player-photo shrink-0 rounded-full bg-raised object-cover object-[50%_18%] ring-1 ring-white/15 shadow-[inset_0_1px_0_rgba(255,255,255,.07)] ${className}`} />;
}

export function TeamLogo({ id, size: requestedSize = 24, className = '' }: { id: string; size?: number; className?: string }) {
  const size = Math.max(4, Math.round(requestedSize * 1.2 / 4) * 4);
  const [broken, setBroken] = useState(false);
  const ref = useBrokenCheck(() => setBroken(true));
  if (broken) {
    return <span aria-hidden="true" style={{ width: size * 1.6, height: size * 0.8, backgroundColor: teamColor(id), fontSize: Math.max(9, size * 0.38) }}
      className={`inline-grid shrink-0 place-items-center rounded font-bold tracking-wide text-fg ring-1 ring-white/15 ${className}`}>{id}</span>;
  }
  const logo = <img ref={ref} src={`/team-logos/${encodeURIComponent(id)}.svg`} alt="" aria-hidden="true" width={size} height={size} onError={() => setBroken(true)} draggable={false}
    style={{ width: size, height: size }} className={`shrink-0 object-contain ${className}`} />;
  return size >= 24 ? <span className="glass-flat inline-grid shrink-0 place-items-center rounded-[var(--radius-control)] p-1">{logo}</span> : logo;
}

/** Conference emblem (original mark): compass-arrow shield, steel for East, clay for West. */
export function ConferenceBadge({ conference, size = 22 }: { conference: string; size?: number }) {
  const east = conference.toUpperCase().startsWith('E');
  const color = east ? '#8fb0d6' : '#d39a6e';
  return <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.14em]" style={{ color }}>
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinejoin="round">
      <path d="M12 2.5l8 3v6.5c0 5-3.5 8.3-8 9.5-4.5-1.2-8-4.5-8-9.5V5.5z" fill={`${color}1f`} />
      <path d={east ? 'M8 12h8m-3-3.2L16 12l-3 3.2' : 'M16 12H8m3-3.2L8 12l3 3.2'} strokeLinecap="round" />
    </svg>{east ? 'East' : 'West'}
  </span>;
}

/** Official league and League Cup marks (local assets). */
export function LeagueLogo({ size = 40, className = '' }: { size?: number; className?: string }) {
  return <img src="/awards/league-logo.svg" alt="League" width={Math.round(size * 0.58)} height={size} className={`flex-none object-contain ${className}`} draggable={false} />;
}
export function CupLogo({ height = 56, className = '' }: { height?: number; className?: string }) {
  return <img src="/awards/cup-logo.svg" alt="League Cup" style={{ height, width: 'auto' }} className={`flex-none object-contain ${className}`} draggable={false} />;
}
