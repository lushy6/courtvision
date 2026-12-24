import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ExecutiveProfile } from './executive-profile';
import { UNAVAILABLE_PROFILE } from '../../lib/executive';
vi.mock('../../app/menu/executive/actions',()=>({executiveAction:vi.fn()}));
describe('global trophy room',()=>{
  it('renders unavailable metrics, hidden achievements and accessible progress without a save',()=>{
    const html=renderToStaticMarkup(createElement(ExecutiveProfile,{initial:{...UNAVAILABLE_PROFILE,profileId:'test-profile',metrics:{regularWins:12},lineages:1,achievements:[
      {id:'century',name:'Century of Wins',category:'Dynasty',tier:'Bronze',description:'100 wins',evidence:'FINAL games',hidden:false,progress:12,target:100,earnedAt:null,claimedAt:null},
      {id:'secret',name:'Hidden achievement',category:'Secret',tier:'Gold',description:'Hidden',evidence:'Hidden',hidden:true,progress:null,target:1,earnedAt:null,claimedAt:null},
    ]}}));
    expect(html).toContain('Executive Profile');expect(html).not.toContain('Unavailable');expect(html).toContain('Back');expect(html).toContain('Hidden achievement');expect(html).toContain('aria-label="Century of Wins progress"');
    expect(html).toContain('Sync loaded franchise');expect(html).toContain('Export profile');expect(html).toContain('/gm');
    expect(html).not.toContain('role="status"');
  });
});
