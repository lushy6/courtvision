import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {courtDemo} from './court-demo';
import CourtDemoPage from '../app/menu/court-demo/page';
it('bundles a coherent synthetic recording through overtime without external inputs',()=>{
  const events=courtDemo.data.events;let home=0,away=0;
  for(const [i,e] of events.entries()){
    expect(e.seq).toBe(i);if(e.teamId==='HOME')home+=e.points;else if(e.teamId==='AWAY')away+=e.points;
    expect([e.homeScore,e.awayScore]).toEqual([home,away]);
    if(i){const previous=events[i-1]!;expect(e.period).toBeGreaterThanOrEqual(previous.period);if(e.period===previous.period)expect(e.clockDs).toBeLessThanOrEqual(previous.clockDs);}
  }
  expect([home,away]).toEqual([22,20]);expect(events.at(-1)?.type).toBe('GAME_END');
  const html=renderToStaticMarkup(createElement(CourtDemoPage));
  for(const text of ['panel-court','Bundled synthetic','OT1','Replay timeline','not a League','16x'])expect(html).toContain(text);
});
