import { createHash } from 'node:crypto';
import { buildLeagueCalendar } from '@nba/cba';
import { cbaEvidence, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { extensionClock } from './extensionClock.js';
import { checkExtensionEvidenceIdentityAndCoverage } from './extensionEvidence.js';

const MODEL='GAME_SIMULATED_CALENDAR_V1 (not official)';
/** R12 generated rule calendar, persisted only by seed/day/rollover writers. */
export function ensureExtensionWindowsInTransaction(save: SaveHandle, season: number, date: string): string {
  if (!save.sqlite.inTransaction) throw new Error('Extension windows require an outer write transaction');
  const dates=buildLeagueCalendar(season).keyDates;
  const et=(day:string,hour:number,minute=0)=>{
    const offset=Number(extensionClock(day).evidenceAsOf.slice(11,13))-12;
    return new Date(Date.parse(`${day}T00:00:00.000Z`)+(hour+offset)*3600000+minute*60000).toISOString();
  };
  const payload={offseasonStartAt:et(dates.capYearStart,0),regularSeasonStartAt:et(dates.regularSeasonStart,0),rookieExtensionOpenAt:et(dates.moratoriumEnd,12,1),rookieExtensionCloseAt:et(dates.rookieExtensionDeadline,18),lastCompletedRegularSeason:season-1,calendarVersion:MODEL};
  const sourceRef=`R12 ${MODEL}`, sourceDigest=createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const id=`rule-calendar:extension-windows:v1:${season}`, at=extensionClock(date).evidenceAsOf;
  const prior=save.db.select().from(cbaEvidence).where(eq(cbaEvidence.id,id)).get();
  // Fallback means absent identity, not absent generated ID. A legacy/withdrawn/future source chain
  // remains authoritative; adding a competing root would abort the whole simulation transaction.
  const head=save.sqlite.prepare("SELECT id FROM cba_evidence WHERE kind='EXTENSION_WINDOWS' AND subject_id='LEAGUE' AND contract_id IS NULL AND season=? ORDER BY effective_at DESC,rowid DESC LIMIT 1").get(season) as {id:string}|undefined;
  if (prior) {
    const {recordedAt,effectiveAt,...immutable}=prior;
    const expected={id,kind:'EXTENSION_WINDOWS',subjectId:'LEAGUE',contractId:null,season,status:'KNOWN',payloadVersion:1,payload,reason:null,sourceKind:'RULE_CALENDAR',sourceRef,sourceDigest,supersedesId:null};
    // Replays retain the first writer's timestamps, and still verify every asserted fact.
    if (JSON.stringify(immutable)!==JSON.stringify(expected) || effectiveAt!==recordedAt) throw new Error('Conflicting extension calendar authority');
    return head?.id ?? id;
  }
  if (head) return head.id;
  const row={id,kind:'EXTENSION_WINDOWS' as const,subjectId:'LEAGUE',contractId:null,season,status:'KNOWN' as const,payloadVersion:1,payload,reason:null,sourceKind:'RULE_CALENDAR' as const,sourceRef,sourceDigest,recordedAt:at,effectiveAt:at,supersedesId:null};
  checkExtensionEvidenceIdentityAndCoverage(save,row);
  save.db.insert(cbaEvidence).values(row).run();
  return id;
}
