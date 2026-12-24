import { afterEach, describe, expect, it } from 'vitest';
import { saveMeta } from '@nba/schema';
import { tradeStateVersion } from '../transactions/tradeService.js';
import { cleanup, fixture, hasLeague } from './fixtures.js';
afterEach(cleanup);
describe.skipIf(!process.env.NBA_DEMAND_PROFILE||!hasLeague)('demand fingerprint diagnostic',()=>{
  it('measures the existing whole-trade digest and calendar invalidation',()=>{
    const save=fixture(),samples:number[]=[];
    const hash=()=>{const start=performance.now(),value=tradeStateVersion(save);samples.push(performance.now()-start);return value;};
    const first=hash();expect(hash()).toBe(first);
    save.db.update(saveMeta).set({currentDate:'2026-10-02'}).run();
    const changed=hash();expect(changed).not.toBe(first);
    console.log(JSON.stringify({diagnostic:'tradeStateVersion',ms:samples,meanMs:samples.reduce((a,b)=>a+b,0)/samples.length,dateAloneInvalidates:true}));
  });
});
