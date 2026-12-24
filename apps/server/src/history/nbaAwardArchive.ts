import type { SaveHandle } from '@nba/schema';

// The fictional league has no imported award history; awards come only from simulated seasons.
export interface ImportedAwardRow {
  type: string; name: string; source: string; season: number; playerId: string; teamId: string | null;
  photoId?: string; provenance: 'IMPORTED';
}

export function nbaCupChampion(_save: SaveHandle, _currentDate: string, _season: number): string | undefined {
  return undefined;
}

export function nbaSeasonChampion(_save: SaveHandle, _currentDate: string, _season: number): { teamId: string; source: string } | null {
  return null;
}

export function nbaAwardArchive(_save: SaveHandle, _currentDate: string, _people: readonly { playerId: string; name: string; birthDate?: string | null }[]): ImportedAwardRow[] {
  return [];
}
