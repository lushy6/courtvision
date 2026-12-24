import { syntheticExtensionLeague, seededWindowPredecessor } from './syntheticExtensionLeague.fixture.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { addDays } from '@nba/core';
import { contractYear, openSaveDb, saveMeta, type EvidenceContractYear, type FixedExtensionAgreement, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { createSaveFromLeague } from '../save/newSave.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { cleanup, financialsRowFor, tempPath, track } from '../draft/testFixture.js';
import { advance } from '../season/loop.js';
import { syncDeadlineReminders, dismissDeadlineReminder } from '../season/deadlineReminders.js';
import { SaveReader } from '../save/readModel.js';
import { readAcceptedCommitments, parseFixedExtensionAgreement } from '../save/extensionCommitments.js';
import { seasonFinancials } from '../save/financials.js';
import { expiringContracts } from '../offseason/qualifyingOffers.js';
import { offseasonContext } from '../offseason/options.js';
import { nextSeasonFinancials } from '../offseason/financials.js';
import { expireContracts, teamSigningState } from '../offseason/freeAgency.js';
import { rosterCounts } from '../offseason/cpuFreeAgency.js';
import { extensionClock } from './extensionClock.js';
import { importTrustedExtensionEvidence } from './extensionEvidence.js';
import { registerExtensionRoutes } from './extensionRoutes.js';
import { submitExtensionOffer } from './extensionOfferService.js';
import { readExtensions, previewExtension, inspectVeteranExtensionAt } from './extensionReadService.js';
import { evaluateExtensionWillingness } from './extensionDecisions.js';
import { reconcileAcceptedExtensionsInTransaction } from './extensionSettlement.js';
import { inspect } from '../transactions/tradeService.js';
import { selectCpuExtensionCandidates } from './cpuExtensions.js';
import { checkExtensionContinuity, registerExtensionBaselineInTransaction } from './extensionContinuity.js';

afterEach(cleanup);
const league = syntheticExtensionLeague(JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')));
const year = (season: number): EvidenceContractYear => ({ season, baseSalary: 5_000_000, capHit: 5_000_000, taxHit: 5_000_000, guaranteeType: 'FULL', guaranteeAmount: 5_000_000, optionType: season >= 2025 ? 'ROOKIE_TEAM_OPTION' : 'NONE', optionExercised: season >= 2025 ? true : null, likelyBonus: 0, unlikelyBonus: 0 });
function world(opts: { path?: string; date?: string; option?: 'EXERCISED' | 'UNKNOWN'; type?: 'ROOKIE_SCALE' | 'STANDARD' } = {}) {
  const save = track(createSaveFromLeague(opts.path ?? ':memory:', league, { name: 'rookie fixed', saveSeed: 41, userTeamId: 'CHI' }));
  const today = opts.date ?? '2026-10-15';
  save.db.update(saveMeta).set({ currentDate: today }).run();
  const c = save.sqlite.prepare(`SELECT c.id,c.player_id FROM contract c JOIN roster_slot r ON r.player_id=c.player_id WHERE c.team_id='CHI' AND c.terminated_date IS NULL AND r.slot_type='STANDARD' ORDER BY c.id LIMIT 1`).get() as { id: string; player_id: string };
  save.sqlite.prepare("UPDATE contract SET type=?,mechanism='ROOKIE_EXCEPTION',signed_date='2023-07-10',start_season=2023,is_designated=0,conditional_max_clause=0,over38_adjust=0,offer_sheet_arenas_averaging=0 WHERE id=?").run(opts.type ?? 'ROOKIE_SCALE', c.id);
  save.sqlite.prepare('UPDATE player SET yos=3,trade_eligible_date=NULL WHERE person_id=?').run(c.player_id);
  save.sqlite.prepare('UPDATE owner SET spending_authority=\'NO_LIMIT\',budget_tolerance=1000000000 WHERE team_id=\'CHI\'').run();
  save.db.delete(contractYear).where(eq(contractYear.contractId, c.id)).run();
  for (const y of [2023,2024,2025,2026]) save.db.insert(contractYear).values({ id: `rookie-y-${y}`, contractId: c.id, teamId: 'CHI', ...year(y), isReimbursedMin: false }).run();
  const m = save.db.select().from(saveMeta).get()!, settings = m.settings as any;
  const financials = { ...settings.offseason?.financials };
  for (let y=2027;y<=2031;y++) financials[String(y)] = { ...financialsRowFor(y, []), isProjection: true };
  save.db.update(saveMeta).set({ settings: { ...settings, offseason: { ...settings.offseason, financials } } }).run();
  const clock = extensionClock(today), through = clock.evidenceAsOf;
  const optionResolution = { kind:'EXERCISED',season:2026,decidedAt:'2025-10-01T16:01:00.000Z',ref:'fixture:option' };
  const history = { playerId:c.player_id,teamId:'CHI',originalExecutedOn:'2023-07-10',originalTermSeasons:[2023,2024,2025,2026],latestExtension:null,latestRenegotiation:null,etoExercised:false,optionResolution,firstContractTeamId:'CHI',firstContractSeason:2023,movements:[],completionBird:'FULL_BIRD',isCurrentUnterminatedContract:true,priorSeasonOpeners:[],coverage:{firstSeason:2023,through,originalTerm:true,latestExtendedTerm:true,movements:true,renegotiations:true,options:true},termYears:[2023,2024,2025,2026].map(year) };
  const service = { playerId:c.player_id,yosAtSigning:3,yosAtExtensionStart:4,completionBird:'FULL_BIRD',firstSeason:2023,through,creditPolicyRef:'fixture:rookie-service' };
  const row = (id:string,kind:string,payload:unknown,subjectId=c.player_id,contractId:string|null=c.id,season:number|null=null) => ({id,kind,payload,subjectId,contractId,season,effectiveAt:through,supersedesId:seededWindowPredecessor(save,kind,season),status:'KNOWN',reason:null});
  const content='SYNTHETIC TEST rookie original term and exercised option, not actual League history';
  importTrustedExtensionEvidence(save,{version:1,source:{ref:'fixture:rookie',content,digest:createHash('sha256').update(content).digest('hex')},recordedAt:through,accolades:[],evidence:[
    row('RH','CONTRACT_HISTORY',history),row('RS','SERVICE_HISTORY',service),
    row('RA','ESTIMATED_AVERAGE',{season:2026,amount:10_000_000},'LEAGUE',null,2026),
    row('RW','EXTENSION_WINDOWS',{offseasonStartAt:'2026-07-01T04:00:00.000Z',regularSeasonStartAt:'2026-10-20T23:00:00.000Z',rookieExtensionOpenAt:'2026-07-06T16:01:00.000Z',rookieExtensionCloseAt:'2026-10-19T22:00:00.000Z',lastCompletedRegularSeason:2025,calendarVersion:'fixture:rookie-windows'},'LEAGUE',null,2026),
    row('RM','MINIMUM_SALARY',{contractFirstSeason:2023,payableSeason:2027,contractYear:5,yos:4,amount:2_000_000,scaleRef:'fixture:2023-matrix'},c.player_id,c.id,2027)
  ] as any});
  if(opts.option==='UNKNOWN')save.sqlite.prepare('UPDATE contract_year SET option_exercised=NULL WHERE contract_id=? AND season=2026').run(c.id);
  const tomorrow=extensionClock(addDays(today,1));
  const threshold=evaluateExtensionWillingness(save,{playerId:c.player_id,contractId:c.id,salaries:[1],clock:tomorrow}).draw.threshold;
  const salary=Math.ceil(threshold*1.1/1000)*1000;
  const terms=()=>({playerId:c.player_id,contractId:c.id,expectedVersion:readExtensions(save).stateVersion,firstSeason:2027,salaries:[salary]});
  return {save,c,clock,tomorrow,salary,terms};
}
const accepted = () => { const w=world(); submitExtensionOffer(w.save,{...w.terms(),idempotencyKey:'rookie'}); advance(w.save,'day'); expect(w.save.sqlite.prepare('SELECT status FROM extension_offer').get()).toEqual({status:'ACCEPTED'}); return w; };

describe('rookie fixed live extension',()=>{
  it('submits via real HTTP, advances to acceptance, and persists readable guaranteed books without a veteran trade lock',async()=>{
    const w=world(),{save,c}=w,app=Fastify(); registerExtensionRoutes(app,save);
    try {
      const before=save.sqlite.serialize();
      const p=(await app.inject({method:'POST',url:'/api/contracts/extensions/preview',payload:w.terms()})).json();
      expect(p.blockers).toEqual([]); expect(p.legal).toBe(true); expect(p.kind).toBe('ROOKIE'); expect(save.sqlite.serialize()).toEqual(before);
      const r=await app.inject({method:'POST',url:'/api/contracts/extensions/offers',payload:{...w.terms(),idempotencyKey:'rookie-http'}});
      expect(r.statusCode,r.body).toBe(200); expect(r.json().offer).toMatchObject({kind:'ROOKIE',modelVersion:'PENDING_EXTENSION_OFFER_V2'});
      expect(advance(save,'day').daysAdvanced).toBe(1);
      expect(save.sqlite.prepare('SELECT status FROM extension_offer').get()).toEqual({status:'ACCEPTED'});
      const read=readAcceptedCommitments(save,{contractId:c.id}); expect(read.blockers).toEqual([]); expect(read.commitments).toHaveLength(1);
      expect(read.commitments[0]!.agreement.data.kind).toBe('ROOKIE_FIXED');
      expect(read.commitments[0]!.agreement.data.originalTerm.years.at(-1)).toMatchObject({optionType:'ROOKIE_TEAM_OPTION',optionExercised:true});
      expect(read.commitments[0]!.schedule).toMatchObject([{season:2027,baseSalary:w.salary,guaranteeType:'FULL',guaranteeAmount:w.salary,optionType:'NONE'}]);
      expect(save.sqlite.prepare('SELECT * FROM contract_trade_restriction').all()).toEqual([]);
      expect(save.sqlite.prepare("SELECT salary_delta FROM transaction_ledger WHERE type='EXTEND'").all()).toEqual([{salary_delta:0}]);
      expect(save.sqlite.prepare("SELECT id FROM inbox_message WHERE id LIKE 'extension-accepted:%'").all()).toHaveLength(1);
      expect(new SaveReader(save).teamContracts('CHI').find(k=>k.id===c.id)!.years.at(-1)).toMatchObject({season:2027,baseSalary:w.salary});
      expect(teamSigningState(save,'CHI',2026).books.contracts.find(k=>k.id===c.id)!.years.at(-1)!.season).toBe(2027);
      expect(rosterCounts(save,2027).get('CHI')!.standard).toBeGreaterThan(0);
      expect(save.sqlite.prepare('SELECT season FROM contract_year WHERE contract_id=? AND season>=2027').all(c.id)).toEqual([]);
    }finally{await app.close();}
  });
  it('rejects an undecided fourth option and an out-of-window execution',()=>{
    for(const opts of [{option:'UNKNOWN' as const},{date:'2026-10-20'}]){
      const w=world(opts),p=previewExtension(w.save,w.terms()); expect(p.legal).toBe(false);
      expect(p.blockers.map(b=>b.code)).toContain(opts.option?'EXTENSION_ROOKIE_OPTION':'EXTENSION_ROOKIE_WINDOW');
    }
  });
  it('supports opening noon, a fifth new year, and closing-day noon; no next-noon offer fits after close',()=>{
    for(const date of ['2026-07-06','2026-10-19']){
      const w=world({date}); const p=previewExtension(w.save,{...w.terms(),salaries:Array(5).fill(w.salary)}); expect(p.legal,p.blockers.map(b=>b.code).join(',')).toBe(true);
      if(date==='2026-10-19') expect(()=>submitExtensionOffer(w.save,{...w.terms(),idempotencyKey:'late'})).toThrow(/response|window/i);
    }
  });
  it('retains veteran-only CPU inspection and candidates despite the public rookie dispatcher',()=>{
    const w=world(); expect(selectCpuExtensionCandidates(w.save,'CHI',w.clock).some(c=>c.contractId===w.c.id)).toBe(false);
    // Remove the independent option/candidate-count filters to isolate the veteran type guard.
    w.save.sqlite.prepare("UPDATE contract SET is_designated=1 WHERE team_id='CHI' AND id<>?").run(w.c.id);
    w.save.sqlite.prepare("UPDATE contract_year SET option_type='NONE',option_exercised=NULL WHERE contract_id=?").run(w.c.id);
    expect(selectCpuExtensionCandidates(w.save,'CHI',w.clock).some(c=>c.contractId===w.c.id)).toBe(false);
    const {expectedVersion,...terms}=w.terms();
    expect(inspectVeteranExtensionAt(w.save,terms,{teamId:'CHI',clock:w.clock}).blockers.map(b=>b.code)).toContain('EXTENSION_TYPE');
  });
  it('tracks the exercised-option policy through ordinary days and invalidates changed option state',()=>{
    const w=world(); w.save.sqlite.transaction(()=>registerExtensionBaselineInTransaction(w.save,w.c.id,{teamId:'CHI',clock:w.clock}))();
    expect(advance(w.save,'day').daysAdvanced).toBe(1);
    expect(checkExtensionContinuity(w.save,w.c.id,w.tomorrow.evidenceAsOf)).toMatchObject({ok:true,checkpoint:{writerPolicy:'ROOKIE_EXERCISED_OPTION_CONTINUITY_V1'}});
    w.save.sqlite.prepare('UPDATE contract_year SET option_exercised=0 WHERE contract_id=? AND season=2026').run(w.c.id);
    expect(checkExtensionContinuity(w.save,w.c.id,w.tomorrow.evidenceAsOf).ok).toBe(false);
  });
  it('settles fixed rookie through the rookie validator using U1/U2 rollover authority, remains final, and reopens',()=>{
    const w=accepted(),{save,c}=w;
    const locked=seasonFinancials(save,2027); expect(locked.ok).toBe(true); if(!locked.ok)throw new Error('fixture');
    const results=save.sqlite.transaction(()=>reconcileAcceptedExtensionsInTransaction(save,2027,{asOf:extensionClock('2027-07-01').evidenceAsOf,rollover:{endingSeason:2026,lockedFinancials:locked}}))();
    expect(results).toMatchObject([{outcome:'RESOLVED',after:'RESOLVED'}]);
    expect(readAcceptedCommitments(save).blockers).toEqual([]);
    expect(save.sqlite.prepare('SELECT base_salary,option_type FROM contract_year WHERE contract_id=? AND season=2027').get(c.id)).toEqual({base_salary:w.salary,option_type:'NONE'});
    const path=tempPath();requireWrite(path,save.sqlite.serialize());const reopened=track(openSaveDb(path));
    expect(readAcceptedCommitments(reopened).blockers).toEqual([]);
    expect(reopened.sqlite.transaction(()=>reconcileAcceptedExtensionsInTransaction(reopened,2028))()).toMatchObject([{outcome:'ALREADY_RESOLVED'}]);
  });
  it('rolls acceptance effects back on a failed ledger insert and records VOID',()=>{
    const w=world();submitExtensionOffer(w.save,{...w.terms(),idempotencyKey:'fail'});
    w.save.sqlite.exec("CREATE TRIGGER rookie_fail BEFORE INSERT ON transaction_ledger WHEN NEW.type='EXTEND' BEGIN SELECT RAISE(ABORT,'fixture-fail'); END;");
    advance(w.save,'day');expect(w.save.sqlite.prepare('SELECT status FROM extension_offer').get()).toEqual({status:'VOID'});
    for(const t of ['contract_extension','contract_trade_restriction','extension_decision'])expect(w.save.sqlite.prepare(`SELECT count(*) n FROM ${t}`).get()).toEqual({n:0});
  });
  it('protects original Y4 expiry and becomes ordinary Bird UFA when the accepted extension finally expires',()=>{
    const w=accepted(),{save,c}=w;
    expect(expiringContracts(save,2026).some(e=>e.c.id===c.id)).toBe(false);
    const locked=seasonFinancials(save,2027);if(!locked.ok)throw new Error('fixture');
    expect(save.sqlite.transaction(()=>reconcileAcceptedExtensionsInTransaction(save,2027,{rollover:{endingSeason:2026,lockedFinancials:locked},asOf:extensionClock('2027-07-01').evidenceAsOf}))()).toMatchObject([{outcome:'RESOLVED'}]);
    save.sqlite.prepare('UPDATE player SET yos=4 WHERE person_id=?').run(c.player_id);
    const final=expiringContracts(save,2027).find(e=>e.c.id===c.id);
    expect(final).toMatchObject({qoEligible:false,rookieScaleExpiration:false,nextYos:5});
    // Exercise the actual expiration writer, not a display-only eligibility flag.
    const ctx={...offseasonContext(save),season:2027,nextSeason:2028,date:'2028-07-01'};
    save.sqlite.transaction(()=>expireContracts(save,ctx,nextSeasonFinancials(save,2028)))();
    expect(save.sqlite.prepare('SELECT type,bird_level FROM free_agent WHERE player_id=? AND season=2028').get(c.player_id)).toEqual({type:'UFA',bird_level:'FULL_BIRD'});
    expect(save.sqlite.prepare('SELECT kind FROM cap_hold WHERE player_id=? AND season=2028').get(c.player_id)).toEqual({kind:'FULL_BIRD'});
  });
  it('blocks trading an accepted rookie through its unchanged ROOKIE_SCALE identity until July1',()=>{
    const w=accepted(),{save,c}=w;
    expect(save.sqlite.prepare('SELECT type,poison_pill_active FROM contract WHERE id=?').get(c.id)).toEqual({type:'ROOKIE_SCALE',poison_pill_active:0});
    const proposal={teams:['CHI','NYK'],assets:[{kind:'PLAYER' as const,playerId:c.player_id,from:'CHI',to:'NYK'}]};
    const before=save.sqlite.serialize();
    const r=inspect(save,proposal);
    expect(r.preview.blockers).toContainEqual(expect.objectContaining({code:'SPECIAL_SALARY_INPUTS_REQUIRED',assetId:c.player_id,detail:expect.stringContaining('poison-pill')}));
    expect(save.sqlite.serialize()).toEqual(before);
    const after=inspect(save,proposal,{clock:{date:'2027-07-01',dayIndex:999,phase:'MORATORIUM'}});
    expect(after.preview.blockers.filter(b=>b.code==='SPECIAL_SALARY_INPUTS_REQUIRED' && b.assetId===c.player_id)).toEqual([]);
  });
  it('rejects client kind/history injection and foreign identities without registration writes',async()=>{
    const w=world(),app=Fastify();registerExtensionRoutes(app,w.save);
    try{
      for(const extra of [{kind:'ROOKIE'},{history:{kind:'KNOWN'}},{clock:w.clock}]){
        const before=w.save.sqlite.serialize();
        expect((await app.inject({method:'POST',url:'/api/contracts/extensions/offers',payload:{...w.terms(),...extra,idempotencyKey:'injection'}})).statusCode).toBe(400);
        expect(w.save.sqlite.serialize()).toEqual(before);
      }
      expect((await app.inject({method:'POST',url:'/api/contracts/extensions/offers',payload:{...w.terms(),playerId:'foreign',idempotencyKey:'foreign'}})).statusCode).toBe(404);
    }finally{await app.close();}
  });
  it('rechecks the next-day window before acceptance and keeps the offer unaccepted after close',()=>{
    const w=world({date:'2026-10-18'});submitExtensionOffer(w.save,{...w.terms(),idempotencyKey:'last-day'});
    expect(advance(w.save,'day').daysAdvanced).toBe(1);expect(w.save.sqlite.prepare('SELECT status FROM extension_offer').get()).toEqual({status:'ACCEPTED'});
    const late=world({date:'2026-10-18'});submitExtensionOffer(late.save,{...late.terms(),idempotencyKey:'missed'});
    // A persisted late response is checked against the same canonical clock, never the offer-time preview.
    late.save.sqlite.prepare("UPDATE extension_offer SET respond_on='2026-10-20T16:01:00.000Z',expires_at='2026-10-21T16:01:00.000Z'").run();
    advance(late.save,'day');
    for(const reminder of syncDeadlineReminders(late.save,late.save.db.select().from(saveMeta).get()!.currentDate))
      expect(dismissDeadlineReminder(late.save,reminder.id)).toBe(true);
    expect(advance(late.save,'day').daysAdvanced).toBe(1);
    expect(late.save.sqlite.prepare('SELECT status FROM extension_offer').get()).toEqual({status:'VOID'});
    expect(late.save.sqlite.prepare('SELECT count(*) n FROM contract_extension').get()).toEqual({n:0});
  });
  it('strict agreement parser refuses an unexercised original rookie option and any option on accepted new years',()=>{
    const w=accepted(),a=readAcceptedCommitments(w.save).commitments[0]!.agreement as FixedExtensionAgreement;
    const original=structuredClone(a);original.data.originalTerm.years.at(-1)!.optionExercised=false;expect(()=>parseFixedExtensionAgreement(original)).toThrow(/option|rookie/i);
    const future=structuredClone(a);future.data.agreedYears[0]!.optionType='ROOKIE_TEAM_OPTION';future.data.agreedYears[0]!.optionExercised=true;expect(()=>parseFixedExtensionAgreement(future)).toThrow(/option/i);
  });
});
import { writeFileSync as requireWrite } from 'node:fs';
