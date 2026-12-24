import { afterEach, expect, it, vi } from 'vitest';
import { buildExtensionTerms } from './extension-editor';
import { previewExtensionRequest, submitExtensionRequest, withdrawExtensionRequest } from './extension-api';
afterEach(()=>vi.unstubAllGlobals());
const identity={playerId:'P',contractId:'C',expectedVersion:'a'.repeat(64),firstSeason:2027};
it('builds exactly the supported fixed, rookie and designated public shapes',()=>{
  expect(buildExtensionTerms(identity,'FIXED','12000000,12000000','')).toEqual({...identity,salaries:[12000000,12000000]});
  expect(buildExtensionTerms(identity,'ROOKIE','10000,10800','3000')).toEqual({...identity,clause:{kind:'CAP_PERCENT_ROOKIE',higherBasisPoints:3000},relativeBasisPoints:[10000,10800]});
  expect(buildExtensionTerms(identity,'DESIGNATED','10000,10000','3500')).toEqual({...identity,clause:{kind:'CAP_PERCENT',basisPoints:3500},relativeBasisPoints:[10000,10000]});
  for(const salary of ['', '0', '-1', '1.2', '1,2,3,4,5,6'])expect(()=>buildExtensionTerms(identity,'FIXED',salary,'')).toThrow();
  expect(()=>buildExtensionTerms(identity,'ROOKIE','10800','3000')).toThrow();
});
it('keeps an unknown submission retry byte-identical and surfaces stale preview blockers',async()=>{
  const fetch=vi.fn().mockRejectedValueOnce(new Error('lost response')).mockResolvedValueOnce(Response.json({applied:false,offer:{id:'saved',status:'PENDING'}}));vi.stubGlobal('fetch',fetch);
  const command={...identity,salaries:[12000000,12000000],idempotencyKey:'same-command'};
  expect(await submitExtensionRequest(command)).toMatchObject({ok:false,uncertain:true});
  expect(await submitExtensionRequest(command)).toMatchObject({ok:true,data:{applied:false,offer:{id:'saved'}}});
  expect(fetch.mock.calls[0]![1].body).toBe(fetch.mock.calls[1]![1].body);
  fetch.mockResolvedValueOnce(Response.json({message:'Extension state changed; refresh and preview again'},{status:409}));
  expect(await previewExtensionRequest(command)).toMatchObject({ok:false,uncertain:false,error:expect.stringContaining('refresh and preview again')});
  fetch.mockResolvedValueOnce(Response.json({message:'Blocked',blockers:[{detail:'Owner policy blocks payroll'}]},{status:422}));
  expect(await submitExtensionRequest(command)).toMatchObject({ok:false,uncertain:false,error:expect.stringContaining('Owner policy')});
});
it('withdraws by saved ID with no client terms and treats lost mutation responses as uncertain',async()=>{
  const fetch=vi.fn().mockResolvedValueOnce(Response.json({offer:{status:'WITHDRAWN'}})).mockResolvedValueOnce(new Response('unreadable',{status:200}));vi.stubGlobal('fetch',fetch);
  expect(await withdrawExtensionRequest('offer:id')).toMatchObject({ok:true,data:{offer:{status:'WITHDRAWN'}}});
  expect(fetch.mock.calls[0]![0]).toContain('/offers/offer%3Aid/withdraw');expect(fetch.mock.calls[0]![1].body).toBe('{}');
  expect(await withdrawExtensionRequest('offer:id')).toMatchObject({ok:false,uncertain:true});
});
