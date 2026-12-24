'use client';

import { useEffect, useRef, useState } from 'react';
import { teamColor } from '../lib/teams';

export interface CoachPortraitProps {
  id: string; name: string; teamId?: string | null | undefined; headshotUrl?: string | undefined; playerId?: string | undefined; size?: number;
}

/** Stable identity details; changing teams only changes the sideline clothing. */
export function coachPortraitTraits(id: string) {
  let seed = 2166136261;
  for (const char of id) seed = Math.imul(seed ^ char.charCodeAt(0), 16777619) >>> 0;
  const next = (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
  return { skin: ['#f0c7a6', '#d9a478', '#bd8059', '#985f40', '#75452f', '#503526'][next(6)]!,
    hair: ['#29272a', '#4c3930', '#777471', '#b6b0a3'][next(4)]!,
    hairstyle: next(4), beard: next(3) === 0, glasses: next(4) === 0, quarterZip: next(3) === 0,
    faceWidth: 21 + next(5), ageLines: next(2) === 0 };
}

function SidelinePortrait({ id, teamId }: Pick<CoachPortraitProps, 'id' | 'teamId'>) {
  const t = coachPortraitTraits(id), color = teamId ? teamColor(teamId) : '#465062';
  return <svg viewBox="0 0 100 112" className="h-full w-full" aria-hidden="true">
    <rect width="100" height="112" fill="#3b3e47" />
    <path d="M5 112q0-30 31-32h28q31 2 31 32" fill={t.quarterZip ? color : '#303540'} />
    <path d="M40 73h20v19H40z" fill={t.skin} />
    <path d="M35 80l15 15 15-15-6 32H41z" fill="#dcdde0" />
    {t.quarterZip ? <path d="M33 81l17 12 17-12 8 31H25z" fill={color} /> : <>
      <path d="M34 80l16 15-10 17-12-21zm32 0L50 95l10 17 12-21z" fill="#424953" />
      <path d="M46 94h8l3 18H43z" fill={color} />
    </>}
    <ellipse cx="50" cy="48" rx={t.faceWidth} ry="32" fill={t.skin} />
    <ellipse cx="25" cy="50" rx="4" ry="7" fill={t.skin} /><ellipse cx="75" cy="50" rx="4" ry="7" fill={t.skin} />
    {t.hairstyle !== 0 && <path d={t.hairstyle === 1 ? 'M26 40Q18 9 50 12q32-1 24 28l-7-9-13-3-18-1-4 7z' : t.hairstyle === 2 ? 'M25 42q-6-32 26-32 32 0 24 32l-9-13q-15 5-31-2z' : 'M25 43V28q3-22 25-19 27-2 26 25l-7 8-4-13-29-4-4 20z'} fill={t.hair} />}
    <path d="M34 43l10-1m12 0 10 1" stroke={t.hair} strokeWidth="2" strokeLinecap="round" />
    <circle cx="39" cy="48" r="2" fill="#252125" /><circle cx="61" cy="48" r="2" fill="#252125" />
    {t.glasses && <g stroke="#38383b" strokeWidth="2" fill="none"><rect x="29" y="41" width="17" height="13" rx="4" /><rect x="54" y="41" width="17" height="13" rx="4" /><path d="M46 45h8" /></g>}
    <path d="M50 49l-3 12h6" fill="none" stroke="#714a38" strokeOpacity=".45" strokeLinecap="round" />
    {t.beard && <path d="M30 58q5 22 20 22t20-22l-8 8-12 3-12-3z" fill={t.hair} opacity=".85" />}
    <path d="M43 68q7 4 14 0" stroke="#694339" strokeWidth="1.5" fill="none" strokeLinecap="round" />
    {t.ageLines && <path d="M37 33h26M31 55l5 2m28 0 5-2" stroke="#714a38" strokeOpacity=".3" fill="none" />}
    <path d="M17 105h12" stroke={color} strokeWidth="3" strokeLinecap="round" />
  </svg>;
}

/** Suit lapels and a team-colour tie over a retired player's photo: same face, new job. */
function SidelineSuit({ teamId }: { teamId?: string | null | undefined }) {
  return <svg viewBox="0 0 100 40" preserveAspectRatio="none" className="-mb-px min-h-0 w-full flex-1" aria-hidden="true" data-suit>
    <path d="M0 40V18L30 4l20 36zM100 40V18L70 4 50 40z" fill="#262a33" />
    <path d="M30 4l12 8-3 6 11 22zM70 4l-12 8 3 6-11 22z" fill="#3a404c" />
    <path d="M46 22h8l3 18H43z" fill={teamId ? teamColor(teamId) : '#5b6478'} />
  </svg>;
}

function PortraitImage({ id, name, teamId, headshotUrl, playerId, size = 56 }: CoachPortraitProps) {
  const sources = playerId ? [`/media/players/${encodeURIComponent(playerId)}.png`, `/media/players/${encodeURIComponent(playerId)}.jpg`] : headshotUrl ? [headshotUrl] : [];
  const [attempt, setAttempt] = useState(0);
  const ref = useRef<HTMLImageElement>(null);
  useEffect(() => {
    if (ref.current?.complete && ref.current.naturalWidth === 0) setAttempt(a => a + 1);
  }, [attempt]);
  return <span role="img" aria-label={`${name}, coach portrait`} title={name} style={{ width: size, height: Math.round(size * 1.12) }} className="relative inline-block shrink-0 overflow-hidden rounded-lg border border-white/15 bg-raised">
    {attempt < sources.length ? <img ref={ref} key={sources[attempt]} src={sources[attempt]} alt="" draggable={false} onError={() => setAttempt(a => a + 1)}
      className="h-full w-full object-cover object-top" /> : <SidelinePortrait id={id} teamId={teamId} />}
    {/* One bottom band: the suit takes what the badge leaves, so it meets the badge and stays below the chin at any size. */}
    {playerId && <span className="pointer-events-none absolute inset-x-0 bottom-0 flex h-[36%] flex-col justify-end">
      <SidelineSuit teamId={teamId} />
      <span className="relative bg-[#262a33] py-0.5 text-center text-[8px] font-semibold uppercase tracking-wider text-soft">Coach</span>
    </span>}
  </span>;
}

export function CoachPortrait(props: CoachPortraitProps) {
  return <PortraitImage key={`${props.id}:${props.playerId ?? props.headshotUrl ?? ''}`} {...props} />;
}
