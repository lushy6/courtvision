import { describe, expect, it } from 'vitest';
import { evaluateFrozenPickLifecycle, frozenPickDraftYear, projectStepien, resolveDraft, type DraftPick } from '@nba/cba';
const own=(team:string,year:number,owner=team):DraftPick=>({id:`${team}-${year}`,draftYear:year,round:1,originalOwnerId:team,currentOwnerId:owner});
describe('GATE-2 protected picks, swaps and second apron',()=>{
  it('resolves cascading top4->top1 protection into two seconds and conserves a swap exchange',()=>{
    const teams=['A','B','C','D'],pick:DraftPick={...own('A',2027,'D'),protection:{kind:'TOP_N',n:4},ifProtected:{kind:'ROLLOVER',protection:{kind:'TOP_N',n:1},then:{kind:'CONVERT_TO_SECONDS',draftYears:[2029,2030]}}};
    const before=JSON.stringify(pick),first=resolveDraft(2027,teams,teams,[pick]);expect(first.created[0]).toMatchObject({draftYear:2028,protection:{kind:'TOP_N',n:1}});expect(JSON.stringify(pick)).toBe(before);
    const next=resolveDraft(2028,teams,teams,first.created);expect(next.transfers.map(t=>[t.fromTeamId,t.toTeamId])).toEqual([['A','D'],['A','D']]);
    const picks=teams.map(t=>own(t,2027));const swap=resolveDraft(2027,teams,[],picks,{swaps:[{id:'swap',holderTeamId:'B',pickIds:['A-2027','B-2027'],preference:'MOST_FAVORABLE',priority:1}]});expect(swap.selections.find(s=>s.originalOwnerId==='A')?.ownerId).toBe('B');expect(swap.selections.find(s=>s.originalOwnerId==='B')?.ownerId).toBe('A');
  });
  it('evaluates the correlated seven-year worst case and fails closed on ambiguous swap/ownership evidence',()=>{
    const picks=Array.from({length:7},(_,i)=>own('A',2027+i));picks[0]={...picks[0]!,currentOwnerId:'B',protection:{kind:'TOP_N',n:10},ifProtected:{kind:'ROLLOVER'}};
    expect(projectStepien(picks,2027,['A'])).toEqual({violations:[],unavailable:null});picks[2]={...picks[2]!,currentOwnerId:'B'};expect(projectStepien(picks,2027,['A']).violations).toContainEqual({teamId:'A',years:[2028,2029]});picks.push(own('C',2028,'A'));expect(projectStepien(picks,2027,['A']).violations).toEqual([]);
    expect(projectStepien(picks,2027,['A'],[{id:'missing',holderTeamId:'A',pickIds:['A-2027','missing'],preference:'MOST_FAVORABLE',priority:1}]).unavailable).toBeTruthy();
  });
  it('uses implemented start-year Y+8 freeze convention and moves a repeated second-apron pick to round end',()=>{
    expect(frozenPickDraftYear(2026)).toBe(2034);expect(evaluateFrozenPickLifecycle({},2026,2027).outcome).toBe('FROZEN');
    expect(evaluateFrozenPickLifecycle({2027:'SECOND_APRON',2028:'SECOND_APRON'},2026,2028)).toMatchObject({outcome:'MOVED_TO_END',draftYear:2034});
    expect(evaluateFrozenPickLifecycle({2027:'NONE',2028:'TAX',2029:'FIRST_APRON'},2026,2029).outcome).toBe('UNFROZEN');
    const order=['A','B','C','D'],out=resolveDraft(2034,order,[],order.map(t=>own(t,2034)),{movedToEndOriginalTeamIds:['A']});expect(out.selections.at(-1)).toMatchObject({originalOwnerId:'A',slot:4});
  });
});
