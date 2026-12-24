import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { validateDesignatedVeteranExtension, makeContract, deriveLeagueFinancials, type ExtensionPlayerEvidence, type ExtensionContext, type ExtensionProposal } from '@nba/cba';
import { addDays } from '@nba/core';
import { cleanup } from '../draft/testFixture.js';
import { importTrustedExtensionEvidence } from '../contracts/extensionEvidence.js';
import { awardSave, addLogs, full, END, S } from './awardTestFixture.js';
import { gatherAwardHistory } from './awardHistory.js';
import { finalizeSeasonAwardsInTransaction, seasonAwardInstant, modeledBallotScore } from './seasonAwards.js';
afterEach(cleanup);
const at = seasonAwardInstant(END);
const seedHistory = (s: ReturnType<typeof awardSave>, id: string, seasons: number[], type = 'MVP') => {
  const source = 'approved test history';
  importTrustedExtensionEvidence(s, {version:1,source:{ref:'fixture:history',content:source,digest:createHash('sha256').update(source).digest('hex')},recordedAt:'2026-09-01T00:00:00.000Z',evidence:[{id:`cov-${id}`,kind:'AWARD_HISTORY_COVERAGE',subjectId:id,contractId:null,season:null,effectiveAt:'2026-09-01T00:00:00.000Z',supersedesId:null,status:'KNOWN',payload:{playerId:id,completeSeasons:seasons},reason:null}],accolades:seasons.map(season=>({id:`acc-${id}-${season}`,playerId:id,season,type,awardedAt:`${season+1}-05-01T00:00:00.000Z`,recognition:'OFFICIAL_FINAL',evidenceId:`cov-${id}`,eligibility:{kind:'OFFICIAL_FINAL_AWARD'},supersedesId:null}))});
};
const finalize = (s: ReturnType<typeof awardSave>) => s.sqlite.transaction(()=>finalizeSeasonAwardsInTransaction(s,S,{processedDate:END})).immediate();

describe('persisted award history and U8', () => {
  it('returns unknown without coverage, then merges sourced and simulated coverage without inventing a winner', () => {
    const s=awardSave(); addLogs(s,'p','T00',full(65)); addLogs(s,'bench','T01',full(20));
    expect(gatherAwardHistory(s,'p',at).status).toBe('UNKNOWN');
    seedHistory(s,'p',[2024,2025]); finalize(s);
    const history=gatherAwardHistory(s,'p',at);
    expect(history.status).toBe('KNOWN');
    if (history.status!=='KNOWN') throw Error('history');
    expect(history.value.completeSeasons).toEqual([2024,2025,2026]);
    expect(history.value.awards.find(a=>a.season===2025)).toMatchObject({recognition:'OFFICIAL_FINAL',sourceRef:'fixture:history',awardedAt:'2026-05-01T00:00:00Z'});
    expect(history.value.awards.find(a=>a.season===2026 && a.type==='MVP')).toMatchObject({recognition:'SIMULATED_FINAL',eligibility:{kind:'EVALUATED',result:{status:'ELIGIBLE'}},awardedAt:at.replace('.000Z','Z')});
    const bench=gatherAwardHistory(s,'bench',at); expect(bench.status==='KNOWN' && bench.value.awards).toEqual([]);
    expect(gatherAwardHistory(s,'p',`${addDays(END,-1)}T16:01:00.000Z`).status).toBe('KNOWN');
  });

  it('records per-award seeded ballots and exact fatigue from consecutive recognized history; reads write nothing', () => {
    const s=awardSave(); addLogs(s,'two','T00',full(70)); addLogs(s,'three','T00',full(70)); addLogs(s,'gap','T00',full(70));
    seedHistory(s,'two',[2024,2025]); seedHistory(s,'three',[2023,2024,2025]); seedHistory(s,'gap',[2023,2025]);
    finalize(s);
    const row=s.sqlite.prepare('SELECT pool FROM season_award_run').get() as {pool:string};
    const pool=JSON.parse(row.pool);
    expect(pool.find((p:any)=>p.playerId==='two').ballots.MVP).toMatchObject({priorWinStreak:2,fatigueBasisPoints:300,voterCount:100});
    expect(pool.find((p:any)=>p.playerId==='three').ballots.MVP).toMatchObject({priorWinStreak:3,fatigueBasisPoints:600});
    expect(pool.find((p:any)=>p.playerId==='gap').ballots.MVP).toMatchObject({priorWinStreak:1,fatigueBasisPoints:0});
    expect(pool.find((p:any)=>p.playerId==='three').ballots.DPOY).toMatchObject({priorWinStreak:0,fatigueBasisPoints:0});
    const raw=18500;
    expect(modeledBallotScore(41,S,'MVP','two',raw,2)).toBeLessThan(modeledBallotScore(41,S,'MVP','two',raw,0));
    expect(modeledBallotScore(41,S,'MVP','two',raw,3)).toBeLessThan(modeledBallotScore(41,S,'MVP','two',raw,2));
    expect(modeledBallotScore(41,S,'MVP','two',raw,0)).not.toBe(raw*1000*100);
    expect(modeledBallotScore(41,S,'MVP','two',raw,0)).not.toBe(modeledBallotScore(42,S,'MVP','two',raw,0));
    const before=s.sqlite.prepare('SELECT total_changes() n').get();
    gatherAwardHistory(s,'two',at); gatherAwardHistory(s,'two',at);
    expect(s.sqlite.prepare('SELECT total_changes() n').get()).toEqual(before);
  });

  it('honors an effective revoked supersession and excludes future recognition', () => {
    const s=awardSave(); addLogs(s,'p','T00',full(65)); seedHistory(s,'p',[2025]);
    const source='revocation';
    importTrustedExtensionEvidence(s,{version:1,source:{ref:'fixture:revoked',content:source,digest:createHash('sha256').update(source).digest('hex')},recordedAt:at,evidence:[{id:'cov-revoked',kind:'AWARD_HISTORY_COVERAGE',subjectId:'p',contractId:null,season:null,effectiveAt:at,supersedesId:'cov-p',status:'KNOWN',payload:{playerId:'p',completeSeasons:[2025]},reason:null}],accolades:[{id:'revoked',playerId:'p',season:2025,type:'MVP',awardedAt:at,recognition:'REVOKED',evidenceId:'cov-revoked',eligibility:{kind:'OFFICIAL_FINAL_AWARD'},supersedesId:'acc-p-2025'}]});
    const before=gatherAwardHistory(s,'p','2027-04-01T00:00:00.000Z');
    expect(before.status==='KNOWN' && before.value.awards[0]?.recognition).toBe('OFFICIAL_FINAL');
    const after=gatherAwardHistory(s,'p',at);
    expect(after.status==='KNOWN' && after.value.awards.map(a=>a.recognition)).toEqual(['REVOKED']);
  });
});

const known = <T>(value:T) => ({status:'KNOWN' as const,value,ref:'fixture'});
function dvWithHistory(history: ReturnType<typeof gatherAwardHistory>, id='p') {
  const current=makeContract({id:'c',playerId:id,teamId:'T00',mechanism:'FULL_BIRD',startSeason:2024,salaries:[10000000,11000000,12000000,12000000]});
  const player: ExtensionPlayerEvidence={playerId:id,teamId:'T00',yosAtSigning:7,yosAtExtensionStart:known(8),awardHistory:history,contractHistory:known({originalExecutedOn:'2024-07-06',originalTermSeasons:[2024,2025,2026,2027],latestExtension:null,latestRenegotiation:null,etoExercised:false,optionResolution:{kind:'NO_OPTION'},firstContractTeamId:'T00',firstContractSeason:2020,movements:[],completionBird:'FULL_BIRD',isCurrentUnterminatedContract:true,priorSeasonOpeners:[]})};
  const ctx: ExtensionContext={executedAt:'2027-07-06T16:01:00Z',executedOnET:'2027-07-06',signingCapYear:2027,sourceRuleVersion:'NBA_CBA_2023',signingFinancials:known(deriveLeagueFinancials(2027,170000000,{isProjection:false})),applicableMinimumSalary:known({contractFirstSeason:2024,payableSeason:2028,contractYear:5,yos:8,amount:3000000,scaleRef:'fixture'}),estimatedAveragePlayerSalary:{status:'UNKNOWN',reason:'irrelevant'},windows:known({offseasonStartAt:'2027-04-20T00:00:00Z',regularSeasonStartAt:'2027-10-20T23:00:00Z',rookieExtensionOpenAt:'2027-07-06T16:01:00Z',rookieExtensionCloseAt:'2027-10-19T22:00:00Z',lastCompletedRegularSeason:2026})};
  const proposal:ExtensionProposal={playerId:id,teamId:'T00',currentContractId:'c',firstSeason:2028,firstYearTerms:{kind:'DV_PERCENT',basisPoints:3200},percentageYears:Array.from({length:5},(_,i)=>({season:2028+i,relativeToFirstYearBasisPoints:10000+i*800,option:'NONE',guarantee:'FULL'}))};
  return validateDesignatedVeteranExtension(current,proposal,player,ctx);
}
it('real season-loop recognition feeds the pure designated-veteran validator; eligibility without an award cannot qualify',async()=>{
  const {advance}=await import('../season/loop.js');
  const s=awardSave(); addLogs(s,'p','T00',full(70),{pts:40,fgm:15,fga:25,ftm:10,fta:10,orb:2,drb:10,ast:10,stl:3,blk:3,tov:1,pf:1,ptsAgainst:30,oppPoss:50}); for(let i=0;i<15;i++) addLogs(s,`other${i}`,'T00',full(70)); addLogs(s,'loser','T01',full(70),{pts:1,fgm:0,fga:1,ftm:1,fta:1,orb:0,drb:0,ast:0,stl:0,blk:0,tov:4,pf:4,ptsAgainst:100,oppPoss:50});
  advance(s,'day');
  const history=gatherAwardHistory(s,'p',at);
  expect(dvWithHistory(history).legal).toBe(true);
  const loser=gatherAwardHistory(s,'loser',at);
  if(loser.status!=='KNOWN') throw Error('coverage');
  expect(loser.value.awards).toEqual([]);
  expect(dvWithHistory(loser,'loser').legal).toBe(false);
});
it('normalizes imported fractional award instants only after exact asOf filtering for the pure validator',()=>{
  const s=awardSave();addLogs(s,'p','T00',full(65));
  const source='fractional official award';
  importTrustedExtensionEvidence(s,{version:1,source:{ref:'fixture:fractional',content:source,digest:createHash('sha256').update(source).digest('hex')},recordedAt:'2026-09-01T00:00:00.000Z',evidence:[{id:'fcov',kind:'AWARD_HISTORY_COVERAGE',subjectId:'p',contractId:null,season:null,effectiveAt:'2026-09-01T00:00:00.000Z',supersedesId:null,status:'KNOWN',payload:{playerId:'p',completeSeasons:[2025]},reason:null}],accolades:[{id:'facc',playerId:'p',season:2025,type:'MVP',awardedAt:'2026-05-01T00:00:00.123Z',recognition:'OFFICIAL_FINAL',evidenceId:'fcov',eligibility:{kind:'OFFICIAL_FINAL_AWARD'},supersedesId:null}]});
  expect(dvWithHistory(gatherAwardHistory(s,'p',at)).legal).toBe(true);
});

it('digest binds team results, prior award history and coverage population independent of unchanged log stats',()=>{
  const build=()=>{const s=awardSave();addLogs(s,'p','T00',full(70));addLogs(s,'bench','T01',[0]);return s;};
  const baseline=build(), wins=build(), prior=build(), population=build();
  wins.sqlite.prepare("UPDATE game SET home_score=90 WHERE id='a1'").run();
  seedHistory(prior,'p',[2024,2025]);
  population.sqlite.prepare("UPDATE player SET retired_season=2026 WHERE person_id='bench'").run();
  const digests=[baseline,wins,prior,population].map(s=>{finalize(s);return (s.sqlite.prepare('SELECT input_digest FROM season_award_run').get() as {input_digest:string}).input_digest;});
  expect(new Set(digests).size).toBe(4);
});
