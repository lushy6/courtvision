import { createHash } from 'node:crypto';
import { isValidIsoDate, nthWeekdayOfMonth } from '@nba/core';
import type { LeagueFile } from '@nba/league-import';
import type { SaveHandle } from '@nba/schema';
import { extensionClock } from '../contracts/extensionClock.js';
import { importTrustedExtensionEvidenceInTransaction } from '../contracts/extensionEvidence.js';

// Frozen user-supplied tables. U10 is a GAME convention, never verified historical source truth.
const TABLE: readonly { season: number; mvp: string; dpoy: string; first: string; second: string; third: string }[] = Object.freeze([]);
const NBA_TEAM_IDS = 'ATL BKN BOS CHA CHI CLE DAL DEN DET GSW HOU IND LAC LAL MEM MIA MIL MIN NOP NYK OKC ORL PHI PHX POR SAC SAS TOR UTA WAS';
/** Explicit import profile; fictional leagues never acquire real League authority by player-name coincidence. */
function applies(league: LeagueFile): boolean {
  // Public copy: the league is fictional, so no real-world history is ever imported.
  return false;
}
/** Shared (1C5b1): the U5/U12 import baseline uses exactly this verified profile; no winner/player heuristic. */
export function isVerifiedNbaImportProfile(league: LeagueFile): boolean { return applies(league); }
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '['+value.map(canonical).join(',')+']';
  if (value && typeof value==='object') return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical((value as Record<string,unknown>)[k])).join(',')+'}';
  return JSON.stringify(value);
}
/** GAME_IMPORT_AWARD_INSTANT_V1: noon 12:01 ET on June 30 after the season, not its announcement time.
 * Dedicated historical convention supports 2022 awards without widening offer execution clock bounds. */
export function importedAwardInstant(date: string): string {
  if (!isValidIsoDate(date) || date < '2023-01-01' || date > '9998-12-31') throw new Error('Unsupported imported award civil date');
  const year=Number(date.slice(0,4));
  const daylight=date>=nthWeekdayOfMonth(year,3,0,2) && date<nthWeekdayOfMonth(year,11,0,1);
  return `${date}T${daylight ? '16' : '17'}:01:00.000Z`;
}

/** New saves only. Replaying the complete frozen import revalidates every immutable row. */
export function seedOfficialAwardHistoryInTransaction(save: SaveHandle, league: LeagueFile, startDate: string) {
  if (!save.sqlite.inTransaction) throw new Error('Official award seed requires an outer write transaction');
  if (!applies(league)) return;
  const population=league.players.map(p=>p.id).sort(), known=new Set(population);
  for (const row of TABLE) for (const id of [row.mvp,row.dpoy,...`${row.first} ${row.second} ${row.third}`.split(' ')]) {
    if (!known.has(id)) throw new Error(`Frozen award history exact Basketball-Reference ID missing from league.players: ${id}`);
  }
  const at=extensionClock(startDate).evidenceAsOf;
  for (const group of ['U6','U10'] as const) {
    const rows=TABLE.filter(row=>group==='U6' ? row.season<=2024 : row.season===2025);
    const ref=group==='U6'
      ? 'U6 docs/research/2026-11-13-user-rulings-u5-u8.md; SECONDARY_USER_APPROVED supplied League.com / Basketball-Reference records; GAME_IMPORT_AWARD_INSTANT_V1 (not announcement time)'
      : 'U10 docs/research/2026-11-13-user-rulings-u9-u12.md; SECONDARY_USER_APPROVED / GAME_CONVENTION OFFICIAL_AWARD_TABLE_2025_V1; GAME_IMPORT_AWARD_INSTANT_V1 (not announcement time)';
    const content=canonical({group,label:ref,table:rows}), digest=createHash('sha256').update(content).digest('hex');
    const coverageId=(id:string, g=group)=>`official-award-coverage:v1:${g}:${id}`;
    const evidence=population.map(playerId=>({id:coverageId(playerId),kind:'AWARD_HISTORY_COVERAGE',subjectId:playerId,contractId:null,season:null,effectiveAt:at,
      supersedesId:group==='U10' ? coverageId(playerId,'U6') : null,status:'KNOWN',payload:{playerId,completeSeasons:group==='U6' ? [2022,2023,2024] : [2022,2023,2024,2025]},reason:null}));
    const accolades=rows.flatMap(row=>([['MVP',row.mvp],['DPOY',row.dpoy],['ALL_NBA_1',row.first],['ALL_NBA_2',row.second],['ALL_NBA_3',row.third]] as const)
      .flatMap(([type,ids])=>ids.split(' ').map(playerId=>({id:`official-award:v1:${row.season}:${type}:${playerId}`,playerId,season:row.season,type,
        awardedAt:importedAwardInstant(`${row.season+1}-06-30`),recognition:'OFFICIAL_FINAL',evidenceId:coverageId(playerId),eligibility:{kind:'OFFICIAL_FINAL_AWARD'},supersedesId:null}))));
    importTrustedExtensionEvidenceInTransaction(save,{version:1,source:{ref,digest,content},recordedAt:at,evidence,accolades});
  }
}
