import { describe, expect, it } from 'vitest';
import { projectStepien } from './stepien.js';
import type { DraftPick } from './trade.js';
const own = (team: string, year: number, owner = team): DraftPick => ({ id:`${team}-${year}`,draftYear:year,round:1,originalOwnerId:team,currentOwnerId:owner });
const base = () => Array.from({length:7},(_,i)=>own('A',2027+i));
describe('Stepien correlated future ownership', () => {
  it('does not lose both original and rollover years on one obligation', () => {
    const picks = base(); picks[0] = {...picks[0]!,currentOwnerId:'B',protection:{kind:'TOP_N',n:10},ifProtected:{kind:'ROLLOVER'}};
    expect(projectStepien(picks,2027,['A'])).toEqual({ violations:[], unavailable:null });
    picks[2] = {...picks[2]!,currentOwnerId:'B'};
    expect(projectStepien(picks,2027,['A']).violations).toContainEqual({teamId:'A',years:[2028,2029]});
    picks.push(own('C',2028,'A'));
    expect(projectStepien(picks,2027,['A']).violations).toEqual([]);
  });
  it('excludes impossible joint protection outcomes for unique draft slots', () => {
    const picks = base(); picks[0] = {...picks[0]!,currentOwnerId:'D'}; picks[1] = {...picks[1]!,currentOwnerId:'D'};
    picks.push(...['B','C'].map(t=>({...own(t,2027,'A'),protection:{kind:'TOP_N' as const,n:1}})));
    // Both substitute firsts cannot be retained at #1 in the same draft.
    expect(projectStepien(picks,2027,['A']).violations).toEqual([]);
    picks[picks.length-1] = {...picks.at(-1)!,protection:{kind:'TOP_N',n:2}};
    expect(projectStepien(picks,2027,['A']).violations).toContainEqual({teamId:'A',years:[2027,2028]});
  });
  it('treats swaps as exchanges preserving one first, and rejects ambiguous swap evidence', () => {
    const picks = [...base(),own('B',2028)];
    const swaps = [{id:'swap',holderTeamId:'A',pickIds:['A-2028','B-2028'],preference:'MOST_FAVORABLE' as const,priority:1}];
    expect(projectStepien(picks,2027,['A'],swaps)).toEqual({violations:[],unavailable:null});
    expect(projectStepien(picks,2027,['A'],[{...swaps[0]!,pickIds:['A-2028','missing']}]).unavailable).toBeTruthy();
    expect(projectStepien(picks,2027,['A'],[{...swaps[0]!,holderTeamId:'missing'}]).unavailable).toBeTruthy();
  });
  it('follows rollover chains, extinction and conversion; fails closed on collisions and invalid protections', () => {
    for (const fallback of [{kind:'EXTINGUISH' as const},{kind:'CONVERT_TO_SECONDS' as const,draftYears:[2029]}]) {
      const picks=base(); picks[0]={...picks[0]!,currentOwnerId:'B',protection:{kind:'TOP_N',n:30},ifProtected:fallback};
      expect(projectStepien(picks,2027,['A']).violations).toEqual([]);
    }
    const picks=base(); picks[0]={...picks[0]!,currentOwnerId:'B',protection:{kind:'TOP_N',n:30},ifProtected:{kind:'ROLLOVER',protection:{kind:'TOP_N',n:30},then:{kind:'ROLLOVER'}}}; picks[3]={...picks[3]!,currentOwnerId:'B'};
    expect(projectStepien(picks,2027,['A']).violations).toContainEqual({teamId:'A',years:[2029,2030]});
    picks[1]={...picks[1]!,currentOwnerId:'C'};
    expect(projectStepien(picks,2027,['A']).unavailable).toMatch(/collision/i);
    expect(projectStepien(base(),2027,['A'],[{id:'mixed',holderTeamId:'A',pickIds:['A-2027','A-2028'],preference:'MOST_FAVORABLE',priority:0}]).unavailable).toBeTruthy();
    expect(projectStepien([...base(),{...own('A',2027,'B'),id:'duplicate'}],2027,['A']).unavailable).toMatch(/Duplicate/);
    expect(projectStepien([{...own('A',2027,'B'),protection:{kind:'TOP_N',n:NaN}}],2027,['A']).unavailable).toBeTruthy();
  });
  it('rejects oversized branch spaces and does not mutate inputs', () => {
    const picks=base(); const before=JSON.stringify(picks); projectStepien(picks,2027,['A']); expect(JSON.stringify(picks)).toBe(before);
    const many=Array.from({length:13},(_,i)=>({...own(`T${i}`,2027,'A'),protection:{kind:'TOP_N' as const,n:10}}));
    expect(projectStepien(many,2027,['A']).unavailable).toBeTruthy();
  });
});
