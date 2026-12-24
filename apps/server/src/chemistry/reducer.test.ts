import { describe, expect, it } from 'vitest';
import { chemistryWeek, cliqueGraph, type ChemistryInput } from './reducer.js';
const players=[0,1,2,3,4].map(n=>({id:`p${n}`,name:`Player ${n}`,archetype:null,personalityKnown:false,highUsage:null}));
const input:ChemistryInput={teamId:'A',season:2026,date:'2026-11-01',starters:players.map(p=>p.id),players,tradedStarterIds:[],streak:{kind:'WIN',length:5},lastGameId:'g1'};
describe('pure weekly team chemistry',()=>{
  it('initializes at 60 without retroactive credit; grants only unchanged five-player continuity',()=>{
    const initial=chemistryWeek(null,input);expect(initial.score).toBe(60);expect(initial.delta.total).toBe(0);
    const next=chemistryWeek(initial,{...input,date:'2026-11-08'});expect(next.score).toBe(60.4);expect(next.delta.streak).toBe(0);
    const missing=chemistryWeek(next,{...input,date:'2026-11-15',starters:null});expect(missing.delta.continuity).toBe(0);expect(missing.starters).toBeNull();
    expect(initial.score).toBe(60);
  });
  it('deduplicates traded starters, ignores unproven departures, and clamps scores',()=>{
    const prev=chemistryWeek(null,input);
    const next=chemistryWeek(prev,{...input,date:'2026-11-08',starters:null,tradedStarterIds:['p0','p0','unknown'],lastGameId:'g2'});
    expect(next.delta).toMatchObject({departures:-4,streak:1,total:-3});expect(next.score).toBe(57);
    expect(chemistryWeek({...prev,score:100},{...input,date:'2026-11-08',lastGameId:'g2'}).score).toBe(100);
    expect(chemistryWeek({...prev,score:0},{...input,date:'2026-11-08',starters:null,tradedStarterIds:['p0']}).score).toBe(0);
  });
  it('builds deterministic clique edges and applies only the high-usage feud penalty',()=>{
    const nodes=players.map(p=>({...p,archetype:'ME_FIRST_SCORER' as const,personalityKnown:true,highUsage:p.id==='p0'||p.id==='p1'}));
    const graph=cliqueGraph(nodes);expect(graph.feudPlayerIds).toEqual(['p0','p1']);expect(graph.edges).toContainEqual({a:'p0',b:'p1',kind:'USAGE_FEUD'});
    expect(cliqueGraph([...nodes].reverse())).toEqual(graph);
    const prev=chemistryWeek(null,{...input,players:nodes});expect(prev.score).toBe(60);
    expect(chemistryWeek(prev,{...input,date:'2026-11-08',players:nodes}).delta.feud).toBe(-1.5);
    expect(cliqueGraph(nodes.map(p=>({...p,highUsage:null}))).feudPlayerIds).toEqual([]);
  });
  it('ignores duplicate, rewound and subweekly calls and resets a new-season baseline',()=>{
    const initial=chemistryWeek(null,input);
    for(const date of ['2026-11-01','2026-10-20','2026-11-03'])expect(chemistryWeek(initial,{...input,date})).toBe(initial);
    expect(chemistryWeek({...initial,score:80},{...input,season:2027,date:'2027-11-01'}).score).toBe(60);
  });
});
