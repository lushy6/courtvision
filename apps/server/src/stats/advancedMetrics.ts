/**
 * Advanced Basketball Metrics Calculator.
 *
 * Implements:
 * - TS% (True Shooting Percentage)
 * - eFG% (Effective Field Goal Percentage)
 * - USG% (Usage Percentage - Basketball-Reference / Dean Oliver)
 * - Dean Oliver Individual ORtg & DRtg (Basketball on Paper / Basketball-Reference)
 * - Standard Rate Statistics (AST%, ORB%, DRB%, TRB%, STL%, BLK%, TOV%)
 * - Win Shares (OWS, DWS, WS, WS/48)
 * - On-Court Possession Ratings
 */

export interface BoxCountingStats {
  pts: number;
  fgm: number;
  fga: number;
  fg3m: number;
  fg3a: number;
  ftm: number;
  fta: number;
  orb: number;
  drb: number;
  ast: number;
  stl: number;
  blk: number;
  tov: number;
  pf: number;
}

export interface AdvancedRateStats {
  tsPct: number | null;
  efgPct: number | null;
  usgPct: number | null;
  astPct: number | null;
  orbPct: number | null;
  drbPct: number | null;
  trbPct: number | null;
  stlPct: number | null;
  blkPct: number | null;
  tovPct: number | null;
}

export interface OliverRatingsResult {
  ortg: number | null;
  drtg: number | null;
  pointsProduced: number | null;
  individualPossessions: number | null;
  stopPct: number | null;
}

export interface WinSharesResult {
  ows: number | null;
  dws: number | null;
  ws: number | null;
  ws48: number | null;
}

function safeDiv(num: number, den: number): number | null {
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return null;
  const res = num / den;
  return Number.isFinite(res) ? res : null;
}

/**
 * True Shooting Percentage:
 * TS% = PTS / (2 * (FGA + 0.44 * FTA))
 */
export function computeTsPct(pts: number, fga: number, fta: number): number | null {
  const attempts = fga + 0.44 * fta;
  return safeDiv(pts, 2 * attempts);
}

/**
 * Effective Field Goal Percentage:
 * eFG% = (FGM + 0.5 * FG3M) / FGA
 */
export function computeEfgPct(fgm: number, fg3m: number, fga: number): number | null {
  return safeDiv(fgm + 0.5 * fg3m, fga);
}

/**
 * Usage Percentage (Dean Oliver / Basketball-Reference):
 * USG% = 100 * ((FGA + 0.44 * FTA + TOV) * (Tm_MP / 5)) / (MP * (Tm_FGA + 0.44 * Tm_FTA + Tm_TOV))
 */
export function computeUsgPct(
  player: BoxCountingStats,
  team: BoxCountingStats,
  playerMinutes: number,
  teamTotalMinutes: number,
): number | null {
  if (playerMinutes <= 0 || teamTotalMinutes <= 0) return null;
  const playerAttempts = player.fga + 0.44 * player.fta + player.tov;
  const teamAttempts = team.fga + 0.44 * team.fta + team.tov;
  const teamGameMinutes = teamTotalMinutes / 5;

  const raw = safeDiv(
    playerAttempts * teamGameMinutes,
    playerMinutes * teamAttempts,
  );
  return raw !== null ? raw * 100 : null;
}

/**
 * Standard Rate Percentages (Basketball-Reference):
 */
export function computeRatePercentages(
  player: BoxCountingStats,
  team: BoxCountingStats,
  opp: BoxCountingStats,
  playerMinutes: number,
  teamTotalMinutes: number,
  teamPossessions: number,
  oppPossessions: number,
): AdvancedRateStats {
  const tsPct = computeTsPct(player.pts, player.fga, player.fta);
  const efgPct = computeEfgPct(player.fgm, player.fg3m, player.fga);
  const usgPct = computeUsgPct(player, team, playerMinutes, teamTotalMinutes);

  if (playerMinutes <= 0 || teamTotalMinutes <= 0) {
    return {
      tsPct,
      efgPct,
      usgPct,
      astPct: null,
      orbPct: null,
      drbPct: null,
      trbPct: null,
      stlPct: null,
      blkPct: null,
      tovPct: null,
    };
  }

  const teamGameMinutes = teamTotalMinutes / 5;

  // AST% = 100 * AST / (((MP / (Tm_MP / 5)) * Tm_FGM) - FGM)
  const astDenom = (playerMinutes / teamGameMinutes) * team.fgm - player.fgm;
  const astPct = astDenom > 0 ? (100 * player.ast) / astDenom : null;

  // ORB% = 100 * (ORB * (Tm_MP / 5)) / (MP * (Tm_ORB + Opp_DRB))
  const orbDenom = playerMinutes * (team.orb + opp.drb);
  const orbPct = orbDenom > 0 ? (100 * player.orb * teamGameMinutes) / orbDenom : null;

  // DRB% = 100 * (DRB * (Tm_MP / 5)) / (MP * (Tm_DRB + Opp_ORB))
  const drbDenom = playerMinutes * (team.drb + opp.orb);
  const drbPct = drbDenom > 0 ? (100 * player.drb * teamGameMinutes) / drbDenom : null;

  // TRB% = 100 * (TRB * (Tm_MP / 5)) / (MP * (Tm_TRB + Opp_TRB))
  const playerTrb = player.orb + player.drb;
  const teamTrb = team.orb + team.drb;
  const oppTrb = opp.orb + opp.drb;
  const trbDenom = playerMinutes * (teamTrb + oppTrb);
  const trbPct = trbDenom > 0 ? (100 * playerTrb * teamGameMinutes) / trbDenom : null;

  // STL% = 100 * (STL * (Tm_MP / 5)) / (MP * Opp_Poss)
  const stlDenom = playerMinutes * (oppPossessions > 0 ? oppPossessions : teamPossessions);
  const stlPct = stlDenom > 0 ? (100 * player.stl * teamGameMinutes) / stlDenom : null;

  // BLK% = 100 * (BLK * (Tm_MP / 5)) / (MP * (Opp_FGA - Opp_FG3A))
  const opp2pa = opp.fga - opp.fg3a > 0 ? opp.fga - opp.fg3a : opp.fga;
  const blkDenom = playerMinutes * opp2pa;
  const blkPct = blkDenom > 0 ? (100 * player.blk * teamGameMinutes) / blkDenom : null;

  // TOV% = 100 * TOV / (FGA + 0.44 * FTA + TOV)
  const tovDenom = player.fga + 0.44 * player.fta + player.tov;
  const tovPct = tovDenom > 0 ? (100 * player.tov) / tovDenom : null;

  return {
    tsPct,
    efgPct,
    usgPct,
    astPct,
    orbPct,
    drbPct,
    trbPct,
    stlPct,
    blkPct,
    tovPct,
  };
}

/**
 * Dean Oliver Individual Offensive and Defensive Rating.
 * Source: Dean Oliver, Basketball on Paper (2004) / Basketball-Reference.com.
 * https://www.basketball-reference.com/about/ratings.html
 */
export function computeOliverRatings(
  player: BoxCountingStats,
  team: BoxCountingStats,
  opp: BoxCountingStats,
  playerMinutes: number,
  teamTotalMinutes: number,
  teamPossessions: number,
  oppPossessions: number,
): OliverRatingsResult {
  if (playerMinutes <= 0 || teamTotalMinutes <= 0 || teamPossessions <= 0) {
    return {
      ortg: null,
      drtg: null,
      pointsProduced: null,
      individualPossessions: null,
      stopPct: null,
    };
  }

  const teamGameMinutes = teamTotalMinutes / 5;
  const minutesShare = playerMinutes / teamGameMinutes;

  // -------------------------------------------------------------------------
  // Individual Offensive Rating (Oliver)
  // -------------------------------------------------------------------------
  // qAST: assist share estimate
  const tmAstOther = team.ast - player.ast;
  const qAstPart1 = minutesShare * (1.14 * (team.fgm > 0 ? tmAstOther / team.fgm : 0));
  const qAstDenom = (team.fgm / teamGameMinutes) * playerMinutes - player.fgm;
  const qAstPart2 =
    qAstDenom > 0
      ? (((team.ast / teamGameMinutes) * playerMinutes - player.ast) / qAstDenom) *
        (1 - minutesShare)
      : 0;
  const qAst = Math.max(0, Math.min(1.0, qAstPart1 + Math.max(0, qAstPart2)));

  // FG Part
  const fgPart =
    player.fga > 0
      ? player.fgm * (1 - 0.5 * ((player.pts - player.ftm) / (2 * player.fga)) * qAst)
      : 0;

  // AST Part
  const astTeamFgaDiff = team.fga - player.fga;
  const astPart =
    astTeamFgaDiff > 0
      ? 0.5 *
        ((team.pts - team.ftm - (player.pts - player.ftm)) / (2 * astTeamFgaDiff)) *
        player.ast
      : 0;

  // FT Part
  const ftRate = player.fta > 0 ? player.ftm / player.fta : 0;
  const ftPart = (1 - Math.pow(1 - ftRate, 2)) * 0.4 * player.fta;

  // Team Play % and Team ORB Weight
  const tmFtRate = team.fta > 0 ? team.ftm / team.fta : 0;
  const tmScoringPoss = team.fgm + (1 - Math.pow(1 - tmFtRate, 2)) * 0.4 * team.fta;
  const tmOrbPct = team.orb + opp.drb > 0 ? team.orb / (team.orb + opp.drb) : 0;
  const tmPlays = team.fga + team.fta * 0.4 + team.tov;
  const tmPlayPct = tmPlays > 0 ? tmScoringPoss / tmPlays : 0;
  const tmOrbWeightDenom =
    (1 - tmOrbPct) * tmPlayPct + tmOrbPct * (1 - tmPlayPct);
  const tmOrbWeight = tmOrbWeightDenom > 0 ? ((1 - tmOrbPct) * tmPlayPct) / tmOrbWeightDenom : 0;

  // ORB Part
  const orbPart = player.orb * tmOrbWeight * tmPlayPct;

  // Scoring Possessions
  const tmOrbFactor =
    tmScoringPoss > 0 ? (team.orb / tmScoringPoss) * tmOrbWeight * tmPlayPct : 0;
  const scPoss = (fgPart + astPart + ftPart) * (1 - tmOrbFactor) + orbPart;

  // Missed possessions
  const fgxPoss = (player.fga - player.fgm) * (1 - 1.07 * tmOrbPct);
  const ftxPoss = Math.pow(1 - ftRate, 2) * 0.4 * player.fta;
  const totalPoss = scPoss + fgxPoss + ftxPoss + player.tov;

  // Points produced
  const pprodFg =
    player.fga > 0
      ? 2 *
        (player.fgm + 0.5 * player.fg3m) *
        (1 - 0.5 * ((player.pts - player.ftm) / (2 * player.fga)) * qAst)
      : 0;

  const astFgOther = team.fgm - player.fgm;
  const pprodAst =
    astFgOther > 0 && astTeamFgaDiff > 0
      ? 2 *
        ((astFgOther + 0.5 * (team.fg3m - player.fg3m)) / astFgOther) *
        0.5 *
        ((team.pts - team.ftm - (player.pts - player.ftm)) / (2 * astTeamFgaDiff)) *
        player.ast
      : 0;

  const pprodOrb =
    tmScoringPoss > 0
      ? player.orb * tmOrbWeight * tmPlayPct * (team.pts / tmScoringPoss)
      : 0;

  const pointsProduced =
    (pprodFg + pprodAst + player.ftm) * (1 - tmOrbFactor) + pprodOrb;

  const ortg = totalPoss > 0 ? (100 * pointsProduced) / totalPoss : null;

  // -------------------------------------------------------------------------
  // Individual Defensive Rating (Oliver)
  // -------------------------------------------------------------------------
  const dorPct = opp.orb + team.drb > 0 ? opp.orb / (opp.orb + team.drb) : 0;
  const dfgPct = opp.fga > 0 ? opp.fgm / opp.fga : 0;
  const fmwtDenom = dfgPct * (1 - dorPct) + (1 - dfgPct) * dorPct;
  const fmwt = fmwtDenom > 0 ? (dfgPct * (1 - dorPct)) / fmwtDenom : 0;

  const stops1 =
    player.stl +
    player.blk * fmwt * (1 - 1.07 * dorPct) +
    player.drb * (1 - fmwt);

  const oppFtRate = opp.fta > 0 ? opp.ftm / opp.fta : 0;
  const pfRatio = team.pf > 0 ? player.pf / team.pf : 0;

  const stops2Part1 =
    teamTotalMinutes > 0
      ? (((opp.fga - opp.fgm - team.blk) / teamTotalMinutes) *
          fmwt *
          (1 - 1.07 * dorPct) +
          ((opp.tov - team.stl) / teamTotalMinutes)) *
        playerMinutes
      : 0;

  const stops2Part2 = pfRatio * 0.4 * opp.fta * Math.pow(1 - oppFtRate, 2);
  const stops2 = stops2Part1 + stops2Part2;

  const oppGameMinutes = teamGameMinutes;
  const stopPctDenom = teamPossessions * playerMinutes;
  const stopPct =
    stopPctDenom > 0
      ? ((stops1 + stops2) * (oppGameMinutes * 5)) / stopPctDenom
      : 0;

  const oppScPoss = opp.fgm + (1 - Math.pow(1 - oppFtRate, 2)) * opp.fta * 0.4;
  const dPtsPerScPoss = oppScPoss > 0 ? opp.pts / oppScPoss : 1.0;

  const tmDrtg =
    oppPossessions > 0
      ? (100 * opp.pts) / oppPossessions
      : (100 * opp.pts) / teamPossessions;

  // DRtg = Tm_DRtg + 0.2 * (100 * D_Pts_per_ScPoss * (1 - Stop%) - Tm_DRtg)
  const drtg = tmDrtg + 0.2 * (100 * dPtsPerScPoss * (1 - Math.min(1.0, stopPct)) - tmDrtg);

  return {
    ortg: ortg !== null ? Number(ortg.toFixed(1)) : null,
    drtg: Number(drtg.toFixed(1)),
    pointsProduced: Number(pointsProduced.toFixed(1)),
    individualPossessions: Number(totalPoss.toFixed(1)),
    stopPct: Number((stopPct * 100).toFixed(1)),
  };
}

/**
 * Win Shares (Dean Oliver / Basketball-Reference).
 */
export function computeWinShares(
  pointsProduced: number | null,
  individualPossessions: number | null,
  drtg: number | null,
  playerMinutes: number,
  teamTotalMinutes: number,
  teamPossessions: number,
  lgPpg: number,
  lgPace: number,
  tmPace: number,
  /** League points per possession; the sim's modern league is ~1.145. Historical seasons pass their own. */
  lgPtsPerPoss = 1.145,
): WinSharesResult {
  if (
    pointsProduced === null ||
    individualPossessions === null ||
    drtg === null ||
    playerMinutes <= 0 ||
    teamTotalMinutes <= 0 ||
    lgPpg <= 0 ||
    lgPace <= 0
  ) {
    return { ows: null, dws: null, ws: null, ws48: null };
  }

  // Marginal points per win
  const marginalPtsPerWin = 0.32 * lgPpg * (tmPace / lgPace);
  if (marginalPtsPerWin <= 0) {
    return { ows: null, dws: null, ws: null, ws48: null };
  }

  // Marginal Offense = PointsProduced - 0.92 * (Lg_PTS / Lg_Poss) * OffPoss
  const marginalOffense =
    pointsProduced - 0.92 * lgPtsPerPoss * individualPossessions;
  const ows = marginalOffense / marginalPtsPerWin;

  // Marginal Defense = (MP / Tm_MP) * Tm_DefPoss * (1.08 * LgPtsPerPoss - DRtg / 100)
  const minShare = playerMinutes / teamTotalMinutes;
  const marginalDefense =
    minShare * teamPossessions * (1.08 * lgPtsPerPoss - drtg / 100);
  const dws = marginalDefense / marginalPtsPerWin;

  const ws = ows + dws;
  const ws48 = (ws * 48) / playerMinutes;

  return {
    ows: Number(ows.toFixed(2)),
    dws: Number(dws.toFixed(2)),
    ws: Number(ws.toFixed(2)),
    ws48: Number(ws48.toFixed(3)),
  };
}
