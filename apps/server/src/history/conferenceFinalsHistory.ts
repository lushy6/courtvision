import { eq } from 'drizzle-orm';
import { award, saveMeta, type SaveHandle } from '@nba/schema';
import type { LeagueFile } from '@nba/league-import';
import { isVerifiedNbaImportProfile } from '../awards/officialAwardHistory.js';
import type { CoachProgressionState } from '../coaching/progression.js';
import { conferenceMvpVote } from '../awards/conferenceMvp.js';

export const CONFERENCE_MVP_SOURCE = 'https://www.nba.com/news/history-conference-finals-mvp-award-winners';
// Source award year is the END year; save season keys are the START year.
export const CONFERENCE_MVP_WINNERS: readonly (readonly [number, 'EAST' | 'WEST', string, string])[] = [];
interface ImportedConferenceHistory {
  version: 1; source: string; retrievedOn: string; throughSeason: number;
  awards: { id: string; season: number; type: 'ECF_MVP' | 'WCF_MVP'; playerId: string; teamId: string; conference: string }[];
  unavailable: { awardYear: number; conference: string; reason: string }[];
}
export function conferenceHistory(save: SaveHandle): ImportedConferenceHistory | undefined {
  const value = save.db.select().from(saveMeta).get()?.settings.conferenceFinalsHistory as ImportedConferenceHistory | undefined;
  return value?.version === 1 ? value : undefined;
}
/** New-franchise import only; legacy/fictional saves never receive a read-time backfill. */
export function seedConferenceFinalsHistory(save: SaveHandle, league: LeagueFile, startDate: string) {
  if (!save.sqlite.inTransaction) throw new Error('Conference MVP history requires an outer transaction');
  if (!isVerifiedNbaImportProfile(league) || conferenceHistory(save)) return;
  const meta = save.db.select().from(saveMeta).get()!;
  const history: ImportedConferenceHistory = { version: 1, source: CONFERENCE_MVP_SOURCE, retrievedOn: '2026-11-16', throughSeason: 2025, awards: [], unavailable: [] };
  const people = new Set(league.players.map(p => p.id));
  for (const [year, conference, playerId, teamId] of CONFERENCE_MVP_WINNERS) {
    if (`${year}-07-01` > startDate) continue;
    if (!people.has(playerId)) { history.unavailable.push({ awardYear: year, conference, reason: 'Sourced recipient is absent from imported player population' }); continue; }
    const type: 'ECF_MVP' | 'WCF_MVP' = conference === 'EAST' ? 'ECF_MVP' : 'WCF_MVP';
    const row = { id: `nba-conference-mvp:v1:${year}:${conference}`, season: year - 1, type, personId: playerId, teamId, rank: 1 };
    save.db.insert(award).values(row).run();
    history.awards.push({ id: row.id, season: row.season, type, playerId, teamId, conference });
  }
  save.db.update(saveMeta).set({ settings: { ...meta.settings, conferenceFinalsHistory: history } }).where(eq(saveMeta.id, meta.id)).run();
}
export function storedAwardOrigin(save: SaveHandle, row: { id: string; season: number; type: string; personId: string | null }) {
  if ((row.type === 'ECF_MVP' || row.type === 'WCF_MVP') && row.id.startsWith('series-mvp:')) {
    const vote = conferenceMvpVote(save,row.id.slice('series-mvp:'.length));
    if (vote?.season === row.season && vote.playerId === row.personId && (vote.conference === 'EAST' ? 'ECF_MVP' : 'WCF_MVP') === row.type)
      return {provenance:'SIMULATED' as const,source:vote.model};
  }
  if (row.type === 'COY') {
    const state = save.db.select({ settings: saveMeta.settings }).from(saveMeta).get()?.settings.coachProgression as CoachProgressionState | undefined;
    const vote = state?.version === 1 ? state.awardVotes?.[row.season] : undefined;
    if (vote?.model === 'GAME_COACH_OF_YEAR_V1' && vote.awardId === row.id && vote.personId === row.personId)
      return { provenance: 'SIMULATED' as const, source: vote.model };
  }
  const history = conferenceHistory(save);
  const imported = history?.awards.some(a => a.id === row.id && a.season === row.season && a.type === row.type && a.playerId === row.personId);
  return { provenance: imported ? 'IMPORTED' as const : 'STORED' as const, source: imported ? history!.source : null };
}
