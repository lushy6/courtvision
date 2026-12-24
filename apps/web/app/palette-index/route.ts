import type { TeamRosterDto, TeamSummaryDto } from '@nba/server/api';

/** Search index for the command palette: every team and rostered player in the loaded save. */
export const dynamic = 'force-dynamic';

export type PaletteEntry =
  | { kind: 'team'; id: string; label: string; sub: string; href: string }
  | { kind: 'player'; id: string; label: string; sub: string; href: string; teamId: string; ovr: number | null };

export async function GET() {
  const base = (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
  const get = async <T>(path: string) => {
    const r = await fetch(`${base}/api${path}`, { cache: 'no-store' });
    return r.ok ? (await r.json()) as T : null;
  };
  const teams = await get<TeamSummaryDto[]>('/teams');
  if (!teams) return Response.json([], { status: 200 });
  const rosters = await Promise.all(teams.map((t) => get<TeamRosterDto>(`/teams/${t.id}/roster`)));
  const entries: PaletteEntry[] = teams.map((t) => ({ kind: 'team', id: t.id, label: `${t.city} ${t.name}`, sub: `${t.id} · roster`, href: `/teams/${t.id}` }));
  rosters.forEach((r, i) => {
    const t = teams[i]!;
    for (const p of r?.players ?? []) {
      entries.push({ kind: 'player', id: p.id, label: p.name, sub: `${t.id} · ${p.positions.join('/')}`, href: `/players/${encodeURIComponent(p.id)}`, teamId: t.id, ovr: p.overall });
    }
  });
  return Response.json(entries);
}
