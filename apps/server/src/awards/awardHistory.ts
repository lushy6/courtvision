import type { AwardHistory, Evidence, RecognizedAward } from '@nba/cba';
import type { SaveHandle } from '@nba/schema';
import { readEffectiveExtensionEvidence, readEffectivePlayerAccolades } from '../contracts/extensionEvidence.js';

/** Read-only adapter. Coverage is explicit; an absent award is never evidence of an awardless season. */
export function gatherAwardHistory(save: SaveHandle, playerId: string, asOf: string): Evidence<AwardHistory> {
  const coverage = readEffectiveExtensionEvidence(save,{kind:'AWARD_HISTORY_COVERAGE',subjectId:playerId,contractId:null,season:null},asOf);
  if (coverage.status !== 'KNOWN') return {status:'UNKNOWN',reason:coverage.reason};
  const rows = readEffectivePlayerAccolades(save,playerId,asOf);
  const refs = new Map((rows.length ? save.sqlite.prepare(`SELECT id,source_ref FROM cba_evidence WHERE id IN (${rows.map(()=>'?').join(',')})`).all(...rows.map(r=>r.evidenceId)) : []) .map(r=>[(r as {id:string}).id,(r as {source_ref:string}).source_ref]));
  // Persistence uses millisecond UTC; pure CBA contracts use canonical second-precision UTC.
  const awards: RecognizedAward[] = rows.map(row => ({id:row.id,playerId:row.playerId,season:row.season,type:row.type,awardedAt:row.awardedAt.replace(/\.\d{3}Z$/,'Z'),recognition:row.recognition,sourceRef:refs.get(row.evidenceId)!,eligibility:row.eligibility as RecognizedAward['eligibility']}));
  return {status:'KNOWN',ref:coverage.ref,value:{completeSeasons:coverage.value.completeSeasons,awards}};
}
