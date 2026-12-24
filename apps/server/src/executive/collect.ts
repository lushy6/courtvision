import { eq } from 'drizzle-orm';
import { game, leagueCalendar, player, playerGameLog, playoffSeries, saveMeta, teamApronHistory, teamSeasonStats, transactionLedger, trade, type SaveHandle } from '@nba/schema';
import { gmProfileView } from '../franchise/gmProfile.js';
import { readGmTenure } from '../franchise/gmCareer.js';
import { seasonTaxAssessment } from '../offseason/seasonTaxAssessment.js';
import { effectiveArchiveAccolades } from '../history/archive.js';
import type { ExecutiveFact, Measurements } from './store.js';
import { ownershipAchievementFacts, ownershipState } from '../franchise/ownerMandates.js';

/** Consumes saved receipts only. Never creates lineage or backfills events during a read. */
export function collectExecutiveEvidence(save: SaveHandle): { lineage: string; metrics: Measurements; facts: ExecutiveFact[] } | null {
  const savedMeta = save.db.select().from(saveMeta).get()!;
  const dismissal = ownershipState(save)?.dismissal;
  // Observer seasons after dismissal are never credited to the former executive's lifetime receipts.
  const meta = { ...savedMeta, currentDate: dismissal?.date ?? savedMeta.currentDate };
  const identity = meta.settings.executiveIdentity as { version?: number; lineageId?: unknown } | undefined;
  const tenure = readGmTenure(meta.settings.gmCareer, meta.userTeamId ?? dismissal?.teamId ?? null);
  if (identity?.version !== 1 || typeof identity.lineageId !== 'string' || !identity.lineageId || identity.lineageId.length > 200 || !tenure || tenure.startDate > meta.currentDate) return null;
  const profile = gmProfileView(save), career = profile.career;
  const ledger = save.db.select().from(transactionLedger).where(eq(transactionLedger.teamId, tenure.teamId)).all().filter(r => r.date >= tenure.startDate && r.date <= meta.currentDate);
  const count = (types: string[]) => new Set(ledger.filter(r => types.includes(r.type)).map(r => `${r.type}:${r.transactionId}`)).size;
  const trades = save.db.select().from(trade).all().filter(t => t.status === 'EXECUTED' && t.teamIds.includes(tenure.teamId) && t.date >= tenure.startDate && t.date <= meta.currentDate);
  const games = save.db.select().from(game).all().filter(g => (g.homeTeamId === tenure.teamId || g.awayTeamId === tenure.teamId) && g.date >= tenure.startDate && g.date <= meta.currentDate);
  const won = (g: typeof games[number]) => g.status === 'FINAL' && g.homeScore !== null && g.awayScore !== null && (g.homeTeamId === tenure.teamId ? g.homeScore > g.awayScore : g.awayScore > g.homeScore);
  const series = save.db.select().from(playoffSeries).all().filter(s => s.highSeedTeamId === tenure.teamId || s.lowSeedTeamId === tenure.teamId);
  const completedSeries = series.filter(s => !s.round.startsWith('PLAY_IN') && !s.round.startsWith('CUP_') && s.winnerTeamId && games.some(g => g.seriesId === s.id && g.status === 'FINAL'));
  const metrics: Measurements = { regularWins:career?.regularSeason?.wins??null,regularLosses:career?.regularSeason?.losses??null,
    playoffWins:career?.playoffs?.wins??null,playoffLosses:career?.playoffs?.losses??null,championships:career?.championships??null,finalsAppearances:career?.finalsAppearances??null,
    executiveOfYear:null,trades:trades.length,threeTeamTrades:trades.filter(t=>t.teamIds.length===3).length,fourTeamTrades:trades.filter(t=>t.teamIds.length===4).length,
    draftPicks:count(['DRAFT_PICK']),signings:count(['SIGN','RE_SIGN']),supermaxSignings:null,secondRoundAllStars:null,
    playoffSeriesWins:completedSeries.filter(s=>s.winnerTeamId===tenure.teamId).length,
    gameSevenWins:games.filter(g=>g.seasonType==='PLAYOFFS'&&g.gameNumberInSeries===7&&won(g)&&series.some(s=>s.id===g.seriesId&&s.bestOf===7)).length,
    programsCompleted:null,badgesUnlocked:null,gLeagueGraduates:null,atoWinners:null,sixtyWinSeasons:null,luxuryTaxPaid:null,seasonsAboveSecondApron:null };
  const titles = profile.ledger.filter(r=>r.championship).map(r=>r.season).sort();
  const streak = (years: number[]) => { let peak=0,n=0,last=-2; for(const year of years){ n=year===last+1?n+1:1; peak=Math.max(peak,n);last=year; } return peak; };
  metrics.consecutiveTitles=streak(titles);
  metrics.consecutiveFinalsLosses=streak(profile.ledger.filter(r=>r.finalsAppearance && r.championship===false).map(r=>r.season).sort());
  const full = profile.ledger.filter(r=>r.regularSeason && r.regularSeason.wins+r.regularSeason.losses===82 && r.careerRegularSeason && r.careerRegularSeason.wins+r.careerRegularSeason.losses===82 && !games.some(g=>g.season===r.season&&g.seasonType==='REGULAR_SEASON'&&g.status==='SCHEDULED'));
  if(full.length){metrics.sixtyWinSeasons=full.filter(r=>r.regularSeason!.wins>=60).length;metrics.roadWinsPeak=Math.max(...full.map(r=>games.filter(g=>g.season===r.season&&g.seasonType==='REGULAR_SEASON'&&g.awayTeamId===tenure.teamId&&won(g)).length));}
  metrics.seventyThreeRing=full.some(r=>r.championship&&r.regularSeason!.wins===73&&r.regularSeason!.losses===9)?1:null;
  metrics.cinderella=profile.ledger.some(r=>r.championship&&(r.seed===7||r.seed===8))?1:null;
  metrics.perfectPlayoffs=profile.ledger.some(r=>r.championship&&r.careerPlayoffs?.wins===16&&r.careerPlayoffs.losses===0)?1:null;
  metrics.fourGameSevensRing=titles.some(year=>completedSeries.filter(s=>s.season===year&&s.bestOf===7&&s.winnerTeamId===tenure.teamId&&s.highWins+s.lowWins===7).length===4)?1:null;
  const assessed = profile.ledger.flatMap(r=>{const a=seasonTaxAssessment(save,r.season);return a?.status==='ASSESSED'&&a.teams[tenure.teamId]?[{row:r,a,t:a.teams[tenure.teamId]!}]:[];});
  if(assessed.length){metrics.luxuryTaxPaid=assessed.reduce((n,x)=>n+x.t.taxBill,0);metrics.fiscalRing=assessed.some(x=>x.row.championship&&x.t.salary<x.a.financials.tax)?1:null;}
  const aprons=save.db.select().from(teamApronHistory).where(eq(teamApronHistory.teamId,tenure.teamId)).all().filter(a=>profile.ledger.some(r=>r.season===a.season));
  if(aprons.length){metrics.seasonsAboveSecondApron=aprons.filter(a=>a.status==='SECOND_APRON').length;metrics.apronRing=aprons.some(a=>a.status==='SECOND_APRON'&&titles.includes(a.season))?1:null;}
  const calendars=save.db.select().from(leagueCalendar).all();
  metrics.deadlineTradesPeak=Math.max(0,...calendars.map(c=>trades.filter(t=>t.date===c.keyDates.tradeDeadline).length));
  const draftIds=new Set(ledger.filter(r=>r.type==='DRAFT_PICK').flatMap(r=>r.playerIds));
  const seconds=new Set(save.db.select().from(player).all().filter(p=>p.draftRound===2&&draftIds.has(p.personId)).map(p=>p.personId));
  metrics.secondRoundAward=effectiveArchiveAccolades(save,`${meta.currentDate}T23:59:59.999Z`).some(a=>a.recognition==='SIMULATED_FINAL'&&seconds.has(a.playerId)&&(a.type==='MVP'||a.type.startsWith('ALL_NBA_')))?1:null;
  metrics.quickWaiver=ledger.some(w=>w.type==='WAIVE'&&ledger.some(s=>(s.type==='SIGN'||s.type==='RE_SIGN')&&s.date<=w.date&&(Date.parse(w.date)-Date.parse(s.date))/86400000<=30&&s.playerIds.some(id=>w.playerIds.includes(id))))?1:null;
  const orderedSeries=completedSeries.filter(s=>s.bestOf===7).flatMap(s=>{
    const recorded=games.filter(g=>g.seriesId===s.id&&g.status==='FINAL'&&g.homeScore!==null&&g.awayScore!==null).sort((a,b)=>(a.gameNumberInSeries??0)-(b.gameNumberInSeries??0));
    return recorded.length===s.highWins+s.lowWins&&recorded.every((g,i)=>g.gameNumberInSeries===i+1)?[{s,recorded}]:[];
  });
  if(orderedSeries.length){
    metrics.comebackSeries=orderedSeries.filter(({s,recorded})=>s.winnerTeamId===tenure.teamId&&recorded.length>=7&&recorded.slice(0,4).filter(won).length===1).length;
    metrics.blownThreeZero=orderedSeries.some(({s,recorded})=>s.winnerTeamId!==tenure.teamId&&recorded.length===7&&recorded.slice(0,3).every(won))?1:0;
  }
  const people=new Map(save.db.select().from(player).all().map(p=>[p.personId,p]));
  for(const year of titles){
    const finals=orderedSeries.find(({s})=>s.season===year&&s.round==='FINALS');
    const clincher=finals?.recorded.at(-1);
    if(clincher){
      const starters=save.db.select().from(playerGameLog).where(eq(playerGameLog.gameId,clincher.id)).all().filter(r=>r.teamId===tenure.teamId&&r.started);
      if(starters.length===5)metrics.homegrownFive=starters.every(r=>draftIds.has(r.playerId)&&people.get(r.playerId)?.draftTeamId===tenure.teamId)?1:metrics.homegrownFive??0;
    }
  }
  const standings=save.db.select().from(teamSeasonStats).where(eq(teamSeasonStats.seasonType,'REGULAR_SEASON')).all();
  const worstYears=full.filter(r=>{
    const league=standings.filter(t=>t.season===r.season);
    return league.length===30&&league.every(t=>t.gp===82)&&r.regularSeason!.wins===Math.min(...league.map(t=>t.w));
  }).map(r=>r.season);
  metrics.processRing=titles.some(year=>worstYears.some(first=>year>=first+2&&year<=first+4&&worstYears.some(second=>second>first&&second<year)))?1:null;
  const facts:ExecutiveFact[]=ownershipAchievementFacts(save);
  // Ordinal transaction slots prevent restored branches from earning again merely by choosing fresh request IDs/dates.
  [...trades].sort((a,b)=>a.date.localeCompare(b.date)||a.id.localeCompare(b.id)).forEach((t,i)=>facts.push({slot:`trade:${i}`,sourceId:t.id,metrics:{trades:1,threeTeamTrades:t.teamIds.length===3?1:0,fourTeamTrades:t.teamIds.length===4?1:0}}));
  for(const[types,metric]of [[['DRAFT_PICK'],'draftPicks'],[['SIGN','RE_SIGN'],'signings']] as const){
    const rows=[...new Map(ledger.filter(r=>(types as readonly string[]).includes(r.type)).sort((a,b)=>a.date.localeCompare(b.date)||a.timestamp.localeCompare(b.timestamp)||a.transactionId.localeCompare(b.transactionId)).map(r=>[r.transactionId,r])).values()];
    rows.forEach((r,i)=>facts.push({slot:`${metric}:${i}`,sourceId:r.transactionId,metrics:{[metric]:1}}));
  }
  for(const g of games.filter(g=>g.status==='FINAL'&&g.homeScore!==null&&g.awayScore!==null&&(g.seasonType==='REGULAR_SEASON'||g.seasonType==='PLAYOFFS'))){
    const regular=g.seasonType==='REGULAR_SEASON',win=won(g);
    facts.push({slot:`game:${g.id}`,sourceId:g.id,metrics:{[regular?'regularWins':'playoffWins']:win?1:0,[regular?'regularLosses':'playoffLosses']:win?0:1}});
  }
  for(const{s,recorded}of orderedSeries){facts.push({slot:`series:${s.id}`,sourceId:s.id,metrics:{playoffSeriesWins:s.winnerTeamId===tenure.teamId?1:0,gameSevenWins:recorded.length===7&&s.winnerTeamId===tenure.teamId?1:0}});}
  for(const s of completedSeries.filter(s=>s.round==='FINALS'))facts.push({slot:`finals:${s.season}`,sourceId:s.id,metrics:{championships:s.winnerTeamId===tenure.teamId?1:0,finalsAppearances:1}});
  for(const x of assessed)facts.push({slot:`tax:${x.row.season}`,sourceId:`assessment:${x.row.season}:${tenure.teamId}`,metrics:{luxuryTaxPaid:x.t.taxBill}});
  return {lineage:identity.lineageId,metrics,facts};
}
