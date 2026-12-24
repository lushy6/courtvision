import { afterEach, describe, expect, it } from 'vitest';
import { inboxMessage, moraleEventLog, transactionLedger } from '@nba/schema';
import { MEDIA_LIMIT, mediaFeedView, refreshMediaFeed } from '../media/feed.js';
import { cleanup, date, fixture, hasLeague, players, reopen } from './fixtures.js';
afterEach(cleanup);
describe.skipIf(!hasLeague)('GATE-12–14 deterministic media feed',()=>{
  it('projects all four personas, caps retained posts, and reopens without duplicate credit or reader writes',()=>{
    const s=fixture(),id=players(s)[0]!;date(s,'2026-12-20');
    s.db.insert(moraleEventLog).values({id:'temperature',eventId:'temperature',eventKind:'MORALE_BAND_CHANGED',date:'2026-12-20',playerId:id,teamId:'CHI',payload:{morale:20},consumedAt:'2026-12-20T00:00:00Z'}).run();
    s.db.insert(transactionLedger).values({id:'initial',transactionId:'initial',seq:0,timestamp:'2026-12-20T00:00:00Z',date:'2026-12-20',season:2026,phase:'REGULAR_SEASON_PRE_DEADLINE',type:'SIGN',teamId:'CHI',teamIds:['CHI'],playerIds:[id],pickIds:[],salaryDelta:1000000,cashDelta:0}).run();
    expect(new Set(refreshMediaFeed(s).posts.map(p=>p.persona))).toEqual(new Set(['NATIONAL_INSIDER','ANALYTICAL_INSIDER','LOCAL_BEAT_WRITER','PLAYER_SOCIAL']));
    for(let i=0;i<130;i++)s.db.insert(transactionLedger).values({id:`move-${i}`,transactionId:`move-${i}`,seq:0,timestamp:'2026-12-20T00:00:00Z',date:'2026-12-20',season:2026,phase:'REGULAR_SEASON_PRE_DEADLINE',type:'SIGN',teamId:'CHI',teamIds:['CHI'],playerIds:[id],pickIds:[],salaryDelta:1000000,cashDelta:0}).run();
    // Capture personas before the bounded retention rule legitimately evicts older source posts.
    const feed=refreshMediaFeed(s);expect(feed.posts).toHaveLength(MEDIA_LIMIT);expect(new Set(feed.posts.map(p=>p.id)).size).toBe(feed.posts.length);
    const clone=reopen(s);expect(refreshMediaFeed(clone)).toEqual(feed);const bytes=s.sqlite.serialize();expect(mediaFeedView(s)).toEqual(feed);expect(s.sqlite.serialize()).toEqual(bytes);
    expect(feed.posts.some(p=>p.persona==='NATIONAL_INSIDER')).toBe(true);expect(feed.posts.some(p=>p.persona==='ANALYTICAL_INSIDER')).toBe(true);
  });
  it('does not turn a private trade-request inbox into public beat reporting',()=>{
    const s=fixture(),id=players(s)[0]!;date(s,'2026-12-20');
    s.db.insert(inboxMessage).values({id:`world-inbox:trade_request:stage:${id}:PRIVATE_REQUEST:2026-12-20`,date:'2026-12-20',category:'STAFF',from:'Player Representation',fromPersonId:id,subject:'Meeting Requested: confidential player requests trade',body:'Private request, not an agent leak.',actions:[],read:false,resolved:false}).run();
    expect(refreshMediaFeed(s).posts.some(p=>p.text.includes('confidential player requests trade'))).toBe(false);
  });
});
