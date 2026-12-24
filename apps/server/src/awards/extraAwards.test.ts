import { afterEach, describe, expect, it } from 'vitest';
import { playoffSeries, type SaveHandle } from '@nba/schema';
import { addLogs, awardSave, BASE, full, S } from './awardTestFixture.js';
import { awardSeasonExtras, clutchPointsByPlayer } from './extraAwards.js';
import { awardSeriesMvp, seriesMvpType } from './seriesMvp.js';

let s: SaveHandle | undefined;
afterEach(() => { s?.close(); s = undefined; });
const winners = (h: SaveHandle) => Object.fromEntries((h.sqlite.prepare('SELECT type, person_id AS p FROM award ORDER BY type').all() as { type: string; p: string }[]).map(r => [r.type, r.p]));

describe('season extra awards (SEASON_EXTRA_AWARDS_V1)', () => {
  it('awards ROY, SMOY and CLUTCH from simulated logs, skips MIP without a prior season, and is idempotent', () => {
    s = awardSave();
    addLogs(s, 'vet', 'T00', full(70), { ...BASE, pts: 30, fgm: 12 });
    addLogs(s, 'rook', 'T01', full(70), { ...BASE, pts: 18, fgm: 7 });
    addLogs(s, 'bench', 'T02', full(70), { ...BASE, pts: 16, fgm: 6 }, 1, (t, i) => `b${i}`);
    addLogs(s, 'short', 'T03', full(20), { ...BASE, pts: 40, fgm: 15 }, 1, (t, i) => `b${i}`);
    s.sqlite.prepare("UPDATE player SET yos=0 WHERE person_id='rook'").run();
    s.sqlite.prepare("UPDATE player_game_log SET started=0 WHERE player_id='bench'").run();
    s.sqlite.prepare(`UPDATE player_game_log SET clutch_garbage='{"clutchPts":3}' WHERE player_id='rook'`).run();
    expect(awardSeasonExtras(s, S)).toEqual(['ROY', 'SMOY', 'CLUTCH']);
    expect(winners(s)).toEqual({ CLUTCH: 'rook', ROY: 'rook', SMOY: 'bench' });
    expect(awardSeasonExtras(s, S)).toEqual(['ROY', 'SMOY', 'CLUTCH']);
    expect((s.sqlite.prepare('SELECT COUNT(*) AS n FROM award').get() as { n: number }).n).toBe(3);
  });
  it('counts only made late shots in games decided by five or fewer', () => {
    const shots = [{ period: 4, clockDs: 2000, playerId: 'a', points: 3, made: true }, { period: 4, clockDs: 2000, playerId: 'a', points: 2, made: false },
      { period: 3, clockDs: 100, playerId: 'b', points: 2, made: true }, { period: 5, clockDs: 3000, playerId: 'b', points: 2, made: true }];
    expect([...clutchPointsByPlayer(shots, -4)]).toEqual([['a', 3], ['b', 2]]);
    expect(clutchPointsByPlayer(shots, 6).size).toBe(0);
  });
});

describe('series MVPs (SERIES_MVP_V1)', () => {
  it('maps rounds to trophies and picks the winner with the most series Game Score', () => {
    expect([seriesMvpType('FINALS', null), seriesMvpType('CONF_FINALS', 'EAST'), seriesMvpType('CONF_FINALS', 'WEST'), seriesMvpType('R2', 'EAST')]).toEqual(['FINALS_MVP', 'ECF_MVP', 'WCF_MVP', null]);
    s = awardSave();
    s.sqlite.prepare("UPDATE game SET series_id='2026-CONF_FINALS-E',season_type='PLAYOFFS',is_playoffs=1 WHERE id IN ('a1','a2')").run();
    s.db.insert(playoffSeries).values({ id:'2026-CONF_FINALS-E',season:S,round:'CONF_FINALS',conference:'EAST',highSeedTeamId:'T00',lowSeedTeamId:'T01',highSeed:1,lowSeed:2,
      bestOf:3,format:'2-2-1-1-1',gameIds:['a1','a2'],highWins:2,lowWins:0,winnerTeamId:'T00' }).run();
    addLogs(s, 'star', 'T00', full(2), { ...BASE, pts: 35, fgm: 13 });
    addLogs(s, 'role', 'T00', full(2), { ...BASE, pts: 12, fgm: 5 });
    addLogs(s, 'loser', 'T01', full(2), { ...BASE, pts: 50, fgm: 20 });
    expect(awardSeriesMvp(s, S, { id: '2026-CONF_FINALS-E', round: 'CONF_FINALS', conference: 'EAST', winnerTeamId: 'T00' })).toEqual({ playerId: 'star', type: 'ECF_MVP' });
    expect(winners(s)).toEqual({ ECF_MVP: 'star' });
  });
});
