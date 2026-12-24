import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe,expect,it,vi } from 'vitest';
import { MediaFeed } from './media-feed';
vi.mock('../../app/media/actions',()=>({refreshMedia:vi.fn()}));
describe('insider feed presentation',()=>{
  it('labels simulated reporting and source evidence with persona controls',()=>{
    const html=renderToStaticMarkup(createElement(MediaFeed,{initial:{version:1,through:'2026-12-19',limit:240,posts:[{id:'post',date:'2026-12-19',persona:'PLAYER_SOCIAL',author:'Player · simulated social',teamId:'BOS',playerId:'p',text:'Keeping the routine.',source:{kind:'WORLD_EVENT',id:'morale:band:p:UNSETTLED:2026-12-19'},method:'RECORDED_EVENT_TEMPLATES_V1'}]}}));
    expect(html).toContain('Coverage generated from events in your franchise.');expect(html).toContain('Source · Player morale update · Unsettled');expect(html).toContain('Player social');expect(html).toContain('Refresh feed');expect(html).toContain('Keeping the routine.');
    expect(html).not.toMatch(/WORLD_EVENT|morale:band|RECORDED_EVENT_TEMPLATES_V1/);
  });
});
