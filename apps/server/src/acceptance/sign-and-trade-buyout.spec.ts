import { afterEach, describe, expect, it } from 'vitest';
import { buildLeagueCalendar, LEAGUE_FINANCIALS_2026 as lf, makeContract, minSalary, postseasonWaiverEligibility, signAndTradeOutgoing, validateSigning, validateTrade, type LeagueTradeContext, type SigningTeamState } from '@nba/cba';
import { previewSignAndTrade } from '../transactions/signAndTrade.js';
import { cleanup, fixture, hasLeague, players } from './fixtures.js';
afterEach(cleanup);
const signing={signedAt:'2026-08-01T10:00:00Z',signingOpensAt:'2026-07-06T16:01:00Z',regularSeasonStart:'2026-10-20',finishedPriorSeasonOnRoster:true,priorSalary:8000000,nonBirdFirstYearLimit:9600000,signingTeamSalaryAfterSigning:180000000,fifthYearHigherMax:false};
const st=()=>makeContract({id:'st',playerId:'P',teamId:'A',type:'SIGN_AND_TRADE',mechanism:'FULL_BIRD',startSeason:2026,salaries:[20000000,21000000,22000000]});
const books=(teamId:string,payroll:number,n=13)=>({contracts:Array.from({length:n},(_,i)=>makeContract({id:`${teamId}-${i}`,playerId:`${teamId}-${i}`,teamId,mechanism:'CAP_ROOM',startSeason:2026,salaries:[Math.floor(payroll/n)+(i===0?payroll%n:0)]})),capHolds:[],deadMoney:[]});
describe('GATE-3 sign-and-trade and waiver/buyout boundaries',()=>{
  it('uses BYC max(prior salary,50% new salary), respects3–4years/5% raises and fails closed on missing source evidence',()=>{
    const c=st();expect(signAndTradeOutgoing(c,signing,2026,'2026-08-01T11:00:00Z',lf)).toEqual({outgoing:10000000});
    expect(signAndTradeOutgoing(c,{...signing,priorSalary:12000000},2026,'2026-08-01T11:00:00Z',lf)).toEqual({outgoing:12000000});
    expect(signAndTradeOutgoing(c,{...signing,signingTeamSalaryAfterSigning:lf.cap},2026,'2026-08-01T11:00:00Z',lf)).toEqual({outgoing:20000000});
    for(const salaries of [[20000000,21000000],[20000000,21600000,23200000],Array(5).fill(20000000)])expect(signAndTradeOutgoing({...c,years:makeContract({id:'n',playerId:'P',teamId:'A',type:'SIGN_AND_TRADE',mechanism:'FULL_BIRD',startSeason:2026,salaries}).years},signing,2026,'2026-08-01T11:00:00Z',lf)).toHaveProperty('unavailable');
    expect(signAndTradeOutgoing(c,{...signing,finishedPriorSeasonOnRoster:false},2026,'2026-08-01T11:00:00Z',lf)).toHaveProperty('unavailable');
    const four={...c,years:makeContract({id:'n',playerId:'P',teamId:'A',type:'SIGN_AND_TRADE',mechanism:'FULL_BIRD',startSeason:2026,salaries:[20000000,21000000,22000000,23000000]}).years};expect(signAndTradeOutgoing(four,signing,2026,'2026-08-01T11:00:00Z',lf)).toEqual({outgoing:10000000});
  });
  it('receiving a newly signed player triggers the first-apron hard cap and rejects crossing it',()=>{
    const c=st(),context=(payroll:number):LeagueTradeContext=>({date:'2026-08-01',transactionAt:'2026-08-01T11:00:00Z',season:2026,lf,tradeWindowOpen:true,offseason:true,nextDraftYear:2027,
      teams:{A:{teamId:'A',books:{...books('A',160000000,12),contracts:[...books('A',160000000,12).contracts,c]},hardCap:'NONE',tpes:[],cashSentThisSeason:0,cashReceivedThisSeason:0},B:{teamId:'B',books:books('B',payroll),hardCap:'NONE',tpes:[],cashSentThisSeason:0,cashReceivedThisSeason:0}},players:{P:{playerId:'P',teamId:'A',contract:c,signAndTrade:signing}},picks:{}});
    const proposal={teams:['A','B'],assets:[{kind:'PLAYER' as const,playerId:'P',from:'A',to:'B'}]};
    const ok=validateTrade(proposal,context(100000000));expect(ok.legal,JSON.stringify(ok.violations)).toBe(true);expect(ok.teams.B?.hardCapAfter).toBe('APRON1');
    const blocked=validateTrade(proposal,context(lf.apron1));expect(blocked.legal).toBe(false);expect(blocked.teams.B?.hardCapAfter).toBe('APRON1');
  });
  it('enforces the Eastern March1 request cutoff and high-salary buyout bans above either apron',()=>{
    expect(postseasonWaiverEligibility({season:2026,requestAt:'2027-03-01T23:59:59-05:00'}).status).toBe('ELIGIBLE');expect(postseasonWaiverEligibility({season:2026,requestAt:'2027-03-02T00:00:00-05:00'}).status).toBe('INELIGIBLE');expect(postseasonWaiverEligibility({season:2026,requestDate:'2027-03-01'}).status).toBe('ELIGIBLE');expect(postseasonWaiverEligibility({season:2026}).status).toBe('UNKNOWN');
    const offer=makeContract({id:'min',playerId:'P',teamId:'T',mechanism:'MINIMUM',startSeason:2026,salaries:[minSalary(10,lf)]}),ctx={date:'2027-01-20',season:2026,lf,calendar:buildLeagueCalendar(2026),avgSalary:12000000};
    const team=(payroll:number):SigningTeamState=>({teamId:'T',books:books('T',payroll),hardCap:'NONE',usedCapRoom:false,baeUsedLastSeason:false,exceptionUsed:{}});
    for(const payroll of [lf.apron1+1,lf.apron2+1])expect(validateSigning(offer,{playerId:'P',yos:10,birdRights:'NONE',waivedThisSeasonSalary:lf.ntMLE+1},team(payroll),ctx).violations.map(v=>v.code)).toContain('APRON1_BUYOUT_RESTRICTION');
    expect(validateSigning(offer,{playerId:'P',yos:10,birdRights:'NONE',waivedThisSeasonSalary:null},team(lf.apron1+1),ctx).violations.map(v=>v.code)).toContain('WAIVED_SALARY_EVIDENCE_MISSING');
    expect(validateSigning(offer,{playerId:'P',yos:10,birdRights:'NONE',waivedThisSeasonSalary:lf.ntMLE},team(lf.apron1+1),ctx).violations.map(v=>v.code)).not.toContain('APRON1_BUYOUT_RESTRICTION');
  });
});
describe.skipIf(!hasLeague)('GATE-3 server sign-and-trade input boundary',()=>{
  it('rejects unsupported terms before staging contracts, preserving template bytes',()=>{
    const s=fixture(),id=players(s)[0]!,before=s.sqlite.serialize(),base={playerId:id,years:3,firstYearSalary:5000000,raisePct:.05,trade:{teams:['CHI','BOS'],assets:[{kind:'PLAYER',playerId:id,from:'CHI',to:'BOS'}]}};
    for(const patch of [{years:2},{years:5},{raisePct:.05001}])expect(()=>previewSignAndTrade(s,{...base,...patch})).toThrow(expect.objectContaining({code:'INVALID_SIGN_AND_TRADE'}));expect(s.sqlite.serialize()).toEqual(before);
  });
});
