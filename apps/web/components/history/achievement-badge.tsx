/** Tier colours and category glyphs for the trophy room. Pure SVG, no assets. */
export const TIER_COLOR: Record<string, string> = {
  Bronze: '#c08457',
  Silver: '#c9ced6',
  Gold: '#e2b85c',
  Platinum: '#9fd6e8',
};
export const tierColor = (tier: string) => TIER_COLOR[tier] ?? '#8a8a90';

const GLYPH: Record<string, string> = {
  Dynasty: 'M7 3h10v17l-5-3.5L7 20z M10 8h4',
  CBA: 'M12 4v16 M7 20h10 M5 7h14 M5 7l-2.5 6a2.5 2.5 0 0 0 5 0z M19 7l-2.5 6a2.5 2.5 0 0 0 5 0z',
  Trade: 'M4 8h15l-4-4 M20 16H5l4 4',
  Draft: 'M2 9l10-5 10 5-10 5z M6 11v5c0 1.6 2.7 3 6 3s6-1.4 6-3v-5 M22 9v5',
  Development: 'M12 21v-9 M12 12C12 8 9 6 5 6c0 4 3 6 7 6z M12 10c0-3 2-5 6-5 0 3-2 5-6 5z',
  Tactical: 'M9 3h6v3H9z M7 4.5H5V21h14V4.5h-2 M8 11l3 3 M11 11l-3 3 M15.5 17.5a1.8 1.8 0 1 0 0-.01z M10 17l3-2',
  Historical: 'M3 20h18 M4 9h16l-8-5z M6.5 9v11 M12 9v11 M17.5 9v11',
  Secret: 'M7 11V8a5 5 0 0 1 10 0v3 M5 11h14v10H5z M12 15v2',
};
const STAR = 'M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z';

export function AchievementBadge({ tier, category, earned, size = 44 }: { tier: string; category: string; earned: boolean; size?: number }) {
  const color = tierColor(tier);
  return <span aria-hidden="true" className="relative inline-grid flex-none place-items-center rounded-full"
    style={{ width: size, height: size, color: earned ? color : '#5d5d63',
      background: earned ? `radial-gradient(circle at 35% 30%, ${color}33, ${color}0d 70%)` : 'rgba(255,255,255,.03)',
      boxShadow: earned ? `inset 0 0 0 1.5px ${color}, 0 0 18px ${color}2e` : `inset 0 0 0 1px ${color}55` }}>
    <svg width={size * 0.5} height={size * 0.5} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
      <path d={GLYPH[category] ?? STAR} />
    </svg>
  </span>;
}
