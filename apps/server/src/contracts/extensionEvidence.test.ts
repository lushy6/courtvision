import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { openSaveDb, type SaveHandle } from '@nba/schema';
import { importTrustedExtensionEvidence, importTrustedExtensionEvidenceInTransaction, readEffectiveExtensionEvidence } from './extensionEvidence.js';
const saves: SaveHandle[] = [];
afterEach(() => { for (const s of saves.splice(0)) s.close(); });
function fixture() {
  const s = openSaveDb(':memory:'); saves.push(s);
  s.sqlite.exec(`INSERT INTO team(id,abbrev,city,name,conference,division,bae_used_seasons,designated_player_slots_used) VALUES ('T','TT','Test','Team','EAST','ATLANTIC','[]',0);
    INSERT INTO person(id,first_name,last_name,nationality,kind) VALUES ('P','Test','Player','[]','PLAYER'),('P2','Other','Player','[]','PLAYER');
    INSERT INTO player(person_id,positions,yos,no_trade_clause,injury_status) VALUES ('P','[]',4,0,'HEALTHY'),('P2','[]',4,0,'HEALTHY');
    INSERT INTO contract(id,player_id,team_id,type,mechanism,signed_date,start_season,trade_kicker_waived,is_designated,conditional_max_clause,poison_pill_active,over38_adjust,signed_via_sign_and_trade,offer_sheet_arenas_averaging) VALUES ('C','P','T','STANDARD','CAP_ROOM','2024-07-01',2024,0,0,0,0,0,0,0);`);
  return s;
}
function batch() {
  const content = 'Synthetic test source; explicitly not real League history.';
  return { version: 1, source: { ref: 'fixture:history:v1', content, digest: createHash('sha256').update(content).digest('hex') }, recordedAt: '2026-11-12T00:00:00.000Z', evidence: [{ id: 'e1', kind: 'SERVICE_HISTORY', subjectId: 'P', contractId: 'C', season: null, effectiveAt: '2026-11-01T00:00:00.000Z', supersedesId: null, status: 'KNOWN', payload: { playerId: 'P', yosAtSigning: 2, yosAtExtensionStart: 5, completionBird: 'FULL_BIRD', firstSeason: 2022, through: '2026-11-01T00:00:00.000Z', creditPolicyRef: 'fixture:service' }, reason: null }], accolades: [] };
}
describe('internal trusted extension evidence boundary', () => {
  it('requires the caller transaction on the internal entry and preserves its rollback boundary',()=>{
    const s=fixture();
    expect(()=>importTrustedExtensionEvidenceInTransaction(s,batch())).toThrow(/outer write transaction/);
    expect(s.sqlite.transaction(()=>importTrustedExtensionEvidenceInTransaction(s,batch())).immediate()).toEqual({insertedEvidence:1,insertedAccolades:0});
    const b=batch();b.evidence[0]!.id='new-internal';b.evidence[0]!.supersedesId='e1' as any;
    const before=s.sqlite.serialize();
    expect(()=>s.sqlite.transaction(()=>{importTrustedExtensionEvidenceInTransaction(s,b);throw new Error('caller rollback');}).immediate()).toThrow('caller rollback');
    expect(s.sqlite.serialize()).toEqual(before);
    const conflict=batch();conflict.evidence[0]!.payload.yosAtSigning=3;
    expect(()=>s.sqlite.transaction(()=>importTrustedExtensionEvidenceInTransaction(s,conflict)).immediate()).toThrow(/Conflicting evidence/);
  });
  it('keeps missing history UNKNOWN and imports idempotently without authorizing an extension', () => {
    const s = fixture();
    expect(readEffectiveExtensionEvidence(s, { kind: 'CONTRACT_HISTORY', subjectId: 'P', contractId: 'C', season: null }, '2026-11-12T00:00:00.000Z')).toMatchObject({ status: 'UNKNOWN' });
    expect(importTrustedExtensionEvidence(s, batch())).toEqual({ insertedEvidence: 1, insertedAccolades: 0 });
    expect(importTrustedExtensionEvidence(s, batch())).toEqual({ insertedEvidence: 0, insertedAccolades: 0 });
    expect(readEffectiveExtensionEvidence(s, { kind: 'SERVICE_HISTORY', subjectId: 'P', contractId: 'C', season: null }, '2026-11-12T00:00:00.000Z')).toMatchObject({ status: 'KNOWN', ref: 'e1' });
    expect(s.sqlite.prepare('SELECT COUNT(*) n FROM extension_offer').get()).toEqual({ n: 0 });
  });
  it.each(['digest','extra','identity','fraction','unknown','coverage'])('rejects %s abuse atomically', attack => {
    const s = fixture(), b: any = batch();
    if (attack === 'digest') b.source.digest = 'a'.repeat(64);
    if (attack === 'extra') b.evidence[0].payload.official = true;
    if (attack === 'identity') b.evidence[0].subjectId = 'P2';
    if (attack === 'fraction') b.evidence[0].payload.yosAtSigning = 2.5;
    if (attack === 'unknown') b.evidence[0].status = 'UNKNOWN';
    if (attack === 'coverage') b.evidence[0].payload.through = '2021-01-01T00:00:00.000Z';
    expect(() => importTrustedExtensionEvidence(s,b)).toThrow();
    expect(s.sqlite.prepare('SELECT COUNT(*) n FROM cba_evidence').get()).toEqual({ n: 0 });
  });
  it('rejects conflicting IDs and forked/cross-subject revisions; keeps old facts immutable', () => {
    const s=fixture(), b=batch(); importTrustedExtensionEvidence(s,b);
    const conflict=structuredClone(b); conflict.evidence[0]!.payload.yosAtSigning=3;
    expect(() => importTrustedExtensionEvidence(s,conflict)).toThrow(/conflict/i);
    const revision=structuredClone(b); revision.evidence[0]!.id='e2'; revision.evidence[0]!.supersedesId='e1' as any; revision.evidence[0]!.effectiveAt='2026-11-05T00:00:00.000Z'; revision.evidence[0]!.payload.through='2026-11-05T00:00:00.000Z';
    expect(importTrustedExtensionEvidence(s,revision).insertedEvidence).toBe(1);
    expect(readEffectiveExtensionEvidence(s,{kind:'SERVICE_HISTORY',subjectId:'P',contractId:'C',season:null},'2026-11-02T00:00:00.000Z')).toMatchObject({ref:'e1'});
    expect(readEffectiveExtensionEvidence(s,{kind:'SERVICE_HISTORY',subjectId:'P',contractId:'C',season:null},'2026-11-06T00:00:00.000Z')).toMatchObject({ref:'e2'});
    const fork=structuredClone(revision); fork.evidence[0]!.id='e3'; expect(() => importTrustedExtensionEvidence(s,fork)).toThrow();
    expect(() => s.sqlite.prepare('UPDATE cba_evidence SET reason=? WHERE id=?').run('bad','e1')).toThrow(/immutable/);
  });
});

function historyBatch(): any {
  const b:any=batch(); b.evidence[0].kind='CONTRACT_HISTORY';
  b.evidence[0].payload={playerId:'P',teamId:'T',originalExecutedOn:'2024-07-01',originalTermSeasons:[2024,2025,2026],latestExtension:null,latestRenegotiation:null,etoExercised:false,optionResolution:{kind:'NO_OPTION'},firstContractTeamId:'T',firstContractSeason:2022,movements:[],completionBird:'FULL_BIRD',isCurrentUnterminatedContract:true,priorSeasonOpeners:[],coverage:{firstSeason:2022,through:'2026-11-01T00:00:00.000Z',originalTerm:true,latestExtendedTerm:true,movements:true,renegotiations:true,options:true},termYears:[2024,2025,2026].map(season=>({season,baseSalary:1_000_000,capHit:1_000_000,taxHit:1_000_000,guaranteeType:'FULL',guaranteeAmount:1_000_000,optionType:'NONE',optionExercised:null,likelyBonus:0,unlikelyBonus:0}))};
  return b;
}
describe('contract and award authority validation',()=>{
  it('imports a complete sourced fixture term and rejects contradictions to actual saved years',()=>{
    const s=fixture();
    s.sqlite.exec(`INSERT INTO contract_year(id,contract_id,team_id,season,base_salary,cap_hit,tax_hit,guarantee_type,guarantee_amount,option_type,likely_bonus,unlikely_bonus,is_reimbursed_min) VALUES ('CY','C','T',2026,1000000,1000000,1000000,'FULL',1000000,'NONE',0,0,0)`);
    const bad=historyBatch(); bad.evidence[0].payload.termYears[2].capHit++;
    expect(()=>importTrustedExtensionEvidence(s,bad)).toThrow(/contradicts/);
    expect(importTrustedExtensionEvidence(s,historyBatch()).insertedEvidence).toBe(1);
    expect(readEffectiveExtensionEvidence(s,{kind:'CONTRACT_HISTORY',subjectId:'P',contractId:'C',season:null},'2026-11-12T00:00:00.000Z')).toMatchObject({status:'KNOWN',value:{latestRenegotiation:null,movements:[]}});
  });
  it.each(['incomplete','missing-year','option','movement','future','null-negative'])('rejects %s history rather than fabricating a favorable fact',attack=>{
    const s=fixture(),b=historyBatch(),p=b.evidence[0].payload;
    if(attack==='incomplete') p.coverage.movements=false;
    if(attack==='missing-year') p.termYears.pop();
    if(attack==='option') p.termYears[2].optionType='PLAYER';
    if(attack==='movement') p.firstContractTeamId='unknown-team';
    if(attack==='future') p.coverage.through='2027-01-01T00:00:00.000Z';
    if(attack==='null-negative') p.latestRenegotiation={executedOn:null,maxSalaryIncreaseBasisPoints:0};
    expect(()=>importTrustedExtensionEvidence(s,b)).toThrow();
    expect(s.sqlite.prepare('SELECT COUNT(*) n FROM cba_evidence').get()).toEqual({n:0});
  });
  it('persists explicit UNKNOWN and rolls back earlier valid inserts when later record conflicts',()=>{
    const s=fixture(),b:any=batch(); b.evidence[0].status='UNKNOWN'; b.evidence[0].payload=null; b.evidence[0].reason='Actual service history not provided';
    expect(importTrustedExtensionEvidence(s,b).insertedEvidence).toBe(1);
    const two:any=batch(); two.evidence[0].id='new'; two.evidence[0].kind='AWARD_HISTORY_COVERAGE'; two.evidence[0].contractId=null; two.evidence[0].payload={playerId:'P',completeSeasons:[2025]};
    two.evidence.push({...batch().evidence[0],id:'bad',subjectId:'P2'});
    expect(()=>importTrustedExtensionEvidence(s,two)).toThrow();
    expect(s.sqlite.prepare('SELECT id,status FROM cba_evidence').all()).toEqual([{id:'e1',status:'UNKNOWN'}]);
  });
  it.each(['oversized','prototype','invalid-kind','nan','wrong-digest-format'])('rejects bounded-shape abuse: %s',attack=>{
    const s=fixture(),b:any=batch();
    if(attack==='oversized') b.evidence[0].payload.creditPolicyRef='a'.repeat(513);
    if(attack==='prototype') b.evidence[0].payload=JSON.parse('{"__proto__":{"official":true}}');
    if(attack==='invalid-kind') b.evidence[0].kind='CLIENT_OFFICIAL';
    if(attack==='nan') b.evidence[0].payload.yosAtSigning=NaN;
    if(attack==='wrong-digest-format') b.source.digest='digest';
    expect(()=>importTrustedExtensionEvidence(s,b)).toThrow();
  });
  it('imports explicit official final accolades with coverage, supports immutable revocation and rejects award injection mismatches',async()=>{
    const {readEffectivePlayerAccolades}=await import('./extensionEvidence.js');
    const s=fixture(),b:any=batch(); b.evidence[0].kind='AWARD_HISTORY_COVERAGE'; b.evidence[0].contractId=null; b.evidence[0].payload={playerId:'P',completeSeasons:[2025]};
    b.accolades=[{id:'award-1',playerId:'P',season:2025,type:'MVP',awardedAt:'2026-05-01T00:00:00.000Z',recognition:'OFFICIAL_FINAL',evidenceId:'e1',eligibility:{kind:'OFFICIAL_FINAL_AWARD'},supersedesId:null}];
    const foreign=structuredClone(b); foreign.accolades[0].playerId='P2'; expect(()=>importTrustedExtensionEvidence(s,foreign)).toThrow(/coverage/);
    expect(s.sqlite.prepare('SELECT COUNT(*) n FROM cba_evidence').get()).toEqual({n:0});
    expect(importTrustedExtensionEvidence(s,b)).toEqual({insertedEvidence:1,insertedAccolades:1});
    expect(importTrustedExtensionEvidence(s,b)).toEqual({insertedEvidence:0,insertedAccolades:0});
    expect(readEffectivePlayerAccolades(s,'P','2026-11-02T00:00:00.000Z')).toMatchObject([{id:'award-1',recognition:'OFFICIAL_FINAL'}]);
    const revision=structuredClone(b); revision.evidence[0].id='e2'; revision.evidence[0].supersedesId='e1'; revision.evidence[0].effectiveAt='2026-11-05T00:00:00.000Z'; revision.accolades[0]={...b.accolades[0],id:'award-2',evidenceId:'e2',recognition:'REVOKED',supersedesId:'award-1'};
    expect(importTrustedExtensionEvidence(s,revision)).toEqual({insertedEvidence:1,insertedAccolades:1});
    expect(readEffectivePlayerAccolades(s,'P','2026-11-02T00:00:00.000Z')).toMatchObject([{id:'award-1'}]);
    expect(readEffectivePlayerAccolades(s,'P','2026-11-06T00:00:00.000Z')).toMatchObject([{id:'award-2',recognition:'REVOKED'}]);
    const conflict=structuredClone(revision); conflict.accolades[0].recognition='OFFICIAL_FINAL'; expect(()=>importTrustedExtensionEvidence(s,conflict)).toThrow(/conflict/i);
  });
});

describe('applicable contract minimum source authority',()=>{
  function minimumBatch():any {
    const b:any=batch(); const h=historyBatch(); h.evidence[0].id='minimum-history'; b.evidence.unshift(h.evidence[0]); b.evidence.push({id:'min',kind:'MINIMUM_SALARY',subjectId:'P',contractId:'C',season:2027,effectiveAt:b.evidence[0].effectiveAt,supersedesId:null,status:'KNOWN',payload:{contractFirstSeason:2024,payableSeason:2027,contractYear:4,yos:5,amount:3_000_000,scaleRef:'fixture:2024-scale:year4:yos5'},reason:null}); return b;
  }
  it('imports a sourced row with exact original first season, payable year and service evidence',()=>{
    const s=fixture(); expect(importTrustedExtensionEvidence(s,minimumBatch()).insertedEvidence).toBe(3);
    expect(readEffectiveExtensionEvidence(s,{kind:'MINIMUM_SALARY' as any,subjectId:'P',contractId:'C',season:2027},'2026-11-12T00:00:00.000Z')).toMatchObject({status:'KNOWN',value:{contractFirstSeason:2024,contractYear:4,yos:5,amount:3_000_000}});
  });
  it.each(['wrong-start','wrong-year','wrong-yos','missing-service','zero','current-scale-fallback'])('rejects minimum %s',attack=>{
    const s=fixture(),b=minimumBatch(),p=b.evidence[2].payload;
    if(attack==='wrong-start') p.contractFirstSeason=2025;
    if(attack==='wrong-year') p.contractYear=3;
    if(attack==='wrong-yos') p.yos=6;
    if(attack==='missing-service') b.evidence.splice(1,1);
    if(attack==='zero') p.amount=0;
    if(attack==='current-scale-fallback') delete p.scaleRef;
    expect(()=>importTrustedExtensionEvidence(s,b)).toThrow(); expect(s.sqlite.prepare('SELECT COUNT(*) n FROM cba_evidence').get()).toEqual({n:0});
  });
});

describe('independent authority review regressions',()=>{
  function coverageBatch(): any {
    const b:any=batch(); b.evidence[0].kind='AWARD_HISTORY_COVERAGE'; b.evidence[0].contractId=null; b.evidence[0].effectiveAt='2026-06-01T00:00:00.000Z'; b.evidence[0].payload={playerId:'P',completeSeasons:[2025]}; return b;
  }
  const award=(evidenceId='e1')=>({id:'review-award',playerId:'P',season:2025,type:'MVP',awardedAt:'2026-05-01T00:00:00.000Z',recognition:'OFFICIAL_FINAL',evidenceId,eligibility:{kind:'OFFICIAL_FINAL_AWARD'},supersedesId:null});
  function truncated(s:SaveHandle):any {
    s.sqlite.exec(`UPDATE contract SET start_season=2026,signed_date='2026-07-01' WHERE id='C'; INSERT INTO contract_year(id,contract_id,team_id,season,base_salary,cap_hit,tax_hit,guarantee_type,guarantee_amount,option_type,likely_bonus,unlikely_bonus,is_reimbursed_min) VALUES ('CY','C','T',2026,1000000,1000000,1000000,'FULL',1000000,'NONE',0,0,0)`);
    const h=historyBatch(); h.evidence[0].id='history'; const p=h.evidence[0].payload; p.originalExecutedOn='2023-07-01'; p.originalTermSeasons=[2023,2024,2025,2026]; p.termYears.unshift({...p.termYears[0],season:2023});
    const b:any=batch(); b.evidence.unshift(h.evidence[0]); importTrustedExtensionEvidence(s,b);
    const min:any=batch(); min.evidence=[{id:'review-min',kind:'MINIMUM_SALARY',subjectId:'P',contractId:'C',season:2027,effectiveAt:b.evidence[0].effectiveAt,supersedesId:null,status:'KNOWN',payload:{contractFirstSeason:2023,payableSeason:2027,contractYear:5,yos:5,amount:3_000_000,scaleRef:'fixture:2023-scale:year5:yos5'},reason:null}]; return min;
  }
  it('uses trusted original2023/year5 for retained2026-only save metadata',()=>{
    const s=fixture(),min=truncated(s);
    expect(importTrustedExtensionEvidence(s,min).insertedEvidence).toBe(1);
  });
  it('rejects false retained2026/year2 origin despite raw startSeason matching',()=>{
    const s=fixture(),min=truncated(s); min.evidence[0].payload.contractFirstSeason=2026; min.evidence[0].payload.contractYear=2;
    expect(()=>importTrustedExtensionEvidence(s,min)).toThrow(/original|history|identity/i);
    expect(s.sqlite.prepare("SELECT id FROM cba_evidence WHERE id='review-min'").get()).toBeUndefined();
  });
  it('requires complete original history rather than raw startSeason fallback',()=>{
    const s=fixture(),b:any=batch(); importTrustedExtensionEvidence(s,b);
    b.evidence=[{id:'review-min',kind:'MINIMUM_SALARY',subjectId:'P',contractId:'C',season:2027,effectiveAt:b.evidence[0].effectiveAt,supersedesId:null,status:'KNOWN',payload:{contractFirstSeason:2024,payableSeason:2027,contractYear:4,yos:5,amount:3_000_000,scaleRef:'fixture:scale'},reason:null}];
    expect(()=>importTrustedExtensionEvidence(s,b)).toThrow(/history/i);
  });
  it('rejects a successor effective under coverage older than its predecessor',async()=>{
    const {readEffectivePlayerAccolades}=await import('./extensionEvidence.js');
    const s=fixture(),b=coverageBatch(); importTrustedExtensionEvidence(s,b);
    const newer=structuredClone(b); newer.evidence[0].id='e2'; newer.evidence[0].supersedesId='e1'; newer.evidence[0].effectiveAt='2026-11-01T00:00:00.000Z'; newer.accolades=[award('e2')]; importTrustedExtensionEvidence(s,newer);
    expect(readEffectivePlayerAccolades(s,'P','2026-06-02T00:00:00.000Z')).toEqual([]);
    const older=structuredClone(b); older.evidence=[]; older.accolades=[{...award(),id:'review-revoked',recognition:'REVOKED',supersedesId:'review-award'}];
    expect(()=>importTrustedExtensionEvidence(s,older)).toThrow(/chronology|effective/i);
    expect(readEffectivePlayerAccolades(s,'P','2026-06-02T00:00:00.000Z')).toEqual([]);
    expect(s.sqlite.prepare("SELECT id FROM player_accolade WHERE id='review-revoked'").get()).toBeUndefined();
  });
  it('rejects an accolade-only different-source import referencing unrelated older coverage',()=>{
    const s=fixture(),b=coverageBatch(); importTrustedExtensionEvidence(s,b);
    const changed=structuredClone(b); changed.evidence=[]; changed.accolades=[award()]; changed.source.ref='fixture:actual-award-source'; changed.source.content='Another synthetic award source'; changed.source.digest=createHash('sha256').update(changed.source.content).digest('hex');
    expect(()=>importTrustedExtensionEvidence(s,changed)).toThrow(/source|provenance/i);
    expect(s.sqlite.prepare('SELECT COUNT(*) n FROM player_accolade').get()).toEqual({n:0});
  });
  it('rejects a changed-source retry rather than silently losing its provenance',()=>{
    const s=fixture(),b=coverageBatch(); b.accolades=[award()]; importTrustedExtensionEvidence(s,b);
    const changed=structuredClone(b); changed.evidence=[]; changed.source.ref='fixture:different-award-source';
    expect(()=>importTrustedExtensionEvidence(s,changed)).toThrow(/source|provenance/i);
    expect(s.sqlite.prepare('SELECT COUNT(*) n FROM player_accolade').get()).toEqual({n:1});
  });
});

describe('review fix provenance and chronology guards',()=>{
  function awarded():any {
    const b:any=batch(); b.evidence[0].kind='AWARD_HISTORY_COVERAGE'; b.evidence[0].contractId=null; b.evidence[0].payload={playerId:'P',completeSeasons:[2025]};
    b.accolades=[{id:'source-award',playerId:'P',season:2025,type:'MVP',awardedAt:'2026-05-01T00:00:00.000Z',recognition:'OFFICIAL_FINAL',evidenceId:'e1',eligibility:{kind:'OFFICIAL_FINAL_AWARD'},supersedesId:null}]; return b;
  }
  it.each(['digest','recordedAt'])('rejects same-award changed %s on a same-reference retry',field=>{
    const s=fixture(),b=awarded(); importTrustedExtensionEvidence(s,b); b.evidence=[];
    if(field==='digest') { b.source.content='Different synthetic content'; b.source.digest=createHash('sha256').update(b.source.content).digest('hex'); }
    else b.recordedAt='2026-11-13T00:00:00.000Z';
    expect(()=>importTrustedExtensionEvidence(s,b)).toThrow(/provenance/);
  });
  it('retains a changed award source through explicit immutable evidence and accolade revisions',()=>{
    const s=fixture(),b=awarded(); importTrustedExtensionEvidence(s,b);
    const next=structuredClone(b); next.source.ref='fixture:actual-correction:v2'; next.source.content='Synthetic corrected result'; next.source.digest=createHash('sha256').update(next.source.content).digest('hex'); next.recordedAt='2026-11-13T00:00:00.000Z'; next.evidence[0].id='e2'; next.evidence[0].supersedesId='e1'; next.evidence[0].effectiveAt='2026-11-12T00:00:00.000Z'; next.accolades[0]={...b.accolades[0],id:'corrected-award',evidenceId:'e2',supersedesId:'source-award',recognition:'REVOKED'};
    expect(importTrustedExtensionEvidence(s,next)).toEqual({insertedEvidence:1,insertedAccolades:1});
    expect(s.sqlite.prepare('SELECT a.id,e.source_ref,e.source_digest,e.recorded_at FROM player_accolade a JOIN cba_evidence e ON e.id=a.evidence_id ORDER BY a.id').all()).toEqual([
      {id:'corrected-award',source_ref:next.source.ref,source_digest:next.source.digest,recorded_at:next.recordedAt},
      {id:'source-award',source_ref:b.source.ref,source_digest:b.source.digest,recorded_at:b.recordedAt},
    ]);
  });
  it.each(['effective','recorded'])('rejects direct SQL accolade successors whose evidence moves %s time backward',dimension=>{
    const s=fixture(),b=awarded(); const old=structuredClone(b); old.evidence[0].id='old'; old.evidence[0].effectiveAt='2026-06-01T00:00:00.000Z'; old.recordedAt='2026-07-01T00:00:00.000Z'; if(dimension==='recorded') { old.evidence[0].effectiveAt=b.evidence[0].effectiveAt; old.recordedAt='2026-11-02T00:00:00.000Z'; } old.accolades=[]; importTrustedExtensionEvidence(s,old);
    b.evidence[0].supersedesId='old'; importTrustedExtensionEvidence(s,b);
    expect(()=>s.sqlite.prepare(`INSERT INTO player_accolade(id,player_id,season,type,awarded_at,recognition,evidence_id,eligibility,supersedes_id) VALUES (?,?,?,?,?,?,?,?,?)`).run('backward','P',2025,'MVP','2026-05-01T00:00:00.000Z','REVOKED','old',JSON.stringify({kind:'OFFICIAL_FINAL_AWARD'}),'source-award')).toThrow(/chronology/);
  });
});
