import type { PlayerDto } from '@nba/server/api';
import { height } from './format';

export type PlayerBio = Pick<PlayerDto, 'heightIn' | 'weightLb' | 'college' | 'draftYear' | 'draftRound' | 'draftPick' | 'draftTeamId' | 'undrafted'>;

export function playerBioRows(p: PlayerBio) {
  const { draftYear, draftRound, draftPick, draftTeamId } = p;
  // Partial evidence still shows (e.g. year and round with the pick unknown), as the old pedigree line did.
  const parts = [draftYear, draftRound !== null ? `Rd ${draftRound}` : null, draftPick !== null ? `Pick ${draftPick}` : null].filter((x) => x !== null);
  const draft = parts.length ? `${parts.join(' ')}${draftPick === null && draftRound !== null ? ' · pick unavailable' : ''}${draftTeamId ? ` (${draftTeamId})` : ''}`
    : p.undrafted ? 'Undrafted' : null;
  return [
    ['Height', p.heightIn !== null ? height(p.heightIn) : null],
    ['Weight', p.weightLb !== null ? `${p.weightLb} lb` : null],
    ['College / School', p.college],
    ['Draft', draft],
  ] as const;
}
