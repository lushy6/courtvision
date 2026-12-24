import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { CourtReplayDto } from '@nba/server/api';
import { CourtReplay } from './court-replay';
import { GameTabs } from './game-tabs';
const data:CourtReplayDto={gameId:'saved',periods:6,homeTeamId:'H',awayTeamId:'A',source:'VERIFIED_REPLAY',events:[{seq:0,period:1,clockDs:7200,shotClockDs:null,type:'PERIOD_START',teamId:null,playerId:null,points:0,homeScore:0,awayScore:0,zone:null,made:null,description:'Opening tip'}]};
const props={data,home:{id:'H',name:'Home Team'},away:{id:'A',name:'Away Team'},players:[{id:'p',name:'Full Player Name'}]};
describe('full-court saved-game replay UI',()=>{
  it('renders horizontal court, keyboard-native controls, multiple OT, speed range and honest source labels',()=>{
    const html=renderToStaticMarkup(createElement(CourtReplay,props));
    for(const text of ['viewBox="0 0 94 50"','Home Team','Away Team','Scoring Plays Only','All Shots / Turnovers','1x','2x','4x','8x','16x','Instant / Full Game Shot Chart','OT1','OT2','12:00','Unavailable','Illustrative placements','fixed ends','Full Player Name','verified deterministic replay'])expect(html).toContain(text);
    expect(html).toContain('type="range"');expect(html).toContain('aria-label="Replay timeline"');expect(html).toContain('aria-label="Next qualifying play"');expect(html).not.toContain('undefined');
  });
  it('integrates in the Court viewer tab and leaves missing evidence explicit',()=>{
    const content=createElement(CourtReplay,{...props,data:null,message:'Saved input unavailable'});
    const html=renderToStaticMarkup(createElement(GameTabs,{boxContent:'Box',pbpState:{status:'empty'},courtContent:content,defaultTab:'court'}));
    expect(html).toContain('panel-court');expect(html).toContain('Saved input unavailable');expect(html).toContain('Clock unavailable');expect(html).not.toContain('Replay timeline');
  });
});
