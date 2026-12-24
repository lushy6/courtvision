import { describe, expect, it } from 'vitest';
import { game, openSaveDb, playoffSeries, saveMeta } from '@nba/schema';
import { seedSave } from '../save/newSave.js';
import { awardLeague } from '../awards/officialAwardHistory.fixture.js';
import { collectExecutiveEvidence } from './collect.js';

describe('tenure-scoped executive evidence',()=>{
  it.each([true,false])('uses a complete ordered series to prove comeback=%s and never guesses missing telemetry',comeback=>{
    const s=openSaveDb(':memory:');seedSave(s,awardLeague(),{name:'Series proof',saveSeed:41,userTeamId:'BOS',startDate:'2026-10-01'});
    try{
      s.db.update(saveMeta).set({currentDate:'2027-06-10'}).run();
      s.db.insert(playoffSeries).values({id:'2026-FINALS',season:2026,round:'FINALS',highSeedTeamId:'BOS',lowSeedTeamId:'LAL',highSeed:1,lowSeed:2,bestOf:7,format:'2-2-1-1-1',gameIds:[],highWins:comeback?4:3,lowWins:comeback?3:4,winnerTeamId:comeback?'BOS':'LAL'}).run();
      for(let i=1;i<=7;i++){
        const win=comeback?(i===1||i>=5):i<=3;
        s.db.insert(game).values({id:`final-${i}`,season:2026,seasonType:'PLAYOFFS',date:`2027-06-0${i}`,homeTeamId:'BOS',awayTeamId:'LAL',neutralSite:false,status:'FINAL',isPlayoffs:true,seriesId:'2026-FINALS',gameNumberInSeries:i,isCupGame:false,userInvolved:true,homeScore:win?110:90,awayScore:100}).run();
      }
      const bytes=s.sqlite.serialize(),metrics=collectExecutiveEvidence(s)!.metrics;
      expect(metrics.comebackSeries).toBe(comeback?1:0);expect(metrics.blownThreeZero).toBe(comeback?0:1);expect(metrics.gameSevenWins).toBe(comeback?1:0);
      expect(metrics.championships).toBe(comeback?1:0);expect(metrics.programsCompleted).toBeNull();expect(metrics.luxuryTaxPaid).toBeNull();expect(metrics.seventyThreeRing).toBeNull();
      expect(s.sqlite.serialize()).toEqual(bytes);
      s.sqlite.prepare("DELETE FROM game WHERE id='final-1'").run();
      expect(collectExecutiveEvidence(s)!.metrics.comebackSeries).toBeUndefined();
    }finally{s.close();}
  });
});
