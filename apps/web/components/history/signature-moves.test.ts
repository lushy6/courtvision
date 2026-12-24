import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe,expect,it,vi } from 'vitest';
import type { GmMovesDto } from '@nba/server/api';
import { SignatureMoves } from './signature-moves';
vi.mock('../../app/gm-profile/grade-actions',()=>({recordMoveGrades:vi.fn()}));
describe('one-season Win Shares return presentation',()=>{
  it('shows saved grading date/method, and keeps missing evidence explicitly ungraded',()=>{
    const history:GmMovesDto={attribution:'VERIFIED',notes:[],moves:[
      {id:'first',date:'2026-12-19',season:2026,kind:'SIGNING',players:['Player'],picks:[],teams:['A'],detail:null,attributed:true,gradeReason:null,grade:{method:'FOLLOWING_LEDGER_SEASON_WS_V1',gradedOn:'2028-05-01',evaluationSeason:2027,letter:'B',score:5,basis:'PLAYER_WS',contextHash:'context-digest',context:{transactionId:'first',date:'2026-12-19',timestamp:'2026-12-19T12:00:00Z',phase:'REGULAR_SEASON_PRE_DEADLINE',teamId:'A',teamIds:['A'],type:'SIGN',season:2026,playerIds:['p'],pickIds:[],contractId:null,salaryBookDelta:0,cashDelta:0,notes:null,legs:[]},inputs:[],completionReceiptId:'completion'}},
      {id:'missing',date:'2026-12-19',season:2026,kind:'TRADE',players:[],picks:['pick'],teams:['A','B'],detail:null,attributed:true,grade:null,gradeReason:'Pick valuation unavailable.'},
    ]};
    const html=renderToStaticMarkup(createElement(SignatureMoves,{history}));
    expect(html).toContain('Your trades, signings and draft selections.');expect(html).toContain('Graded 2028-05-01');expect(html).toContain('Following Ledger Season Ws V1');expect(html).toContain('not WAR');expect(html).toContain('Pick valuation unavailable.');expect(html).toContain('Record retrospective grades');
  });
});
