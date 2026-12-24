import { afterEach, describe, expect, it } from 'vitest';
import { award, openSaveDb, playoffSeries, saveMeta, type SaveHandle } from '@nba/schema';
import { addLogs, awardSave, BASE, full, S } from './awardTestFixture.js';
import { awardSeriesMvp } from './seriesMvp.js';
import { historyArchiveView } from '../history/archive.js';
import { playoffsView } from '../season/postseason.js';

const saves: SaveHandle[] = [];
afterEach(() => { for (const s of saves.splice(0)) if (s.sqlite.open) s.close(); });
function setup(conference: 'EAST' | 'WEST' = 'EAST', s = awardSave()) {
  if (!saves.includes(s)) saves.push(s);
  const east = conference === 'EAST', id = `${S}-CONF_FINALS-${east ? 'E' : 'W'}1`, winner = east ? 'T00' : 'T02', loser = east ? 'T01' : 'T03', prefix = east ? 'a' : 'b';
  s.sqlite.prepare('UPDATE team SET conference=? WHERE id IN (?,?)').run(conference,winner,loser);
  s.sqlite.prepare("UPDATE game SET series_id=?,season_type='PLAYOFFS',is_playoffs=1,home_score=CASE WHEN home_team_id=? THEN 110 ELSE 100 END,away_score=CASE WHEN away_team_id=? THEN 110 ELSE 100 END WHERE id IN (?,?)").run(id,winner,winner,`${prefix}1`,`${prefix}2`);
  s.db.insert(playoffSeries).values({ id, season: S, round: 'CONF_FINALS', conference, highSeedTeamId: winner, lowSeedTeamId: loser,
    highSeed: 1, lowSeed: 2, bestOf: 3, format: '2-2-1-1-1', gameIds: [`${prefix}1`,`${prefix}2`], highWins: 2, lowWins: 0, winnerTeamId: winner }).run();
  addLogs(s, `${conference}-star`, winner, full(2), { ...BASE, pts: 35, fgm: 13 });
  addLogs(s, `${conference}-role`, winner, full(2), { ...BASE, pts: 12, fgm: 5 });
  addLogs(s, `${conference}-loser`, loser, full(2), { ...BASE, pts: 60, fgm: 25 });
  return { s, series: { id, round: 'CONF_FINALS', conference, winnerTeamId: winner } };
}
const votes = (s: SaveHandle) => s.db.select().from(saveMeta).get()!.settings.conferenceMvpVotes as { version: number; votes: Record<string, any> } | undefined;
const snapshot = (s: SaveHandle) => ({ awards: s.db.select().from(award).all(), meta: s.db.select().from(saveMeta).all() });
describe('recorded conference MVP evidence', () => {
  it('waits for the saved clinch rather than trusting a caller-provided winner', () => {
    const { s, series } = setup();
    s.sqlite.prepare('UPDATE playoff_series SET winner_team_id=NULL,high_wins=1 WHERE id=?').run(series.id);
    const before = snapshot(s);
    expect(awardSeriesMvp(s,S,series)).toBeNull(); expect(snapshot(s)).toEqual(before);
  });
  it('saves independent East/West ballots, winning-team attribution and archive/result evidence once', () => {
    const east = setup(), west = setup('WEST',east.s), s = east.s;
    expect(awardSeriesMvp(s,S,east.series)).toEqual({playerId:'EAST-star',type:'ECF_MVP'});
    expect(awardSeriesMvp(s,S,west.series)).toEqual({playerId:'WEST-star',type:'WCF_MVP'});
    const evidence = votes(s)!;
    expect(evidence.version).toBe(1);
    expect(Object.keys(evidence.votes).sort()).toEqual([east.series.id,west.series.id].sort());
    expect(evidence.votes[east.series.id]).toMatchObject({season:S,conference:'EAST',teamId:'T00',playerId:'EAST-star',gameIds:['a1','a2'],model:'GAME_CONFERENCE_MVP_V1'});
    expect(evidence.votes[east.series.id].candidates).toHaveLength(2);
    const archive = historyArchiveView(s,S);
    expect(archive.awards.find(a=>a.type==='ECF_MVP')?.winners).toEqual([expect.objectContaining({playerId:'EAST-star',provenance:'SIMULATED',source:'GAME_CONFERENCE_MVP_V1'})]);
    const bracket = playoffsView(s);
    expect(bracket.series.find(r=>r.id===east.series.id)?.mvp).toMatchObject({playerId:'EAST-star',type:'ECF_MVP'});
    expect(s.db.select().from(award).all().some(a=>a.type==='FINALS_MVP')).toBe(false);
  });
  it('does not substitute partial series, regular-season or whole-playoff evidence', () => {
    const { s, series } = setup();
    s.sqlite.prepare("DELETE FROM player_game_log WHERE game_id='a2' AND team_id='T00'").run();
    addLogs(s,'unrelated-star','T00',full(1),{...BASE,pts:99,fgm:40},3);
    expect(awardSeriesMvp(s,S,series)).toBeNull(); expect(votes(s)).toBeUndefined();
    s.sqlite.prepare("UPDATE game SET season_type='REGULAR_SEASON' WHERE id='a1'").run();
    expect(awardSeriesMvp(s,S,series)).toBeNull();
  });
  it('retains the original ballot and winner through changed logs, seed, replay, reopen and restore', () => {
    const { s, series } = setup(); awardSeriesMvp(s,S,series);
    const original = votes(s), image = s.sqlite.serialize();
    s.sqlite.prepare("UPDATE player_game_log SET game_score=1000,pts=200 WHERE player_id='EAST-role'").run();
    s.sqlite.prepare('UPDATE save_meta SET save_seed=999').run();
    expect(awardSeriesMvp(s,S,series)).toEqual({playerId:'EAST-star',type:'ECF_MVP'}); expect(votes(s)).toEqual(original);
    for (let i=0;i<2;i++) { const reopened=openSaveDb(image);saves.push(reopened);const before=snapshot(reopened);
      expect(awardSeriesMvp(reopened,S,series)).toEqual({playerId:'EAST-star',type:'ECF_MVP'}); expect(snapshot(reopened)).toEqual(before); }
  });
  it('rolls award and ballot back together when evidence persistence fails', () => {
    const { s, series } = setup(), before=snapshot(s);
    s.sqlite.exec("CREATE TRIGGER fail_conference_vote BEFORE UPDATE ON save_meta WHEN json_extract(NEW.settings,'$.conferenceMvpVotes') IS NOT NULL BEGIN SELECT RAISE(ABORT,'conference ballot rollback'); END");
    expect(()=>awardSeriesMvp(s,S,series)).toThrow('conference ballot rollback'); expect(snapshot(s)).toEqual(before);
    s.sqlite.exec('DROP TRIGGER fail_conference_vote'); expect(awardSeriesMvp(s,S,series)?.playerId).toBe('EAST-star');
  });
  it('stores seeded tie keys for an otherwise equal performance ballot', () => {
    const {s,series}=setup();
    s.sqlite.prepare("UPDATE player_game_log SET game_score=30,pts=35 WHERE team_id='T00'").run();
    const selected=awardSeriesMvp(s,S,series)!,vote=votes(s)!.votes[series.id];
    expect(vote.candidates[0].gameScore).toBe(vote.candidates[1].gameScore);
    expect(vote.candidates[0].tieKey).toBe([...vote.candidates.map((c:{tieKey:string})=>c.tieKey)].sort()[0]);
    expect(vote.playerId).toBe(selected.playerId);
  });
  it('keeps the existing League Finals MVP selection path separate', () => {
    const {s}=setup();
    s.sqlite.prepare("UPDATE game SET series_id='nba-finals' WHERE id IN ('a1','a2')").run();
    expect(awardSeriesMvp(s,S,{id:'nba-finals',round:'FINALS',conference:null,winnerTeamId:'T00'})).toEqual({playerId:'EAST-star',type:'FINALS_MVP'});
    expect(votes(s)).toBeUndefined();
  });
  it('rejects malformed even-length series terms rather than inventing a clinch',()=>{
    const {s,series}=setup();s.sqlite.prepare('UPDATE playoff_series SET best_of=2 WHERE id=?').run(series.id);
    const before=snapshot(s);expect(awardSeriesMvp(s,S,series)).toBeNull();expect(snapshot(s)).toEqual(before);
  });
  it.each([1,2])('never rerolls an orphan ballot or downgrades its version (%s)',version=>{
    const {s,series}=setup();awardSeriesMvp(s,S,series);
    s.sqlite.prepare('DELETE FROM award').run();
    s.sqlite.prepare("UPDATE save_meta SET settings=json_set(settings,'$.conferenceMvpVotes.version',?)").run(version);
    s.sqlite.prepare("UPDATE player_game_log SET game_score=1000,pts=200 WHERE player_id='EAST-role'").run();
    const before=snapshot(s);expect(awardSeriesMvp(s,S,series)).toBeNull();expect(snapshot(s)).toEqual(before);
  });
});
