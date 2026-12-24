import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { inboxMessage, moraleEventLog, openSaveDb, saveMeta, transactionLedger, type SaveHandle } from '@nba/schema';
import { acceptanceFixture } from '../transactions/acceptanceFixture.js';
import { MEDIA_LIMIT, mediaFeedView, mediaTemplates, refreshMediaFeed } from './feed.js';
import { registerMediaRoutes } from './routes.js';
const saves:SaveHandle[]=[];
afterEach(()=>{vi.restoreAllMocks();for(const s of saves.splice(0))s.close();});
function fixture(){const s=acceptanceFixture();saves.push(s);return s;}
function move(s:SaveHandle,id:string,teamId='A'){
  s.db.insert(transactionLedger).values({id,transactionId:id.split(':')[0]!,seq:0,timestamp:'2026-12-19T12:00:00Z',date:'2026-12-19',season:2026,phase:'REGULAR_SEASON_PRE_DEADLINE',type:'TRADE',teamId,teamIds:['A','B'],playerIds:['b'],pickIds:[],salaryDelta:100,cashDelta:0}).run();
}
describe('deterministic recorded-event media',()=>{
  it('suppresses private trade-request inbox sources and removes legacy leaks only on refresh',()=>{
    const s=fixture(),day='2026-12-19',privateId=`world-inbox:trade_request:stage:b:PRIVATE_REQUEST:${day}`;
    for(const stage of ['PRIVATE_GRUMBLING','PRIVATE_REQUEST','LEAKED','PUBLIC_DEMAND'])s.db.insert(inboxMessage).values({id:`world-inbox:trade_request:stage:b:${stage}:${day}`,date:day,category:'STAFF',from:'Player Representation',subject:`${stage} source`,body:'Source body',actions:[],read:false,resolved:false}).run();
    s.db.insert(inboxMessage).values({id:'ordinary-staff',date:day,category:'STAFF',from:'Staff',subject:'PRIVATE_REQUEST is just text here',body:'',actions:[],read:false,resolved:false}).run();
    const meta=s.db.select().from(saveMeta).get()!;
    s.db.update(saveMeta).set({settings:{...meta.settings,mediaFeed:{version:1,through:day,limit:MEDIA_LIMIT,posts:[{id:'legacy-private-leak',date:day,persona:'LOCAL_BEAT_WRITER',author:'Old Beat',teamId:'A',playerId:'b',text:'Legacy private leak',source:{kind:'INBOX',id:privateId},method:'RECORDED_EVENT_TEMPLATES_V1'}]}}}).run();
    const before=s.sqlite.serialize();expect(mediaFeedView(s).posts.some(p=>p.id==='legacy-private-leak')).toBe(true);expect(s.sqlite.serialize()).toEqual(before);
    const feed=refreshMediaFeed(s);expect(feed.posts.some(p=>p.id==='legacy-private-leak')).toBe(false);
    expect(feed.posts.some(p=>p.source.id.includes(':PRIVATE_REQUEST:')||p.source.id.includes(':PRIVATE_GRUMBLING:'))).toBe(false);
    expect(feed.posts.some(p=>p.source.id.includes(':LEAKED:'))).toBe(true);expect(feed.posts.some(p=>p.source.id.includes(':PUBLIC_DEMAND:'))).toBe(true);expect(feed.posts.some(p=>p.source.id==='ordinary-staff')).toBe(true);
    const bytes=s.sqlite.serialize();expect(refreshMediaFeed(s)).toEqual(feed);expect(s.sqlite.serialize()).toEqual(bytes);
  });
  it('materializes four personas without randomness or source writes and reopens identically',()=>{
    const s=fixture();move(s,'deal:A');move(s,'deal:B','B');
    s.db.insert(inboxMessage).values({id:'staff',date:'2026-12-19',category:'STAFF',from:'Staff',subject:'Practice report',body:'Private body',actions:[],read:false,resolved:false}).run();
    s.db.insert(moraleEventLog).values({id:'low',eventId:'morale-low',eventKind:'MORALE_BAND_CHANGED',date:'2026-12-19',playerId:'b',teamId:'B',payload:{morale:40},consumedAt:'2026-12-19T12:00:00Z'}).run();
    const source=()=>JSON.stringify([s.db.select().from(transactionLedger).all(),s.db.select().from(inboxMessage).all(),s.db.select().from(moraleEventLog).all()]);
    const before=source(),settings=s.db.select().from(saveMeta).get()!.settings;
    const random=vi.spyOn(Math,'random').mockImplementation(()=>{throw Error('No RNG allowed');});
    const feed=refreshMediaFeed(s);expect(new Set(feed.posts.map(p=>p.persona))).toEqual(new Set(['NATIONAL_INSIDER','ANALYTICAL_INSIDER','LOCAL_BEAT_WRITER','PLAYER_SOCIAL']));
    expect(feed.posts.filter(p=>p.source.kind==='TRANSACTION')).toHaveLength(2);
    expect(feed.posts.some(p=>p.text.includes('Private body'))).toBe(false);
    expect(source()).toBe(before);expect(s.db.select().from(saveMeta).get()!.settings).toMatchObject(settings);expect(random).not.toHaveBeenCalled();
    const bytes=s.sqlite.serialize();expect(refreshMediaFeed(s)).toEqual(feed);expect(s.sqlite.serialize()).toEqual(bytes);
    const reopened=openSaveDb(bytes);saves.push(reopened);expect(mediaFeedView(reopened)).toEqual(feed);
  });
  it('bounds retained posts and never leaks future events after restore/rewind',()=>{
    const s=fixture();for(let i=0;i<MEDIA_LIMIT;i++)move(s,`trade-${String(i).padStart(4,'0')}`);
    expect(refreshMediaFeed(s).posts).toHaveLength(MEDIA_LIMIT);
    const bytes=s.sqlite.serialize();expect(refreshMediaFeed(s).posts).toHaveLength(MEDIA_LIMIT);expect(s.sqlite.serialize()).toEqual(bytes);
    s.db.update(saveMeta).set({currentDate:'2026-12-18'}).run();expect(mediaFeedView(s).posts).toEqual([]);
  });
  it('does not invent low-morale social posts, and treats malformed old settings as empty',()=>{
    const s=fixture();for(const mediaFeed of [null,{version:2,posts:[]},{version:1,posts:[null]}]){
      s.db.update(saveMeta).set({settings:{mediaFeed}}).run();expect(mediaFeedView(s).posts).toEqual([]);
    }
    const fact={date:'2026-12-19',source:{kind:'WORLD_EVENT' as const,id:'morale'},kind:'MORALE_BAND_CHANGED',teamId:'A',playerId:'b',playerName:'Player',players:0,picks:0,salaryDelta:null,subject:null,morale:45};
    expect(mediaTemplates(fact).some(p=>p.persona==='PLAYER_SOCIAL')).toBe(false);
    expect(mediaTemplates({...fact,morale:null})).toEqual([]);
    expect(mediaTemplates({...fact,kind:'TRADE_REQUEST_STAGE_CHANGED',stage:'PRIVATE_REQUEST'})).toEqual([]);
    expect(mediaTemplates({...fact,kind:'TRADE_REQUEST_STAGE_CHANGED',stage:'PUBLIC_DEMAND'})[0]?.persona).toBe('NATIONAL_INSIDER');
  });
  it('keeps GET pure and exposes explicit refresh through the API',async()=>{
    const s=fixture();move(s,'deal');const app=Fastify();registerMediaRoutes(app,s);
    try{const bytes=s.sqlite.serialize();expect((await app.inject('/api/media')).json().posts).toEqual([]);expect(s.sqlite.serialize()).toEqual(bytes);
      expect((await app.inject({method:'POST',url:'/api/media/refresh'})).json().posts).toHaveLength(2);
    }finally{await app.close();}
  });
});
