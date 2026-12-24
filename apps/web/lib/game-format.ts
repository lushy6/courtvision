/** Formatting for menu/save screens (in-game dates, playtime, "last played"). */

export const gameDate = (iso: string) => iso
  ? new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
  : '—';

export function playtime(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return 'Just started';
  const h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60}m` : `${m}m`;
}

export function lastPlayed(iso: string | null, now = Date.now()): string {
  if (!iso) return 'Never played';
  const s = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (s < 90) return 'Just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  const d = Math.round(s / 86_400);
  return d === 1 ? 'Yesterday' : d < 30 ? `${d} days ago` : new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

export const seasonLabel = (year: number) => (year ? `${year}–${String(year + 1).slice(-2)}` : '');
export const recordLabel = (r: { wins: number; losses: number } | null) => (r ? `${r.wins}–${r.losses}` : '—');
