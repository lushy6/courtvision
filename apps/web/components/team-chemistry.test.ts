import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { TeamChemistryDto } from '@nba/server/api';
import { TeamChemistryPanel } from './team-chemistry';
const dto:TeamChemistryDto={teamId:'A',asOf:'2026-11-09',state:{teamId:'A',season:2026,date:'2026-11-08',score:58.9,starters:null,lastGameId:'g',streak:{kind:'WIN',length:1},graph:{nodes:[{id:'one',name:'One Player',archetype:'ME_FIRST_SCORER',personalityKnown:true,highUsage:true},{id:'two',name:'Two Player',archetype:'ME_FIRST_SCORER',personalityKnown:true,highUsage:true},{id:'unknown',name:'Unknown Player',archetype:null,personalityKnown:false,highUsage:null}],edges:[{a:'one',b:'two',kind:'USAGE_FEUD'}],feudPlayerIds:['one','two']},delta:{continuity:0.4,departures:0,streak:0,feud:-1.5,total:-1.1},tradedStarterIds:[],notes:['Current five-starter evidence unavailable.']},method:'WEEKLY_CHEMISTRY_V1',notes:['Tracking only.']};
describe('chemistry panel',()=>{
  it('shows the dated score, deltas and accessible clique edges without claiming engine effects',()=>{
    const html=renderToStaticMarkup(createElement(TeamChemistryPanel,{data:dto}));
    for(const text of ['2026-11-08','58.9','Recorded team chemistry','Usage Clique Feud','One Player ↔ Two Player','Personality unavailable','usage unavailable','No game effect between 31 and 79','Starters: Unavailable','Weekly Chemistry V1'])expect(html).toContain(text);
    expect(html).toContain('href="/players/one"');expect(html).not.toContain('undefined');
  });
  it('renders missing snapshots explicitly without a fictitious default score',()=>{
    const html=renderToStaticMarkup(createElement(TeamChemistryPanel,{data:{...dto,state:null}}));
    expect(html).toContain('Chemistry unavailable');expect(html).not.toContain('<meter');expect(html).not.toContain('60.0');
  });
});
