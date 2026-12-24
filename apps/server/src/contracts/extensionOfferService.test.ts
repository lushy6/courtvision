import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSaveDb, leagueFinancials, season, type SaveHandle } from '@nba/schema';
import { createHash } from 'node:crypto';
import { financialsRowFor } from '../draft/testFixture.js';
import { importTrustedExtensionEvidence } from './extensionEvidence.js';
import { readExtensions } from './extensionReadService.js';
import Fastify from 'fastify';
import { registerExtensionRoutes } from './extensionRoutes.js';
const saves: SaveHandle[] = [];
afterEach(() => saves.splice(0).forEach(s => s.close()));
function fixture(path=':memory:') {
    const s = openSaveDb(path);
    saves.push(s);
    s.sqlite.exec(`INSERT INTO team(id,abbrev,city,name,conference,division,bae_used_seasons,designated_player_slots_used) VALUES('T','TT','Test','Team','EAST','ATLANTIC','[]',0);
 INSERT INTO save_meta(id,name,save_seed,engine_version,schema_version,user_team_id,current_date,day_index,settings,created_at) VALUES('save','Test',1,'test',5,'T','2026-11-12',0,'{}','2026-11-12');
 INSERT INTO person(id,first_name,last_name,nationality,kind) VALUES('P','Test','Player','[]','PLAYER');
 INSERT INTO player(person_id,positions,yos,no_trade_clause,injury_status) VALUES('P','[]',4,0,'HEALTHY');
 INSERT INTO roster_slot(id,team_id,player_id,slot_type,since,two_way_active_games,is_inactive) VALUES('R','T','P','STANDARD','2026-07-01',0,0);
 INSERT INTO contract(id,player_id,team_id,type,mechanism,signed_date,start_season,trade_kicker_waived,is_designated,conditional_max_clause,poison_pill_active,over38_adjust,signed_via_sign_and_trade,offer_sheet_arenas_averaging) VALUES('C','P','T','STANDARD','CAP_ROOM','2024-07-01',2024,0,0,0,0,0,0,0);
 INSERT INTO contract_year(id,contract_id,team_id,season,base_salary,cap_hit,tax_hit,guarantee_type,guarantee_amount,option_type,likely_bonus,unlikely_bonus,is_reimbursed_min) VALUES('Y','C','T',2026,10000000,10000000,10000000,'FULL',10000000,'NONE',0,0,0);`);
    return s;
}
function trust(s: SaveHandle) {
    const at = '2026-11-12T17:01:00.000Z';
    const row = (id: string, kind: string, payload: unknown, subjectId = 'P', contractId: string | null = 'C', season: number | null = null) => ({ id, kind, subjectId, contractId, season, effectiveAt: at, status: 'KNOWN', payload, reason: null, supersedesId: null });
    const history = { playerId: 'P', teamId: 'T', originalExecutedOn: '2024-07-01', originalTermSeasons: [2024, 2025, 2026], latestExtension: null, latestRenegotiation: null, etoExercised: false, optionResolution: { kind: 'NO_OPTION' }, firstContractTeamId: 'T', firstContractSeason: 2022, movements: [], completionBird: 'FULL_BIRD', isCurrentUnterminatedContract: true, priorSeasonOpeners: [], coverage: { firstSeason: 2022, through: at, originalTerm: true, latestExtendedTerm: true, movements: true, renegotiations: true, options: true }, termYears: [2024, 2025, 2026].map(season => ({ season, baseSalary: 10000000, capHit: 10000000, taxHit: 10000000, guaranteeType: 'FULL', guaranteeAmount: 10000000, optionType: 'NONE', optionExercised: null, likelyBonus: 0, unlikelyBonus: 0 })) };
    const evidence = [row('history', 'CONTRACT_HISTORY', history), row('service', 'SERVICE_HISTORY', { playerId: 'P', yosAtSigning: 4, yosAtExtensionStart: 5, completionBird: 'FULL_BIRD', firstSeason: 2022, through: at, creditPolicyRef: 'fixture:service' }), row('average', 'ESTIMATED_AVERAGE', { season: 2026, amount: 10000000 }, 'LEAGUE', null, 2026), row('windows', 'EXTENSION_WINDOWS', { offseasonStartAt: '2026-07-01T04:00:00.000Z', regularSeasonStartAt: '2026-10-20T23:00:00.000Z', rookieExtensionOpenAt: '2026-07-01T16:01:00.000Z', rookieExtensionCloseAt: '2026-10-19T22:00:00.000Z', lastCompletedRegularSeason: 2025, calendarVersion: 'fixture:calendar' }, 'LEAGUE', null, 2026), row('minimum', 'MINIMUM_SALARY', { contractFirstSeason: 2024, payableSeason: 2027, contractYear: 4, yos: 5, amount: 2000000, scaleRef: 'fixture:original-2024-matrix' }, 'P', 'C', 2027)];
    const content = 'Synthetic trusted fixture, not real League source';
    importTrustedExtensionEvidence(s, { version: 1, source: { ref: 'fixture:complete', content, digest: createHash('sha256').update(content).digest('hex') }, recordedAt: at, evidence, accolades: [] });
    for (const year of [2026, 2027, 2028]) {
        s.db.insert(season).values({ season: year, phase: 'TRAINING_CAMP_PRESEASON' }).run();
        s.db.insert(leagueFinancials).values({ ...financialsRowFor(year, []), isProjection: year !== 2026 }).run();
    }
}

function snapshot(s: SaveHandle) {
  return Object.fromEntries((s.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as {name:string}[]).map(({name})=>[name,s.sqlite.prepare(`SELECT * FROM "${name}"`).all()]));
}
async function setup() { const s=fixture(); trust(s); const app=Fastify(); registerExtensionRoutes(app,s); return {s,app}; }
function input(s:SaveHandle, key='request-1') {return {playerId:'P',contractId:'C',expectedVersion:readExtensions(s).stateVersion,firstSeason:2027,salaries:[12000000,12000000],idempotencyKey:key};}
it('submits pending through HTTP, retries before changed world validation, withdraws and reoffers without payroll effects', async()=>{
 const {s,app}=await setup(); try {
 const body=input(s), before=snapshot(s);
 const r=await app.inject({method:'POST',url:'/api/contracts/extensions/offers',payload:body}); expect(r.statusCode).toBe(200); const result=r.json(); expect(result.applied).toBe(true); expect(result.offer).toMatchObject({status:'PENDING',respondOn:'2026-11-13T17:01:00.000Z',expiresAt:'2026-11-19T17:01:00.000Z'});
 const after=snapshot(s); expect((after.save_meta as any[]).map(({settings,...r})=>r)).toEqual((before.save_meta as any[]).map(({settings,...r})=>r)); expect(JSON.parse((after.save_meta as any[])[0].settings)).toHaveProperty('extensionContinuityV1'); for(const name of Object.keys(before).filter(n=>!['extension_offer','save_meta'].includes(n))) expect(after[name],name).toEqual(before[name]);
 s.sqlite.exec("UPDATE save_meta SET current_date='2026-11-13'");
 const retry=await app.inject({method:'POST',url:'/api/contracts/extensions/offers',payload:body}); expect(retry.statusCode).toBe(200); expect(retry.json()).toEqual({...result,applied:false});
 expect((await app.inject({method:'POST',url:'/api/contracts/extensions/offers',payload:{...body,expectedVersion:readExtensions(s).stateVersion}})).json().applied).toBe(false);
 expect((await app.inject({method:'POST',url:'/api/contracts/extensions/offers',payload:{...body,salaries:[13000000,13000000]}})).statusCode).toBe(409);
 const url=`/api/contracts/extensions/offers/${result.offer.id}/withdraw`;
 const withdrawal=await app.inject({method:'POST',url,payload:{}}); expect(withdrawal.statusCode).toBe(200); expect(withdrawal.json().offer.status).toBe('WITHDRAWN');
 expect((await app.inject({method:'POST',url,payload:{}})).json().applied).toBe(false);
 s.sqlite.exec("UPDATE save_meta SET current_date='2026-11-12'");
 const reoffer=await app.inject({method:'POST',url:'/api/contracts/extensions/offers',payload:input(s,'request-2')}); expect(reoffer.statusCode).toBe(200); expect(reoffer.json().offer.id).not.toBe(result.offer.id);
 }finally{await app.close();}
});
it('rejects stale, foreign, malformed, fact injection and pending nonflat terms atomically',async()=>{
 const {s,app}=await setup(); try {const body=input(s); for(const [change,status] of [[{expectedVersion:'a'.repeat(64)},409],[{contractId:'foreign'},404],[{salaries:[1.5]},400],[{evidence:{}},400],[{consent:true},400],[{idempotencyKey:''},400],[{salaries:[12000000,12960000]},422]] as const){ const before=snapshot(s); const r=await app.inject({method:'POST',url:'/api/contracts/extensions/offers',payload:{...body,...change}}); expect(r.statusCode,r.body).toBe(status); expect(snapshot(s)).toEqual(before); }}finally{await app.close();}
});
it('one pending contract is enforced and a late insert failure rolls continuity settings back',async()=>{
 const {s,app}=await setup(); try {
 s.sqlite.exec("CREATE TRIGGER reject_offer BEFORE INSERT ON extension_offer BEGIN SELECT RAISE(ABORT,'injected late insert failure'); END");
 const body=input(s),before=snapshot(s); expect((await app.inject({method:'POST',url:'/api/contracts/extensions/offers',payload:body})).statusCode).toBe(500); expect(snapshot(s)).toEqual(before);
 s.sqlite.exec('DROP TRIGGER reject_offer');
 expect((await app.inject({method:'POST',url:'/api/contracts/extensions/offers',payload:input(s)})).statusCode).toBe(200);
 const stable=snapshot(s); expect((await app.inject({method:'POST',url:'/api/contracts/extensions/offers',payload:input(s,'other-key')})).statusCode).toBe(409); expect(snapshot(s)).toEqual(stable);
 }finally{await app.close();}
});

it('reopens pending receipts and preserves own-team withdrawal authority and read purity',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'extension-offer-')),path=join(dir,'save.sqlite');
 let s=fixture(path); trust(s); let app=Fastify(); registerExtensionRoutes(app,s);
 try {
 const body=input(s),created=(await app.inject({method:'POST',url:'/api/contracts/extensions/offers',payload:body})).json();
 await app.close(); s.close(); saves.splice(saves.indexOf(s),1);
 s=openSaveDb(path); saves.push(s); app=Fastify(); registerExtensionRoutes(app,s);
 const stable=snapshot(s);
 expect((await app.inject({method:'POST',url:'/api/contracts/extensions/offers',payload:body})).json()).toEqual({...created,applied:false});
 const v=(await app.inject({method:'GET',url:'/api/contracts/extensions'})).json();
 const {idempotencyKey,...terms}=body;
 const p=await app.inject({method:'POST',url:'/api/contracts/extensions/preview',payload:{...terms,expectedVersion:v.stateVersion,salaries:[12000000,12960000]}});
 expect(p.json()).toMatchObject({legal:true,submission:{available:false,blockers:[{code:'EXTENSION_PENDING_FLAT_SCHEDULE_REQUIRED'}]}});
 expect(snapshot(s)).toEqual(stable);
 const url=`/api/contracts/extensions/offers/${created.offer.id}/withdraw`;
 expect((await app.inject({method:'POST',url,payload:{accept:true}})).statusCode).toBe(400);
 s.sqlite.exec("UPDATE save_meta SET user_team_id=NULL");
 expect((await app.inject({method:'POST',url,payload:{}})).statusCode).toBe(422);
 s.sqlite.exec("INSERT INTO team SELECT 'F','FF',city,name,conference,division,primary_color,secondary_color,bae_used_seasons,designated_player_slots_used,data_quality FROM team WHERE id='T'; UPDATE save_meta SET user_team_id='F'");
 const foreign=snapshot(s); expect((await app.inject({method:'POST',url,payload:{}})).statusCode).toBe(404); expect(snapshot(s)).toEqual(foreign);
 }finally{await app.close(); s.close(); saves.splice(saves.indexOf(s),1); rmSync(dir,{recursive:true,force:true});}
});
it('maps a concurrent SQLite writer to retryable 503 without partial offer or baseline',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'extension-busy-')),path=join(dir,'save.sqlite'),s=fixture(path); trust(s);
 const other=openSaveDb(path),app=Fastify(); registerExtensionRoutes(app,s);
 try {s.sqlite.pragma('busy_timeout=1'); const body=input(s),before=snapshot(s); other.sqlite.exec('BEGIN IMMEDIATE');
 const response=await app.inject({method:'POST',url:'/api/contracts/extensions/offers',payload:body}); expect(response.statusCode).toBe(503); expect(snapshot(s)).toEqual(before);
 }finally{if(other.sqlite.inTransaction)other.sqlite.exec('ROLLBACK');other.close();await app.close();s.close();saves.splice(saves.indexOf(s),1);rmSync(dir,{recursive:true,force:true});}
});

it('rolls back submission when the continuity checkpoint write fails',async()=>{
 const {s,app}=await setup(); try {
 s.sqlite.exec("CREATE TRIGGER reject_checkpoint BEFORE UPDATE OF settings ON save_meta BEGIN SELECT RAISE(ABORT,'injected checkpoint failure'); END");
 const body=input(s),before=snapshot(s); expect((await app.inject({method:'POST',url:'/api/contracts/extensions/offers',payload:body})).statusCode).toBe(500); expect(snapshot(s)).toEqual(before);
 }finally{await app.close();}
});
