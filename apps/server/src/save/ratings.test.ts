import {afterEach,expect,it} from 'vitest';
import {eq} from 'drizzle-orm';
import {ATTRIBUTE_KEYS} from '@nba/schema/enums';
import {playerAttributes,player,openSaveDb,type SaveHandle} from '@nba/schema';
import {acceptanceFixture} from '../transactions/acceptanceFixture.js';
import {SaveReader} from './readModel.js';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const saves:SaveHandle[]=[];afterEach(()=>saves.splice(0).forEach(s=>s.close()));
it('keeps narrow/full rating values and order identical, including missing attributes, offsets, rollback and reopen',()=>{
  const s=acceptanceFixture();saves.push(s);
  s.db.insert(playerAttributes).values(ATTRIBUTE_KEYS.map((attrKey,i)=>({playerId:'b',attrKey,current:60+i%20,potential:80+i%10,lastDelta:0,updatedAt:'2026-12-20',dataQuality:'GENERATED' as const}))).run();
  s.db.insert(playerAttributes).values({playerId:'c',attrKey:ATTRIBUTE_KEYS[0]!,current:70,potential:30,lastDelta:0,updatedAt:'2026-12-20',dataQuality:'GENERATED'}).run();
  s.db.update(player).set({overallOffset:7}).where(eq(player.personId,'b')).run();
  const reader=new SaveReader(s),original=reader.ratings();
  const changed = reader.ratings(); changed.get('b')!.overall = -100; changed.clear();
  expect(new SaveReader(s).ratings()).toEqual(original);
  expect(reader.ratings([]).size).toBe(0);expect(reader.ratings(['missing']).size).toBe(0);
  expect([...reader.ratings(['c','b','b'])]).toEqual([...original]);
  expect(reader.ratings(['c']).get('c')?.potential).toBeGreaterThanOrEqual(original.get('c')!.overall);
  expect(()=>s.sqlite.transaction(()=>{s.db.update(playerAttributes).set({current:1,potential:1}).run();expect(reader.ratings().get('b')).not.toEqual(original.get('b'));throw new Error('rollback');})()).toThrow('rollback');
  expect(reader.ratings()).toEqual(original);
  const reopened=openSaveDb(s.sqlite.serialize());saves.push(reopened);expect(new SaveReader(reopened).ratings()).toEqual(original);
});
it('invalidates memoized ratings when another connection commits',()=>{
  const source=acceptanceFixture();
  const root=mkdtempSync(join(tmpdir(),'ratings-memo-'));
  const path=join(root,'save.sqlite');
  source.db.insert(playerAttributes).values(ATTRIBUTE_KEYS.map(attrKey=>({playerId:'b',attrKey,current:70,potential:90,lastDelta:0,updatedAt:'2026-12-20',dataQuality:'GENERATED' as const}))).run();
  writeFileSync(path,source.sqlite.serialize());source.close();
  const first=openSaveDb(path),second=openSaveDb(path);
  try{
    const reader=new SaveReader(first),before=reader.ratings();
    expect(reader.ratings()).toEqual(before);
    second.db.update(playerAttributes).set({current:1,potential:1}).run();
    expect(reader.ratings()).not.toEqual(before);
  }finally{second.close();first.close();rmSync(root,{recursive:true,force:true});}
});
