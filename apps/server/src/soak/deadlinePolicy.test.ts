import {describe,expect,it} from 'vitest';
import {acknowledgeContractReminders} from './deadlinePolicy.js';
describe('disposable auto-GM contract reminder policy',()=>{
  it('explicitly dismisses active reminders, including read mail, in stable order without touching other mail',async()=>{
    const calls:string[]=[];
    const count=await acknowledgeContractReminders(async(method,path)=>{
      calls.push(`${method} ${path}`);
      return {status:200,json:method==='POST'?{ok:true}:[
        {id:'deadline:z',read:true,deadlineReminder:{resolved:false,dismissed:false}},
        {id:'ordinary'},{id:'done',deadlineReminder:{resolved:true,dismissed:false}},
        {id:'dismissed',deadlineReminder:{resolved:false,dismissed:true}},
        {id:'deadline:a',deadlineReminder:{resolved:false,dismissed:false}},
      ]};
    });
    expect(count).toBe(2);expect(calls).toEqual(['GET /inbox','POST /inbox/deadline%3Aa/dismiss-deadline','POST /inbox/deadline%3Az/dismiss-deadline']);
  });
  it('leaves an unknown decision blocker unresolved',async()=>{
    expect(await acknowledgeContractReminders(async()=>({status:200,json:[{id:'unknown-decision'}]}))).toBe(0);
  });
  it('fails closed when the public acknowledgement cannot be confirmed',async()=>{
    await expect(acknowledgeContractReminders(async(method)=>({status:method==='GET'?200:409,json:method==='GET'?[{id:'due',deadlineReminder:{resolved:false,dismissed:false}}]:{ok:false}}))).rejects.toThrow('explicitly acknowledge');
    await expect(acknowledgeContractReminders(async()=>({status:503,json:[]}))).rejects.toThrow('public inbox');
  });
});
