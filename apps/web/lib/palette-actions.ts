'use server';

import type { PlayerDto, RosterPlayerDto, TeamRosterDto, TeamSummaryDto } from '@nba/server/api';
import { tryApi } from './api';
import { playerBioRows } from './player-bio';

export type PalettePlayer = { id: string; name: string; teamId: string; pos: string; ovr: number | null; capHit: number; injury: string; injuryReturn: string | null; yearsLeft: number };

const brief = (p: RosterPlayerDto, teamId: string): PalettePlayer => ({ id: p.id, name: p.name, teamId, pos: p.positions.join('/'), ovr: p.overall, capHit: p.capHit, injury: p.injuryStatus, injuryReturn: p.injuryReturn, yearsLeft: p.yearsLeft });

/** League-wide player index for quick search and hover cards (30 local roster reads, loaded on demand). */
export async function playerIndexAction(): Promise<PalettePlayer[]> {
  const teams = (await tryApi<TeamSummaryDto[]>('/teams')) ?? [];
  const rosters = await Promise.all(teams.map((t) => tryApi<TeamRosterDto>(`/teams/${encodeURIComponent(t.id)}/roster`)));
  return rosters.flatMap((r) => (r ? r.players.map((p) => brief(p, r.team.id)) : []));
}

export async function playerPreviewAction(id: string) {
  const player = await tryApi<PlayerDto>(`/players/${encodeURIComponent(id)}`);
  if (!player) return null;
  return {
    id: player.id, name: player.name, teamId: player.teamId, pos: player.positions.join('/'),
    ovr: player.overall, injury: player.injuryStatus, injuryReturn: player.injury?.expectedReturn ?? null,
    bio: playerBioRows(player).filter(([, value]) => value !== null),
  };
}
