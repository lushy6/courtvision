import { useId } from 'react';
import { futureJerseyArt } from './retired-jersey-future';
import { easternJerseyArt } from './retired-jersey-east';
import { westernJerseyArt } from './retired-jersey-west';

type Props = { teamId: string; number: string; honorees: string[]; scope: string };

// Registered viewports align the transparent sheet with the original 1024x572 layout.
// Each SVG displays one jersey; the browser downloads the shared sheet only once.
const normalizedName = (name: string) => name.trim().replaceAll('\u2019', "'").toLowerCase();
const jerseyArt = [
  ...easternJerseyArt,
  ...westernJerseyArt,
];

export function RetiredJerseyArt({ teamId, number, honorees, scope }: Props) {
  const instanceId = useId().replaceAll(':', '');
  const matching = (scope === 'FRANCHISE' || (scope === 'LEGACY' && teamId === 'OKC')) ? jerseyArt.filter(art => art.teamId === teamId && art.number === number &&
    art.honorees.some(name => honorees.some(honoree => normalizedName(name) === normalizedName(honoree)))) : scope === 'SIMULATED' ? futureJerseyArt.filter(art => art.teamId === teamId && art.number === number && art.honorees.some(name => honorees.some(h => normalizedName(name) === normalizedName(h)))) : [];
  if (!matching.length) {
    return <span className="flex h-16 w-14 shrink-0 items-center justify-center border-x-4 border-t-4 border-line bg-white/5 text-2xl font-bold tabular-nums">{number}</span>;
  }
  return <span className="flex shrink-0 flex-col gap-2">{matching.map((art, index) => {
    const clipId = `retired-jersey-${instanceId}-${index}`;
    const honoree = art.honorees.filter(name => honorees.some(h => normalizedName(h) === normalizedName(name))).join(' / ');
    return <svg key={`${art.src}:${art.crop.join(',')}`} role="img" aria-label={`${honoree}, retired ${teamId} jersey number ${number}`}
      viewBox={art.crop.join(' ')} className="h-36 w-28 shrink-0 overflow-hidden" focusable="false">
      <defs><clipPath id={clipId} clipPathUnits="userSpaceOnUse"><rect x={art.crop[0]} y={art.crop[1]} width={art.crop[2]} height={art.crop[3]} /></clipPath></defs>
      <image href={art.src} width={art.canvas[0]} height={art.canvas[1]} preserveAspectRatio="none" clipPath={`url(#${clipId})`} />
    </svg>;
  })}</span>;
}
