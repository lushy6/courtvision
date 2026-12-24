import Fastify from 'fastify';
import { afterEach, expect, it } from 'vitest';
import { extensionOffer, openSaveDb, saveMeta, type SaveHandle } from '@nba/schema';
import { acceptanceFixture } from '../transactions/acceptanceFixture.js';
import { extensionDesk, registerExtensionDeskRoutes } from './routes.js';
const saves:SaveHandle[]=[];
afterEach(()=>saves.splice(0).forEach(s=>s.close()));
it('reads managed-team ownership and missing evidence without writes; persists offer terms through reopen',async()=>{
  const save=acceptanceFixture();saves.push(save);save.db.update(saveMeta).set({userTeamId:'B'}).run();
  const snapshot={version:1 as const,data:{firstSeason:2027,salaries:[12000000,12000000]}};
  save.db.insert(extensionOffer).values({id:'saved',teamId:'B',playerId:'b',contractId:'c-b',kind:'VETERAN',status:'WITHDRAWN',createdAt:'2026-12-20T17:01:00.000Z',respondOn:'2026-12-21T17:01:00.000Z',expiresAt:'2026-12-27T17:01:00.000Z',idempotencyKey:'saved-key',requestHash:'request',stateVersion:'version',proposal:snapshot,evidenceIds:[],inputHash:'input',ruleVersion:'NBA_CBA_2023',modelVersion:'fixture',originalTermSnapshot:snapshot,validationSnapshot:snapshot}).run();
  const before=save.sqlite.serialize(),app=Fastify();registerExtensionDeskRoutes(app,save);
  try{
    const response=await app.inject({method:'GET',url:'/api/extensions'});expect(response.statusCode).toBe(200);
    const read=response.json();expect(read.contracts).toHaveLength(1);expect(read.contracts[0]).toMatchObject({playerId:'b',contractId:'c-b',firstSeason:null,windows:{status:'UNKNOWN'}});
    expect(read.contracts[0].blockers.map((b:{code:string})=>b.code)).toContain('EXTENSION_HISTORY_EVIDENCE_REQUIRED');
    expect(read.offers).toHaveLength(1);expect(save.sqlite.serialize()).toEqual(before);
    const reopened=openSaveDb(before);saves.push(reopened);expect(extensionDesk(reopened)).toEqual(read);
    save.db.update(saveMeta).set({userTeamId:'C'}).run();expect(extensionDesk(save).offers).toEqual([]);
    expect(extensionDesk(save).contracts.map(c=>c.playerId)).toEqual(['c']);
  }finally{await app.close();}
});
