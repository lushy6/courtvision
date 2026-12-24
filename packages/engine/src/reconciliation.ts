import type { BoxStats, GameResult, LineupStint, PlayEvent } from './gameTypes.js';

export interface ReconciledBox {
  teamLogs: Record<string, BoxStats>;
  playerLogs: Record<string, BoxStats & { courtTimeDs: number }>;
  periodScores: { period: number; home: number; away: number }[];
  finalScore: { home: number; away: number };
  stints: LineupStint[];
}

export function createEmptyBoxStats(): BoxStats {
  return {
    pts: 0,
    fgm: 0,
    fga: 0,
    fg3m: 0,
    fg3a: 0,
    ftm: 0,
    fta: 0,
    orb: 0,
    drb: 0,
    ast: 0,
    stl: 0,
    blk: 0,
    tov: 0,
    pf: 0,
  };
}

/**
 * Reconciles every box score figure, period scores, final score, substitutions, stints,
 * and individual playing time purely by observing the PlayEvent stream.
 */
export function reconcileGameFromEvents(result: GameResult): ReconciledBox {
  const events = result.events;
  if (!events) {
    throw new Error('Cannot reconcile game without events (full sink required)');
  }
  const homeTeamId = result.homeTeamId;
  const awayTeamId = result.awayTeamId;

  const teamLogs: Record<string, BoxStats> = {
    [homeTeamId]: createEmptyBoxStats(),
    [awayTeamId]: createEmptyBoxStats(),
  };

  const playerLogs: Record<string, BoxStats & { courtTimeDs: number }> = {};
  for (const p of result.playerLogs) {
    playerLogs[p.playerId] = { ...createEmptyBoxStats(), courtTimeDs: 0 };
  }

  const periodScores: { period: number; home: number; away: number }[] = [];
  const periodMap = new Map<number, { home: number; away: number }>();
  for (let p = 1; p <= result.periods; p++) {
    periodMap.set(p, { home: 0, away: 0 });
  }

  const reconstructedStints: LineupStint[] = [];
  const teamState: Record<
    string,
    { court: string[]; stint: LineupStint | null }
  > = {
    [homeTeamId]: { court: [], stint: null },
    [awayTeamId]: { court: [], stint: null },
  };

  for (const e of events) {
    if (e.type === 'PERIOD_START') {
      const homeLineup = e.lineupHome ?? e.lineup ?? [];
      const awayLineup = e.lineupAway ?? [];
      teamState[homeTeamId]!.court = [...homeLineup];
      teamState[awayTeamId]!.court = [...awayLineup];

      for (const tid of [homeTeamId, awayTeamId]) {
        teamState[tid]!.stint = {
          teamId: tid,
          period: e.period,
          startClockDs: e.clockDs,
          endClockDs: e.clockDs,
          playerIds: [...teamState[tid]!.court],
          pointsFor: 0,
          pointsAgainst: 0,
        };
      }
    } else if (e.type === 'SUBSTITUTION') {
      const ts = teamState[e.teamId]!;
      if (ts.stint) {
        ts.stint.endClockDs = e.clockDs;
        if (ts.stint.startClockDs !== e.clockDs || ts.stint.pointsFor || ts.stint.pointsAgainst) {
          reconstructedStints.push(ts.stint);
        }
      }
      if (e.lineup) {
        ts.court = [...e.lineup];
      } else if (e.subInId && e.subOutId) {
        ts.court = ts.court.map(id => id === e.subOutId ? e.subInId! : id);
      }
      ts.stint = {
        teamId: e.teamId,
        period: e.period,
        startClockDs: e.clockDs,
        endClockDs: e.clockDs,
        playerIds: [...ts.court],
        pointsFor: 0,
        pointsAgainst: 0,
      };
    } else if (e.type === 'PERIOD_END') {
      for (const tid of [homeTeamId, awayTeamId]) {
        const ts = teamState[tid]!;
        if (ts.stint) {
          ts.stint.endClockDs = 0;
          if (ts.stint.startClockDs !== 0 || ts.stint.pointsFor || ts.stint.pointsAgainst) {
            reconstructedStints.push(ts.stint);
          }
        }
        ts.stint = null;
      }
    }

    if (e.type === 'SHOT') {
      const t = teamLogs[e.teamId]!;
      const p = e.playerId ? playerLogs[e.playerId] : undefined;
      t.fga++;
      if (p) p.fga++;

      if (e.made) {
        t.fgm++;
        if (p) p.fgm++;
      }
      if (e.zone === 'THREE') {
        t.fg3a++;
        if (p) p.fg3a++;
        if (e.made) {
          t.fg3m++;
          if (p) p.fg3m++;
        }
      }
      t.pts += e.points;
      if (p) p.pts += e.points;

      if (e.assisterId) {
        t.ast++;
        const passer = playerLogs[e.assisterId];
        if (passer) passer.ast++;
      }
      if (e.blocked && e.blockerId) {
        const defTeamId = e.teamId === homeTeamId ? awayTeamId : homeTeamId;
        teamLogs[defTeamId]!.blk++;
        const blocker = playerLogs[e.blockerId];
        if (blocker) blocker.blk++;
      }
    } else if (e.type === 'FREE_THROW') {
      const t = teamLogs[e.teamId]!;
      const p = e.playerId ? playerLogs[e.playerId] : undefined;
      t.fta++;
      if (p) p.fta++;

      if (e.made) {
        t.ftm++;
        if (p) p.ftm++;
      }
      t.pts += e.points;
      if (p) p.pts += e.points;
    } else if (e.type === 'REBOUND') {
      const t = teamLogs[e.teamId]!;
      const p = e.playerId ? playerLogs[e.playerId] : undefined;
      if (e.reboundType === 'OFFENSIVE') {
        t.orb++;
        if (p) p.orb++;
      } else {
        t.drb++;
        if (p) p.drb++;
      }
    } else if (e.type === 'TURNOVER') {
      const t = teamLogs[e.teamId]!;
      const p = e.playerId ? playerLogs[e.playerId] : undefined;
      t.tov++;
      if (p) p.tov++;

      if (e.stolen && e.stealerId) {
        const defTeamId = e.teamId === homeTeamId ? awayTeamId : homeTeamId;
        teamLogs[defTeamId]!.stl++;
        const stealer = playerLogs[e.stealerId];
        if (stealer) stealer.stl++;
      }
    } else if (e.type === 'FOUL') {
      const t = teamLogs[e.teamId]!;
      const p = e.playerId ? playerLogs[e.playerId] : undefined;
      t.pf++;
      if (p) p.pf++;
    }

    if (e.points > 0) {
      const offTid = e.teamId;
      const defTid = e.teamId === homeTeamId ? awayTeamId : homeTeamId;
      const curPeriod = periodMap.get(e.period);
      if (curPeriod) {
        if (e.teamId === homeTeamId) curPeriod.home += e.points;
        else curPeriod.away += e.points;
      }
      if (teamState[offTid]?.stint) teamState[offTid]!.stint!.pointsFor += e.points;
      if (teamState[defTid]?.stint) teamState[defTid]!.stint!.pointsAgainst += e.points;
    }
  }

  for (let p = 1; p <= result.periods; p++) {
    const scores = periodMap.get(p) ?? { home: 0, away: 0 };
    periodScores.push({ period: p, home: scores.home, away: scores.away });
  }

  for (const p of result.playerLogs) {
    const pStints = reconstructedStints.filter(s => s.playerIds.includes(p.playerId) && s.teamId === p.teamId);
    playerLogs[p.playerId]!.courtTimeDs = pStints.reduce((sum, s) => sum + (s.startClockDs - s.endClockDs), 0);
  }

  return {
    teamLogs,
    playerLogs,
    periodScores,
    finalScore: {
      home: teamLogs[homeTeamId]!.pts,
      away: teamLogs[awayTeamId]!.pts,
    },
    stints: reconstructedStints,
  };
}
