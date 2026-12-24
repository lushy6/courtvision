import { expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import type { ExtensionDeskDto } from '@nba/server/api';
import { ExtensionEntry } from './extension-entry';
import { ExtensionEditor } from './extension-editor';
vi.mock('next/navigation',()=>({useRouter:()=>({refresh:vi.fn()})}));
const row={name:'Test Player',playerId:'P',contractId:'C',type:'STANDARD',firstSeason:2027,originalSeasons:[2024,2025,2026],history:'KNOWN',blockers:[],windows:{status:'UNKNOWN',reason:'Missing league window'}} as ExtensionDeskDto['contracts'][number];
const desk={teamId:'T',stateVersion:'a'.repeat(64),clock:{executedOnET:'2026-11-12',signingCapYear:2026},contracts:[row],offers:[]} as unknown as ExtensionDeskDto;
it('links eligible ownership and explains unavailable actions with a route to saved offers',()=>{
  const html=renderToStaticMarkup(createElement(ExtensionEntry,{desk,playerId:'P',owned:true}));expect(html).toContain('href="/extensions/C"');
  expect(renderToStaticMarkup(createElement(ExtensionEntry,{desk,playerId:'P',owned:false}))).toContain('Only players on your managed team');
  const blocked={...desk,contracts:[{...row,blockers:[{code:'MISSING',kind:'UNAVAILABLE' as const,detail:'Missing contract evidence'}]}]};
  const disabled=renderToStaticMarkup(createElement(ExtensionEntry,{desk:blocked,playerId:'P',owned:true}));expect(disabled).toContain('disabled');expect(disabled).toContain('contract information needed');expect(disabled).toContain('Review eligibility and saved offers');
});
it('renders labelled editor controls, date uncertainty and persisted outcomes and exact terms',()=>{
  const saved={...desk,offers:[{id:'saved',contractId:'C',kind:'VETERAN',status:'WITHDRAWN',createdAt:'2026-11-12',respondOn:'2026-11-13T17:01:00.000Z',expiresAt:'2026-11-19',proposal:{version:1,data:{firstSeason:2027,years:[{season:2027,baseSalary:12000000}]}}}]} as unknown as ExtensionDeskDto;
  const html=renderToStaticMarkup(createElement(ExtensionEditor,{desk:saved,row}));
  for(const text of ['aria-label="Contract type"','aria-label="First season"','aria-label="Years"','id="extension-schedule"','aria-label="Decrease First-year salary"','Missing league window','Withdrawn','Nov 13, 2026','12,000,000','Fully guaranteed','no options'])expect(html).toContain(text);
  expect(html).not.toContain('undefined');
});
it('keeps code-only blockers ineligible and exposes a visible plain-language explanation',()=>{
  const blocked={...desk,contracts:[{...row,blockers:[{code:'EXTENSION_IMPORT_VETERAN_OPTION_UNSOURCED',kind:'UNAVAILABLE' as const,detail:'EXTENSION_IMPORT_VETERAN_OPTION_UNSOURCED'}]}]};
  const html=renderToStaticMarkup(createElement(ExtensionEntry,{desk:blocked,playerId:'P',owned:true}));
  expect(html).toContain('disabled');
  expect(html).toContain('<dialog');
  expect(html).toContain('contract information needed');
  expect(html).not.toContain('<details');
  expect(html).not.toContain('EXTENSION_IMPORT_');
  expect(html).not.toContain('>Negotiate</a>');
});
