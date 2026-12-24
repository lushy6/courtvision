import {describe,expect,it} from 'vitest';
import {declineDraftOffers} from './draftOfferPolicy.js';
describe('auto-GM draft offer policy',()=>{
  it('declines saved interruptions in stable order through the real user-route contract',async()=>{
    const calls:string[]=[];
    const count=await declineDraftOffers(async(method,path)=>{calls.push(`${method} ${path}`);return {status:200,json:method==='GET'?{offers:[{id:'z:offer'},{id:'a:offer'}]}:{status:path.includes('a%3A')?'EXPIRED':'REJECTED'}};});
    expect(count).toBe(2);expect(calls).toEqual(['GET /draft/room','POST /trades/offers/a%3Aoffer/decline','POST /trades/offers/z%3Aoffer/decline']);
  });
  it('makes no choice when no offer is pending',async()=>{
    expect(await declineDraftOffers(async(method)=>{expect(method).toBe('GET');return {status:200,json:{offers:[]}};})).toBe(0);
  });
  it('stops rather than ignoring a failed acknowledgement or an unknown room',async()=>{
    await expect(declineDraftOffers(async(method)=>({status:method==='GET'?200:409,json:method==='GET'?{offers:[{id:'offer'}]}:{status:'PROPOSED'}}))).rejects.toThrow('confirm');
    await expect(declineDraftOffers(async()=>({status:503,json:null}))).rejects.toThrow('read');
  });
});
