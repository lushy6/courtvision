import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe,expect,it } from 'vitest';
import { ConferenceMvp } from './conference-mvp';
const series = {round:'CONF_FINALS' as const,winnerTeamId:'BOS',mvp:{type:'ECF_MVP' as const,playerId:'player',name:'Series Star',label:'East Finals Trophy — Eastern Conference Finals MVP',model:'GAME_CONFERENCE_MVP_V1'}};
describe('conference result trophies',()=>{
  it('shows each conference winner with a player headshot and compact award label',()=>{
    const html=renderToStaticMarkup(createElement(ConferenceMvp,{series}));
    for(const text of ['East Finals MVP','Series Star','href="/players/player"','src="/media/players/player.png"'])expect(html).toContain(text);
    expect(html).not.toContain('Simulated series ballot');
    const west=renderToStaticMarkup(createElement(ConferenceMvp,{series:{...series,mvp:{...series.mvp,type:'WCF_MVP'}}}));
    expect(west).toContain('West Finals MVP');
  });
  it('leaves unfinished series and the League Finals separate',()=>{
    expect(renderToStaticMarkup(createElement(ConferenceMvp,{series:{...series,winnerTeamId:null}}))).toBe('');
    expect(renderToStaticMarkup(createElement(ConferenceMvp,{series:{...series,round:'FINALS'}}))).toBe('');
  });
  it('explains missing series evidence instead of inventing a recipient',()=>{
    const html=renderToStaticMarkup(createElement(ConferenceMvp,{series:{round:'CONF_FINALS',winnerTeamId:'BOS',mvpUnavailable:'Complete series evidence missing.'}}));
    expect(html).toContain('Complete series evidence missing');expect(html).not.toContain('href=');
  });
});
