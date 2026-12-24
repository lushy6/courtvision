import { createHash } from 'node:crypto';
import { award, game, person, playoffSeries, saveMeta, team, type SaveHandle } from '@nba/schema';
import { and, asc, eq } from 'drizzle-orm';

export const CONFERENCE_MVP_MODEL = 'GAME_CONFERENCE_MVP_V1';
export const CONFERENCE_MVP_LABELS = { ECF_MVP: 'East Finals Trophy — Eastern Conference Finals MVP', WCF_MVP: 'West Finals Trophy — Western Conference Finals MVP' } as const;
type Type = keyof typeof CONFERENCE_MVP_LABELS;
interface Candidate { playerId: string; gameScore: number; points: number; appearances: number; tieKey: string }
export interface ConferenceMvpVote {
  model: typeof CONFERENCE_MVP_MODEL; season: number; seriesId: string; conference: 'EAST' | 'WEST';
  teamId: string; playerId: string; completedOn: string; gameIds: string[]; candidates: Candidate[];
}
interface Votes { version: 1; votes: Record<string, ConferenceMvpVote> }
export function conferenceMvpVote(save: SaveHandle, seriesId: string): ConferenceMvpVote | undefined {
  const state = save.db.select().from(saveMeta).get()?.settings.conferenceMvpVotes as Votes | undefined;
  const vote = state?.version === 1 ? state.votes?.[seriesId] : undefined;
  return vote?.model === CONFERENCE_MVP_MODEL && vote.seriesId === seriesId && Array.isArray(vote.gameIds) && Array.isArray(vote.candidates) ? vote : undefined;
}

/** GAME performance ballot: winning-team players with scored active appearances in this series only.
 * Every final game must have winning-team Game Score coverage; any unknown active line blocks selection.
 * Rank total Game Score, then points, then a SHA-256 tie key from save seed/season/series/player, then id.
 * Saved clinch, scored results and conference membership are required. No regular-season/playoff fallback.
 * Immutable evidence and award commit together; the existing receipt wins over later stat/seed changes. */
export function awardConferenceMvp(save: SaveHandle, s: number, input: { id: string; conference: string | null; winnerTeamId: string | null }): { playerId: string; type: Type } | null {
  if (s < 2021 || !['EAST','WEST'].includes(input.conference ?? '')) return null;
  return save.sqlite.transaction(() => {
    const ser = save.db.select().from(playoffSeries).where(eq(playoffSeries.id,input.id)).get();
    if (!ser || ser.season !== s || ser.round !== 'CONF_FINALS' || ser.conference !== input.conference || !ser.winnerTeamId || ser.winnerTeamId !== input.winnerTeamId) return null;
    if (!Number.isSafeInteger(ser.bestOf) || ser.bestOf < 1 || ser.bestOf > 7 || ser.bestOf % 2 !== 1) return null;
    const need = Math.floor(ser.bestOf / 2) + 1;
    const winner = ser.highWins === need && ser.lowWins < need ? ser.highSeedTeamId : ser.lowWins === need && ser.highWins < need ? ser.lowSeedTeamId : null;
    if (!winner || winner !== ser.winnerTeamId) return null;
    const teams = save.db.select().from(team).all().filter(t => t.id === ser.highSeedTeamId || t.id === ser.lowSeedTeamId);
    if (teams.length !== 2 || teams.some(t => t.conference !== ser.conference)) return null;
    const finals = save.db.select().from(game).where(and(eq(game.seriesId,ser.id),eq(game.season,s),eq(game.status,'FINAL'))).orderBy(asc(game.date),asc(game.id)).all();
    if (!finals.length || finals.length !== ser.highWins + ser.lowWins) return null;
    let high = 0, low = 0;
    for (const g of finals) {
      if (g.seasonType !== 'PLAYOFFS' || !g.isPlayoffs || g.homeScore === null || g.awayScore === null || g.homeScore === g.awayScore
        || ![ser.highSeedTeamId,ser.lowSeedTeamId].includes(g.homeTeamId) || ![ser.highSeedTeamId,ser.lowSeedTeamId].includes(g.awayTeamId) || g.homeTeamId === g.awayTeamId) return null;
      if ((g.homeScore > g.awayScore ? g.homeTeamId : g.awayTeamId) === ser.highSeedTeamId) high++; else low++;
    }
    if (high !== ser.highWins || low !== ser.lowWins) return null;
    const type: Type = ser.conference === 'EAST' ? 'ECF_MVP' : 'WCF_MVP', id = `series-mvp:${ser.id}`;
    const existing = save.db.select().from(award).where(eq(award.id,id)).get();
    if (existing) return existing.season === s && existing.type === type && existing.teamId === winner ? { playerId:existing.personId,type } : null;
    const meta = save.db.select().from(saveMeta).get()!;
    const state = meta.settings.conferenceMvpVotes as Votes | undefined;
    // A missing award cannot authorize rerolling its orphan receipt, nor downgrading an unknown namespace.
    if (state !== undefined && (!state || state.version !== 1 || !state.votes || typeof state.votes !== 'object'
      || Array.isArray(state.votes) || Object.hasOwn(state.votes,ser.id))) return null;
    const lines = save.sqlite.prepare(`SELECT l.player_id AS playerId,l.game_id AS gameId,l.opponent_id AS opponent,l.seconds_played_ds AS seconds,l.game_score AS gs,l.pts
      FROM player_game_log l JOIN game g ON g.id=l.game_id WHERE g.series_id=? AND g.status='FINAL' AND l.team_id=? AND l.season=? ORDER BY g.date,g.id,l.player_id`)
      .all(ser.id,winner,s) as { playerId:string;gameId:string;opponent:string;seconds:number;gs:number|null;pts:number }[];
    const gameIds = finals.map(g=>g.id), covered = new Set<string>(), byPlayer = new Map<string,Candidate>();
    for (const line of lines) {
      if (!Number.isSafeInteger(line.seconds) || line.seconds < 0) return null;
      if (line.seconds === 0) continue;
      if (!gameIds.includes(line.gameId) || line.opponent !== (winner === ser.highSeedTeamId ? ser.lowSeedTeamId : ser.highSeedTeamId)
        || line.gs === null || !Number.isFinite(line.gs) || !Number.isSafeInteger(line.pts) || line.pts < 0) return null;
      covered.add(line.gameId);
      const c = byPlayer.get(line.playerId) ?? { playerId:line.playerId,gameScore:0,points:0,appearances:0,
        tieKey:createHash('sha256').update(`${meta.saveSeed}:${s}:${ser.id}:${line.playerId}`).digest('hex') };
      c.gameScore += line.gs; c.points += line.pts; c.appearances++;
      if (!Number.isSafeInteger(Math.round(c.gameScore*1e6)) || !Number.isSafeInteger(c.points)) return null;
      byPlayer.set(c.playerId,c);
    }
    if (covered.size !== gameIds.length) return null;
    const candidates = [...byPlayer.values()].map(c=>({...c,gameScore:Math.round(c.gameScore*1e6)/1e6}))
      .sort((a,b)=>b.gameScore-a.gameScore || b.points-a.points || a.tieKey.localeCompare(b.tieKey) || a.playerId.localeCompare(b.playerId));
    const selected = candidates[0]; if (!selected) return null;
    const vote: ConferenceMvpVote = { model:CONFERENCE_MVP_MODEL,season:s,seriesId:ser.id,conference:ser.conference as 'EAST'|'WEST',teamId:winner,
      playerId:selected.playerId,completedOn:finals.at(-1)!.date,gameIds,candidates };
    save.db.insert(award).values({id,season:s,type,personId:selected.playerId,teamId:winner,rank:1}).run();
    save.db.update(saveMeta).set({settings:{...meta.settings,conferenceMvpVotes:{version:1,votes:{...state?.votes,[ser.id]:vote}}}}).run();
    return {playerId:selected.playerId,type};
  })();
}

/** Read-only result card; legacy stored awards retain their unknown selection provenance. */
export function conferenceMvpResult(save: SaveHandle, seriesId: string) {
  const row = save.db.select().from(award).where(eq(award.id,`series-mvp:${seriesId}`)).get();
  if (!row || (row.type !== 'ECF_MVP' && row.type !== 'WCF_MVP')) return undefined;
  const ser = save.db.select().from(playoffSeries).where(eq(playoffSeries.id,seriesId)).get();
  if (!ser || ser.round !== 'CONF_FINALS' || !ser.winnerTeamId || row.teamId !== ser.winnerTeamId || row.season !== ser.season
    || (ser.conference !== 'EAST' && ser.conference !== 'WEST') || row.type !== (ser.conference === 'EAST' ? 'ECF_MVP' : 'WCF_MVP')) return undefined;
  const p = save.db.select().from(person).where(eq(person.id,row.personId)).get(), vote = conferenceMvpVote(save,seriesId);
  return {type:row.type,playerId:row.personId,name:p ? `${p.firstName} ${p.lastName}` : row.personId,label:CONFERENCE_MVP_LABELS[row.type],
    model:vote?.playerId===row.personId && vote.season===row.season && vote.teamId===row.teamId ? vote.model : null};
}
