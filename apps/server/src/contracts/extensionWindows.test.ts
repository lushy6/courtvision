import { afterEach, describe, expect, it } from 'vitest';
import { cbaEvidence, openSaveDb, type SaveHandle } from '@nba/schema';
import { seedSave } from '../save/newSave.js';
import { readEffectiveExtensionEvidence } from './extensionEvidence.js';
import { awardLeague } from '../awards/officialAwardHistory.fixture.js';
import { ensureExtensionWindowsInTransaction } from './extensionWindows.js';
import { cleanup, fixture, runDraft } from '../draft/testFixture.js';
import { saveMeta, season } from '@nba/schema';
import { advanceOffseason, preflightOffseasonDay } from '../offseason/calendar.js';
import { draftRights, resolveCpuRookieRights, retainDraftRights } from '../draft/rookies.js';
import { draftReadiness } from '../draft/service.js';

const saves: SaveHandle[]=[];
afterEach(()=>{ for (const s of saves.splice(0)) s.close(); cleanup(); });
describe('generated extension calendar authority',()=>{
  it('seeds exact R12 ET instants with a GAME calendar label and a read writes nothing',()=>{
    const s=openSaveDb(':memory:'); saves.push(s); const league=awardLeague(); league.teams=league.teams.slice(0,2);
    seedSave(s,league,{name:'windows',saveSeed:1});
    const before=s.sqlite.prepare('SELECT total_changes() n').get();
    expect(readEffectiveExtensionEvidence(s,{kind:'EXTENSION_WINDOWS',subjectId:'LEAGUE',contractId:null,season:2026},'2026-11-01T17:01:00.000Z')).toMatchObject({status:'KNOWN',value:{
      offseasonStartAt:'2026-07-01T04:00:00.000Z',regularSeasonStartAt:'2026-10-20T04:00:00.000Z',
      rookieExtensionOpenAt:'2026-07-06T16:01:00.000Z',rookieExtensionCloseAt:'2026-10-19T22:00:00.000Z',lastCompletedRegularSeason:2025,calendarVersion:'GAME_SIMULATED_CALENDAR_V1 (not official)'}});
    expect(s.sqlite.prepare('SELECT total_changes() n').get()).toEqual(before);
  });
  it('rejects writes outside a transaction and preserves the immutable first writer on replay',()=>{
    const s=openSaveDb(':memory:');saves.push(s);
    expect(()=>ensureExtensionWindowsInTransaction(s,2026,'2026-07-01')).toThrow(/transaction/);
    const write=(date:string)=>s.sqlite.transaction(()=>ensureExtensionWindowsInTransaction(s,2026,date)).immediate();
    write('2026-07-01'); const before=s.sqlite.serialize();
    write('2026-11-01'); expect(s.sqlite.serialize()).toEqual(before);
    // A conflicting immutable ID must not be silently accepted.
    const other=openSaveDb(':memory:');saves.push(other);
    other.sqlite.exec("INSERT INTO cba_evidence SELECT 'rule-calendar:extension-windows:v1:2026','EXTENSION_WINDOWS','LEAGUE',NULL,2026,'UNKNOWN',1,NULL,'fixture conflict','RULE_CALENDAR','bad','bad','2026-07-01T16:01:00.000Z','2026-07-01T16:01:00.000Z',NULL");
    expect(()=>other.sqlite.transaction(()=>ensureExtensionWindowsInTransaction(other,2026,'2026-07-01')).immediate()).toThrow(/Conflicting/);
  });
  it('writes July 1 authority through the real day writer and rolls its readiness preview back',()=>{
    const s=fixture({financials:'scale',secondRound:'published'});runDraft(s);
    for (const r of draftRights(s,2027).rights.filter(r=>r.isUser && r.round===1)) retainDraftRights(s,{playerId:r.playerId});
    resolveCpuRookieRights(s,2027);
    s.db.update(saveMeta).set({currentDate:'2027-06-30'}).run();
    s.db.update(season).set({phase:'PRE_FREE_AGENCY'}).run();
    const before=s.sqlite.serialize();
    expect(preflightOffseasonDay(s,draftReadiness).ok).toBe(true);
    expect(s.sqlite.serialize()).toEqual(before);
    expect(advanceOffseason(s,draftReadiness,'day')).toMatchObject({to:'2027-07-01',daysAdvanced:1});
    expect(readEffectiveExtensionEvidence(s,{kind:'EXTENSION_WINDOWS',subjectId:'LEAGUE',contractId:null,season:2027},'2027-07-01T16:01:00.000Z')).toMatchObject({status:'KNOWN',value:{lastCompletedRegularSeason:2026,rookieExtensionOpenAt:'2027-07-06T16:01:00.000Z'}});
    advanceOffseason(s,draftReadiness,'day');
    expect(s.sqlite.prepare("SELECT count(*) n FROM cba_evidence WHERE kind='EXTENSION_WINDOWS' AND season=2027").get()).toEqual({n:1});
  });
  it.each(['KNOWN','UNKNOWN','FUTURE'] as const)('preserves a legacy %s calendar identity instead of inserting a competing root',status=>{
    const source=openSaveDb(':memory:');saves.push(source);
    source.sqlite.transaction(()=>ensureExtensionWindowsInTransaction(source,2027,'2027-07-01')).immediate();
    const template=source.db.select().from(cbaEvidence).get()!;
    const s=openSaveDb(':memory:');saves.push(s);
    const future=status==='FUTURE',unknown=status==='UNKNOWN';
    s.db.insert(cbaEvidence).values({...template,id:'legacy-calendar',sourceKind:'TRUSTED_IMPORT',sourceRef:'fixture:legacy-authority',
      ...(future ? {effectiveAt:'2027-08-01T16:01:00.000Z',recordedAt:'2027-08-01T16:01:00.000Z'} : {}),
      ...(unknown ? {status:'UNKNOWN',payload:null,reason:'Explicit source withdrawal'} : {})}).run();
    const before=s.sqlite.serialize();
    expect(s.sqlite.transaction(()=>ensureExtensionWindowsInTransaction(s,2027,'2027-07-01')).immediate()).toBe('legacy-calendar');
    expect(s.sqlite.serialize()).toEqual(before);
    expect(readEffectiveExtensionEvidence(s,{kind:'EXTENSION_WINDOWS',subjectId:'LEAGUE',contractId:null,season:2027},'2027-07-01T16:01:00.000Z')).toMatchObject({status:unknown || future ? 'UNKNOWN' : 'KNOWN'});
  });
  it('does not replace a later trusted UNKNOWN successor with its earlier generated calendar',()=>{
    const s=openSaveDb(':memory:');saves.push(s);
    s.sqlite.transaction(()=>ensureExtensionWindowsInTransaction(s,2027,'2027-07-01')).immediate();
    const root=s.db.select().from(cbaEvidence).get()!;
    s.db.insert(cbaEvidence).values({...root,id:'withdrawn-calendar',sourceKind:'TRUSTED_IMPORT',status:'UNKNOWN',payload:null,reason:'Withdrawn',supersedesId:root.id}).run();
    const before=s.sqlite.serialize();
    s.sqlite.transaction(()=>ensureExtensionWindowsInTransaction(s,2027,'2027-07-02')).immediate();
    expect(s.sqlite.serialize()).toEqual(before);
    expect(readEffectiveExtensionEvidence(s,{kind:'EXTENSION_WINDOWS',subjectId:'LEAGUE',contractId:null,season:2027},'2027-07-02T16:01:00.000Z')).toMatchObject({status:'UNKNOWN',reason:'Withdrawn'});
  });
  it('preserves a future-effective generated row without making it visible to an earlier fallback clock',()=>{
    const s=openSaveDb(':memory:');saves.push(s);
    s.sqlite.transaction(()=>ensureExtensionWindowsInTransaction(s,2027,'2027-08-01')).immediate();
    const before=s.sqlite.serialize();
    s.sqlite.transaction(()=>ensureExtensionWindowsInTransaction(s,2027,'2027-07-01')).immediate();
    expect(s.sqlite.serialize()).toEqual(before);
    expect(readEffectiveExtensionEvidence(s,{kind:'EXTENSION_WINDOWS',subjectId:'LEAGUE',contractId:null,season:2027},'2027-07-01T16:01:00.000Z')).toMatchObject({status:'UNKNOWN'});
  });
});
