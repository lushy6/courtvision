/**
 * Supplied/sourced trophy photography in /awards where available;
 * drawn fallback for everything else. Shape follows the award family; metal follows prestige.
 */
const PHOTO: Record<string, string> = {
  CHAMPION: 'champion', MVP: 'mvp', DPOY: 'dpoy', ROY: 'roy', SMOY: 'smoy', MIP: 'mip', CLUTCH: 'clutch',
  FINALS_MVP: 'finals-mvp', ECF_MVP: 'ecf-mvp', WCF_MVP: 'wcf-mvp',
  // Trophy photographs: https://www.nba.com/news/nba-unveils-redesigned-trophies-for-end-of-season-awards
  COY: 'coach', EOY: 'executive',
  // League Cup trophy photo: https://www.nba.com/news/nba-unveils-trophies-in-season-tournament
  CUP: 'cup-trophy-transparent',
  // Original trophy photograph: https://www.nba.com/news/nba-unveils-trophies-in-season-tournament
  CUP_MVP: 'cup-mvp-transparent',
};
type Shape = 'ball' | 'champion' | 'cup' | 'plaque';
const SHAPE: Record<string, Shape> = {
  CHAMPION: 'champion', CUP: 'cup',
  MVP: 'ball', FINALS_MVP: 'ball', CUP_MVP: 'ball', DPOY: 'ball', ROY: 'ball', SMOY: 'ball', MIP: 'ball', CLUTCH: 'ball',
};
const GOLD = new Set(['CHAMPION', 'MVP', 'FINALS_MVP', 'CUP', 'CUP_MVP']);
const METAL = { gold: ['#f6dc9a', '#d2a54c', '#7a5a22'], silver: ['#f1f3f6', '#b9bec7', '#5f646d'] } as const;

export function TrophyArt({ award, size = 48, muted = false }: { award: string; size?: number; muted?: boolean }) {
  const photo = PHOTO[award];
  if (photo) return <img src={`/awards/${photo}.svg`} alt="" aria-hidden="true" draggable={false} loading="lazy"
    style={{ height: size, width: 'auto', maxWidth: size * 1.2, objectFit: 'contain', flex: 'none', opacity: muted ? 0.35 : 1,
      filter: muted ? 'grayscale(1)' : 'drop-shadow(0 6px 10px rgb(0 0 0 / .45))' }} />;
  const shape: Shape = SHAPE[award] ?? 'plaque';
  const [hi, mid, lo] = METAL[GOLD.has(award) ? 'gold' : 'silver'];
  const id = `tr-${award}-${size}`;
  return <svg aria-hidden="true" width={size * 0.75} height={size} viewBox="0 0 48 64" style={{ flex: 'none', opacity: muted ? 0.35 : 1, filter: muted ? 'grayscale(1)' : undefined }}>
    <defs>
      <linearGradient id={id} x1="0" x2="1" y1="0" y2="1"><stop offset="0" stopColor={hi} /><stop offset=".5" stopColor={mid} /><stop offset="1" stopColor={lo} /></linearGradient>
    </defs>
    <g fill={`url(#${id})`} stroke={lo} strokeWidth=".8" strokeLinejoin="round">
      {shape === 'ball' && <>
        <circle cx="24" cy="17" r="12" />
        <path d="M12.5 15c7 2 16 2 23 0M24 5c-4 4-4 20 0 24M15 8c5 5 13 5 18 0" fill="none" stroke={lo} strokeWidth="1" opacity=".7" />
        <path d="M21 29h6l2 14h-10z" /><path d="M13 43h22l2 7H11z" /><rect x="9" y="50" width="30" height="7" rx="1.5" />
      </>}
      {shape === 'champion' && <>
        <circle cx="24" cy="10" r="7.5" />
        <path d="M18 10.5c4 1.2 8 1.2 12 0M24 3c-2.5 3-2.5 11 0 14" fill="none" stroke={lo} strokeWidth=".9" opacity=".7" />
        <path d="M14 19h20l-4 4 1 22h-14l1-22z" /><path d="M16 23h16M17 31h14M17.5 39h13" fill="none" stroke={lo} strokeWidth=".7" opacity=".6" />
        <path d="M15 45h18l3 5H12z" /><rect x="10" y="50" width="28" height="7" rx="1.5" />
      </>}
      {shape === 'cup' && <>
        <path d="M11 6h26v10c0 9-6 15-13 15S11 25 11 16z" />
        <path d="M11 9H5v4c0 5 3 8 7 8M37 9h6v4c0 5-3 8-7 8" fill="none" stroke={mid} strokeWidth="2.4" />
        <path d="M21 31h6v9h-6z" /><path d="M15 40h18l2 7H13z" /><rect x="10" y="47" width="28" height="8" rx="1.5" />
      </>}
      {shape === 'plaque' && <>
        <path d="M24 5l16 5v14c0 12-7 20-16 25C15 44 8 36 8 24V10z" />
        <path d="M24 15l2.6 5.3 5.8.8-4.2 4.1 1 5.8L24 28.3 18.8 31l1-5.8-4.2-4.1 5.8-.8z" fill={lo} stroke="none" opacity=".55" />
        <rect x="12" y="52" width="24" height="6" rx="1.5" />
      </>}
    </g>
  </svg>;
}
