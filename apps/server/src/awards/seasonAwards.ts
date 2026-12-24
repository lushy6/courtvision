import { createHash } from 'node:crypto';
import { awardSeasonExtras } from './extraAwards.js';
import { awardSeasonTeams } from './teamHonors.js';
import { AWARD_MODEL, awardModelContext, awardModelRows, scoreAwardModel } from './awardModel.js';
import { priorMipGameScores } from './mipBaseline.js';
import { buildLeagueCalendar, evaluateAwardEligibility, type AwardEligibilityResult } from '@nba/cba';
import { addDays, deriveSeed, Rng } from '@nba/core';
import { cbaEvidence, playerAccolade, seasonAwardRun, type SaveHandle, type SeasonAwardPoolEntry, type SeasonAwardResults, type CbaEvidencePayloads } from '@nba/schema';
import { extensionClock } from '../contracts/extensionClock.js';
import { checkExtensionEvidenceIdentityAndCoverage } from '../contracts/extensionEvidence.js';

export const GAME_SEASON_AWARD_VOTING_V1 = 'GAME_SEASON_AWARD_VOTING_V1';
/** Current vote model. Seasons already voted under V1 keep their run and winners (replay is by season). */
export const GAME_SEASON_AWARD_VOTING_V2 = 'GAME_SEASON_AWARD_VOTING_V2';
export const SEASON_AWARD_VOTING_MODEL = GAME_SEASON_AWARD_VOTING_V2;
/** U11 (user ruling 2026-11-13, supersedes R4): a partial first in-save season is voted from in-save games only. */
export const PARTIAL_FIRST_SEASON_AWARDS_V1 = 'PARTIAL_FIRST_SEASON_AWARDS_V1';
export const PARTIAL_FIRST_SEASON_AWARDS_LABEL = `${PARTIAL_FIRST_SEASON_AWARDS_V1}: partial first season voted from games simulated in this save only (GAME, game-simulated partial season; participation gates count in-save games only)`;
export const SEASON_AWARD_VOTING_LABEL = `GAME_SEASON_AWARD_VOTING_V2 (${AWARD_MODEL}: on/off + events + reputation DPOY, qualified pools ≥24 MPG / ≥50% of team games; user-approved 2026-11-18); positionless All-League as on the real ballot since 2023-24; U8 seeded Gaussian voter noise and mild fatigue (SECONDARY_USER_APPROVED)`;
export const SEASON_AWARD_MODEL_COEFFICIENTS = Object.freeze({ teamWinWeight:10, defensiveReboundWeight:0.25, defensiveRatingWeight:0.5, voterCount:100, noiseSd:0.035, twoWinFatigue:0.03, threeWinFatigue:0.06 });
const C = SEASON_AWARD_MODEL_COEFFICIENTS;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const seasonAwardRunId = (season: number) => `award-run:v2:${season}:${GAME_SEASON_AWARD_VOTING_V2}`;
/** GAME_COMPLETION_INSTANT_V1: end of the game civil date in ET, never historical source authority. */
export function gameCompletionInstant(date: string): string {
  const noon = extensionClock(date).evidenceAsOf;
  return `${addDays(date, 1)}T${noon.slice(11,13) === '16' ? '03' : '04'}:59:59.000Z`;
}
export const seasonAwardInstant = (processedDate: string) => extensionClock(addDays(processedDate, 1)).evidenceAsOf;
/** U8. Each of 100 modeled voters draws one Gaussian perturbation from an isolated player key.
 * Average score ballots; final integer micro-points make aggregation ordering irrelevant.
 * Raw performance remains visible separately. Negative scores keep their direction under fatigue.
 */
export function modeledBallotScore(seed: number, season: number, award: string, playerId: string, score: number, streak: number): number {
  const fatigue = streak >= 3 ? C.threeWinFatigue : streak >= 2 ? C.twoWinFatigue : 0;
  let total = 0;
  for (let voter = 0; voter < C.voterCount; voter++) {
    const rng = new Rng(deriveSeed(seed, 'season-award-vote-v1', season, award, voter, playerId));
    const z = Math.sqrt(-2 * Math.log(1 - rng.nextFloat())) * Math.cos(2 * Math.PI * rng.nextFloat());
    total += Math.round((score - Math.abs(score) * fatigue + Math.abs(score) * z * C.noiseSd) * 1000);
  }
  return total;
}
type Log = { player_id: string; team_id: string; game_id: string; date: string; seconds_played_ds: number; game_score: number; stl: number; blk: number; drb: number; on_court_opp_poss: number; on_court_pts_against: number };
type Outcome = { outcome: 'NOT_READY' | 'REPLAYED' | 'RECOGNIZED' | 'NOT_RECOGNIZED_PARTIAL_SEASON'; runId?: string };
export function finalizeSeasonAwardsInTransaction(save: SaveHandle, season: number, clock: { processedDate: string }): Outcome {
  if (!save.sqlite.inTransaction) throw new Error('Season awards require an outer write transaction');
  const runId = seasonAwardRunId(season);
  // Any earlier run for this season (V1 included) is final: its winners are never re-voted.
  const existing = save.sqlite.prepare('SELECT id FROM season_award_run WHERE season=? ORDER BY id LIMIT 1').get(season) as { id: string } | undefined;
  if (existing) return { outcome: 'REPLAYED', runId: existing.id };
  const cal = buildLeagueCalendar(season), date = clock.processedDate;
  if (date < cal.keyDates.regularSeasonEnd || save.sqlite.prepare("SELECT 1 FROM game WHERE season=? AND season_type='REGULAR_SEASON' AND status IN ('SCHEDULED','POSTPONED','IN_PROGRESS_LIVE') LIMIT 1").get(season)) return { outcome: 'NOT_READY' };
  const meta = save.sqlite.prepare('SELECT save_seed,created_at FROM save_meta').get() as { save_seed: number; created_at: string };
  const at = seasonAwardInstant(date), seedKey = JSON.stringify([meta.save_seed, 'season-award-vote-v1', season]);
  const logs = save.sqlite.prepare(`SELECT l.*, g.date FROM player_game_log l JOIN game g ON g.id=l.game_id WHERE g.season=? AND l.season=? AND g.season_type='REGULAR_SEASON' AND g.status='FINAL' ORDER BY l.player_id,g.date,g.id,l.team_id`).all(season, season) as Log[];
  const grouped = new Map<string, Log[]>();
  for (const row of logs) { const rows = grouped.get(row.player_id) ?? []; rows.push(row); grouped.set(row.player_id, rows); }
  const gameRows = save.sqlite.prepare("SELECT id,home_team_id,away_team_id,home_score,away_score FROM game WHERE season=? AND season_type='REGULAR_SEASON' AND status='FINAL' ORDER BY id").all(season) as { id:string; home_team_id: string; away_team_id: string; home_score: number; away_score: number }[];
  // Follow only complete effective chains. One query for all prior ballots, including revocations.
  const priorAwards = save.sqlite.prepare(`WITH RECURSIVE effective AS (
    SELECT a.* FROM player_accolade a JOIN cba_evidence e ON e.id=a.evidence_id WHERE a.supersedes_id IS NULL AND a.awarded_at<=? AND e.effective_at<=?
    UNION ALL SELECT a.* FROM player_accolade a JOIN effective p ON p.id=a.supersedes_id JOIN cba_evidence e ON e.id=a.evidence_id WHERE a.awarded_at<=? AND e.effective_at<=?
  ) SELECT * FROM effective a WHERE NOT EXISTS (SELECT 1 FROM effective n WHERE n.supersedes_id=a.id) ORDER BY player_id,season,type,id`).all(at,at,at,at) as {id:string; player_id:string;season:number;type:string;recognition:string;evidence_id:string}[];
  const previousCoverage = save.sqlite.prepare("SELECT * FROM cba_evidence WHERE kind='AWARD_HISTORY_COVERAGE' AND effective_at<=? ORDER BY subject_id,effective_at,rowid").all(at) as {id:string;subject_id:string;contract_id:string|null;season:number|null;status:string;payload:string|null}[];
  const coverageHeads = new Map(previousCoverage.filter(r=>r.contract_id===null && r.season===null).map(r=>[r.subject_id,r]));
  const population = save.sqlite.prepare(`SELECT DISTINCT p.person_id AS id FROM player p WHERE p.retired_season IS NULL AND (EXISTS (SELECT 1 FROM player_game_log l JOIN game g ON g.id=l.game_id WHERE l.player_id=p.person_id AND g.season=? AND g.season_type='REGULAR_SEASON') OR EXISTS (SELECT 1 FROM contract c JOIN contract_year y ON y.contract_id=c.id WHERE c.player_id=p.person_id AND y.season=?)) ORDER BY p.person_id`).all(season,season) as {id:string}[];
  const modelRows = awardModelRows(save, season, '9999-12-31');
  const modelCtx = awardModelContext(save, season, priorMipGameScores(save, season, date));
  const model = scoreAwardModel(modelRows.logs, modelRows.games, '9999-12-31', modelCtx);
  const modelScore = (award: 'MVP'|'DPOY') => new Map(model[award].filter(x => x.qualified).map(x => [x.playerId, x.score]));
  const mvpModel = modelScore('MVP'), dpoyModel = modelScore('DPOY');
  const digest = hash(JSON.stringify({ model: GAME_SEASON_AWARD_VOTING_V2, awardModel: AWARD_MODEL, seedKey, defense: [...modelCtx.defense].sort(), honors: [...modelCtx.honors].sort(), effectiveAt:at, createdAt:meta.created_at, logs, gameRows, priorAwards, previousCoverage, population }));
  const partial = meta.created_at.slice(0,10) > cal.keyDates.regularSeasonStart;
  return save.sqlite.transaction((): Outcome => {
    const pool: SeasonAwardPoolEntry[] = [], results: SeasonAwardResults = {}, coverageIds: string[] = [];
    {
      const teams = new Map<string, { wins: number; games: number }>();
      for (const g of gameRows) for (const [id, win] of [[g.home_team_id, g.home_score > g.away_score], [g.away_team_id, g.away_score > g.home_score]] as const) {
        const t = teams.get(id) ?? { wins: 0, games: 0 }; t.games++; t.wins += Number(win); teams.set(id,t);
      }
      const eligibility = new Map<string, AwardEligibilityResult>();
      const writeEvidence = <K extends 'AWARD_PARTICIPATION'|'AWARD_HISTORY_COVERAGE'>(id: string, kind: K, playerId: string, payload: CbaEvidencePayloads[K], supersedesId: string|null = null) => {
        const row = { id, kind, subjectId: playerId, contractId: null, season: kind === 'AWARD_PARTICIPATION' ? season : null, status: 'KNOWN' as const, payloadVersion: 1, payload, reason: null, sourceKind: 'SIMULATION' as const, sourceRef: runId, sourceDigest: digest, recordedAt: at, effectiveAt: at, supersedesId };
        checkExtensionEvidenceIdentityAndCoverage(save,row);
        save.db.insert(cbaEvidence).values(row).run();
      };
      for (const [playerId, rows] of grouped) {
        const minutes = new Map<string,number>();
        for (const l of rows) minutes.set(l.team_id,(minutes.get(l.team_id) ?? 0)+l.seconds_played_ds);
        const primaryTeamId = [...minutes].sort((a,b) => b[1]-a[1] || a[0].localeCompare(b[0]))[0]![0];
        const games = rows.map(l => ({ gameId:l.game_id, season, completedAt:gameCompletionInstant(l.date), seasonType:'REGULAR_SEASON' as const, playerMinutesDs:l.seconds_played_ds }));
        const fullGames = rows.filter(l => l.seconds_played_ds >= 12000).length, nearMissGames = rows.filter(l => l.seconds_played_ds >= 9000 && l.seconds_played_ds < 12000).length;
        const participationId = `award-participation:v1:${season}:${playerId}`;
        const participation = { playerId, season, completeThrough:at, regularSeasonComplete:true, games };
        const result = evaluateAwardEligibility({ playerId, season, asOf:at.replace('.000Z','Z'), participation:{status:'KNOWN',value:{...participation,completeThrough:at.replace('.000Z','Z'),games:games.map(g=>({...g,completedAt:g.completedAt.replace('.000Z','Z')}))},ref:participationId}, seasonEndingInjury:{status:'UNKNOWN',reason:'No simulation physician determination'}, adjudication:{status:'UNKNOWN',reason:'No simulation adjudication'} });
        eligibility.set(playerId,result);
        if (fullGames+Math.min(2,nearMissGames) >= 62) writeEvidence(participationId,'AWARD_PARTICIPATION',playerId,participation);


        // AWARD_MODEL_V2 scores; players outside an award's qualified pool are not on its ballot.
        const mvpScore = Math.round((mvpModel.get(playerId) ?? 0)*1000), dpoyScore = Math.round((dpoyModel.get(playerId) ?? 0)*1000);
        pool.push({playerId,primaryTeamId,loggedGames:rows.length,fullGames,nearMissGames,nearMissUsed:Math.min(2,nearMissGames),status:result.status,route:result.route,mvpScore,dpoyScore,tieKeys:result.eligible ? { MVP:hash(`${deriveSeed(meta.save_seed,'season-award-vote-v1',season,'MVP')}${playerId}`),DPOY:hash(`${deriveSeed(meta.save_seed,'season-award-vote-v1',season,'DPOY')}${playerId}`),ALL_NBA:hash(`${deriveSeed(meta.save_seed,'season-award-vote-v1',season,'ALL_NBA')}${playerId}`) } : null,participationEvidenceId: fullGames+Math.min(2,nearMissGames)>=62 ? participationId:null});
      }
      // R5: coverage for non-retired participants or contracted players, including zero-game players.
      for (const {id} of population) {
        const previous = coverageHeads.get(id);
        const coverageId = `award-coverage:v1:${season}:${id}`;
        const seasons: number[] = previous?.status === 'KNOWN' ? JSON.parse(previous.payload!).completeSeasons : [];
        // Unknown history stays unknown for other seasons; only this simulated season gains coverage.
        writeEvidence(coverageId,'AWARD_HISTORY_COVERAGE',id,{playerId:id,completeSeasons:[...new Set([...seasons,season])].sort((a,b)=>a-b)},previous?.id ?? null);
        coverageIds.push(coverageId);
      }
      const rank = (award: 'MVP'|'DPOY'|'ALL_NBA') => {
        const qualified = award==='DPOY' ? dpoyModel : mvpModel;
        const candidates = pool.filter(p => p.status==='ELIGIBLE' && qualified.has(p.playerId) && coverageIds.includes(`award-coverage:v1:${season}:${p.playerId}`));
        const scores = new Map(candidates.map(p => {
          const history = priorAwards.filter(a => a.player_id===p.playerId && (a.recognition==='OFFICIAL_FINAL'||a.recognition==='SIMULATED_FINAL'));
          let streak=0;
          for (let y=season-1; history.some(a=>a.season===y && (award==='ALL_NBA' ? a.type.startsWith('ALL_NBA_') : a.type===award)); y--) streak++;
          const score = modeledBallotScore(meta.save_seed,season,award,p.playerId,award==='DPOY'?p.dpoyScore:p.mvpScore,streak);
          (p.ballots ??= {})[award] = { scoreMicroPointSum:score, voterCount:100, priorWinStreak:streak, fatigueBasisPoints:streak>=3?600:streak>=2?300:0 };
          return [p.playerId,score];
        }));
        return candidates.sort((a,b)=>scores.get(b.playerId)!-scores.get(a.playerId)! || a.tieKeys![award].localeCompare(b.tieKeys![award]));
      };
      const mvp = rank('MVP'), dpoy = rank('DPOY'), allNba = rank('ALL_NBA');
      for (const [type,winners] of [['MVP',mvp.slice(0,1)],['DPOY',dpoy.slice(0,1)],['ALL_NBA_1',allNba.slice(0,5)],['ALL_NBA_2',allNba.slice(5,10)],['ALL_NBA_3',allNba.slice(10,15)]] as const) {
        const ids: string[]=[];
        for (const winner of winners) {
          const id = `award:v1:${season}:${type}:${winner.playerId}`; ids.push(id);
          save.db.insert(playerAccolade).values({id,playerId:winner.playerId,season,type,awardedAt:at,recognition:'SIMULATED_FINAL',evidenceId:`award-coverage:v1:${season}:${winner.playerId}`,eligibility:{kind:'EVALUATED',result:{...eligibility.get(winner.playerId)!,violations:eligibility.get(winner.playerId)!.violations.map(v=>({...v}))}},supersedesId:null}).run();
        }
        results[type]={playerIds:winners.map(w=>w.playerId),accoladeIds:ids,skipped:pool.filter(p=>p.status!=='ELIGIBLE').map(p=>({playerId:p.playerId,reason:p.status}))};
      }
    }
    save.db.insert(seasonAwardRun).values({id:runId,season,modelVersion:GAME_SEASON_AWARD_VOTING_V2,label:partial?`${SEASON_AWARD_VOTING_LABEL}; ${PARTIAL_FIRST_SEASON_AWARDS_LABEL}`:SEASON_AWARD_VOTING_LABEL,seedKey,inputDigest:digest,status:'RECOGNIZED',effectiveAt:at,pool,results,coverageEvidenceIds:coverageIds}).run();
    awardSeasonTeams(save, season);
    return { outcome:'RECOGNIZED',runId };
  })();
}
/** Isolate an award write failure without committing a partial run or poisoning the enclosing day.
 * Transaction-wide rollback/IO errors must escape: the day writer can no longer safely continue. */
export function runSeasonAwardsDayBoundaryInTransaction(save: SaveHandle, ctx: {season:number;date:string}): Outcome {
  if (!save.sqlite.inTransaction) throw new Error('Season award boundary requires an outer write transaction');
  try {
    const out = finalizeSeasonAwardsInTransaction(save,ctx.season,{processedDate:ctx.date});
    if (out.outcome === 'RECOGNIZED' || out.outcome === 'NOT_RECOGNIZED_PARTIAL_SEASON') awardSeasonExtras(save, ctx.season);
    return out;
  }
  catch (error) { if (!save.sqlite.inTransaction) throw error; return {outcome:'NOT_READY'}; }
}
