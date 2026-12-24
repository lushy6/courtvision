/**
 * Box Plus/Minus (BPM 2.0) Calculation Engine.
 *
 * Source:
 * Daniel Myers, "About Box Plus/Minus (BPM 2.0)", Basketball-Reference.com:
 * https://www.basketball-reference.com/about/bpm2.html
 * and Sports Reference blog, "Introducing BPM 2.0":
 * https://www.sports-reference.com/blog/2020/02/introducing-bpm-2-0/
 *
 * Methodology overview:
 * 1. Compute player stats per 100 team possessions on court.
 * 2. Estimate Position (1.0 PG to 5.0 C) using published regression on % of team stats.
 * 3. Estimate Offensive Role (1.0 Creator to 5.0 Receiver) using %AST and %ThresholdPts.
 * 4. Interpolate regression coefficients linearly between positions 1.0 and 5.0,
 *    and offensive roles 1.0 and 5.0.
 * 5. Compute Raw BPM and Raw OBPM.
 * 6. Apply team adjustment based on team Net Rating and Jeremias Engelmann's
 *    lead-effect correction (+0.35/2 per point of average lead).
 * 7. Compute DBPM = BPM - OBPM.
 * 8. Compute VORP = (BPM - (-2.0)) * (%Minutes) * (teamGames / 82).
 */

export interface BpmPlayerInput {
  playerId: string;
  minutes: number; // MP in minutes (e.g. secondsDs / 600)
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

export interface BpmTeamContext {
  teamId: string;
  games: number;
  minutes: number; // total player minutes (sum of MP across all players, ~240 per 48m game)
  possessions: number; // team possessions
  pts: number;
  fga: number;
  fta: number;
  fg3m: number;
  orb: number;
  drb: number;
  trb: number;
  ast: number;
  stl: number;
  blk: number;
  tov: number;
  pf: number;
  oppPts: number;
  oppPoss: number;
}

export interface BpmLeagueContext {
  pts: number;
  poss: number;
  fga: number;
  fta: number;
}

export interface PlayerBpmResult {
  playerId: string;
  estPosition: number | null;
  estRole: number | null;
  rawBpm: number | null;
  rawObpm: number | null;
  bpm: number | null;
  obpm: number | null;
  dbpm: number | null;
  vorp: number | null;
  minutesShare: number;
  metrics: Record<string, number | string>;
}

// ---------------------------------------------------------------------------
// Published BPM 2.0 Coefficients (Daniel Myers / Basketball-Reference)
// ---------------------------------------------------------------------------

export const BPM_COEFFICIENTS = {
  // BPM base coefficients: [pos1, pos5]
  pts: [0.860, 0.860] as const,
  fg3m: [0.389, 0.389] as const,
  ast: [0.580, 1.034] as const,
  tov: [-0.964, -0.964] as const,
  orb: [0.613, 0.181] as const,
  drb: [0.116, 0.181] as const,
  stl: [1.369, 1.008] as const,
  blk: [1.327, 0.703] as const,
  pf: [-0.367, -0.367] as const,
  // Role-based shooting costs: [role1, role5]
  fgaByRole: [-0.560, -0.780] as const,
  ftaByRole: [-0.246, -0.343] as const, // 0.44 * fgaByRole
  // Intercepts / Constants
  posConstant: -0.818, // at Pos 1 (PG); 0 at Pos >= 3
  roleConstant: 2.774, // at Role 5; -2.774 at Role 1; 0 at Role 3
} as const;

export const OBPM_COEFFICIENTS = {
  // OBPM base coefficients: [pos1, pos5]
  pts: [0.605, 0.605] as const,
  fg3m: [0.477, 0.477] as const,
  ast: [0.476, 0.476] as const,
  tov: [-0.579, -0.882] as const,
  orb: [0.606, 0.422] as const,
  drb: [-0.112, 0.103] as const,
  stl: [0.177, 0.294] as const,
  blk: [0.725, 0.097] as const,
  pf: [-0.439, -0.439] as const,
  // Role-based shooting costs: [role1, role5]
  fgaByRole: [-0.330, -0.472] as const,
  ftaByRole: [-0.145, -0.208] as const, // 0.44 * fgaByRole
  // Intercepts / Constants
  posConstant: -1.698, // at Pos 1 (PG); 0 at Pos >= 3
  roleConstant: 0.860, // at Role 5; -0.860 at Role 1; 0 at Role 3
} as const;

/**
 * Linearly interpolate between pos1 (val1) and pos5 (val5) on a 1.0 to 5.0 scale.
 */
export function interpolateCoeff(val1: number, val5: number, pos: number): number {
  const clampedPos = Math.max(1.0, Math.min(5.0, pos));
  return val1 + ((clampedPos - 1.0) / 4.0) * (val5 - val1);
}

/**
 * Position constant: piecewise linear.
 * Pos 1.0: const1
 * Pos 3.0+: 0.0
 */
export function positionConstant(const1: number, pos: number): number {
  if (pos >= 3.0) return 0.0;
  const clampedPos = Math.max(1.0, pos);
  return const1 * ((3.0 - clampedPos) / 2.0);
}

/**
 * Offensive role constant: linear around Role 3.0.
 * Role 1.0: -const5
 * Role 3.0: 0.0
 * Role 5.0: +const5
 */
export function roleConstant(const5: number, role: number): number {
  const clampedRole = Math.max(1.0, Math.min(5.0, role));
  return const5 * ((clampedRole - 3.0) / 2.0);
}

/**
 * Estimate Position (1.0 PG to 5.0 C) from player box stats and team totals while on court.
 *
 * Published formula (BBRef BPM 2.0 Appendix):
 * Pos_raw = 2.130 + 8.668 * %TRB - 2.486 * %STL + 0.992 * %PF - 3.536 * %AST + 1.667 * %BLK
 *
 * Blends with default position 3.0 using 50 minutes of sample weight:
 * Pos = (Pos_raw * MP + 3.0 * 50) / (MP + 50)
 * Clipped to [1.0, 5.0].
 */
export function estimatePlayerPosition(
  player: BpmPlayerInput,
  team: BpmTeamContext,
  minutesShare: number,
): { posRaw: number; posBlended: number } {
  if (player.minutes <= 0 || minutesShare <= 0) {
    return { posRaw: 3.0, posBlended: 3.0 };
  }

  const tmTrbOnCourt = team.trb * minutesShare;
  const tmStlOnCourt = team.stl * minutesShare;
  const tmPfOnCourt = team.pf * minutesShare;
  const tmAstOnCourt = team.ast * minutesShare;
  const tmBlkOnCourt = team.blk * minutesShare;

  const playerTrb = player.orb + player.drb;
  const pctTrb = tmTrbOnCourt > 0 ? playerTrb / tmTrbOnCourt : 0;
  const pctStl = tmStlOnCourt > 0 ? player.stl / tmStlOnCourt : 0;
  const pctPf = tmPfOnCourt > 0 ? player.pf / tmPfOnCourt : 0;
  const pctAst = tmAstOnCourt > 0 ? player.ast / tmAstOnCourt : 0;
  const pctBlk = tmBlkOnCourt > 0 ? player.blk / tmBlkOnCourt : 0;

  const posRaw =
    2.130 +
    8.668 * pctTrb -
    2.486 * pctStl +
    0.992 * pctPf -
    3.536 * pctAst +
    1.667 * pctBlk;

  const posBlended = (posRaw * player.minutes + 3.0 * 50) / (player.minutes + 50);
  const posClipped = Math.max(1.0, Math.min(5.0, posBlended));

  return { posRaw, posBlended: posClipped };
}

/**
 * Estimate Offensive Role (1.0 Creator to 5.0 Receiver) from %AST and %ThresholdPts.
 *
 * Published formula (BBRef BPM 2.0 Appendix):
 * Role_raw = 6.00 - 6.642 * %AST - 8.544 * %ThresholdPts
 *
 * Threshold points: points above threshold shooting efficiency
 * threshold_eff = Tm_PTS / (Tm_FGA + 0.44 * Tm_FTA) - 0.33
 * threshold_pts = max(0, PTS - (FGA + 0.44 * FTA) * threshold_eff)
 *
 * Blends with default role 4.0 using 50 minutes of sample weight:
 * Role = (Role_raw * MP + 4.0 * 50) / (MP + 50)
 * Clipped to [1.0, 5.0].
 */
export function estimatePlayerRole(
  player: BpmPlayerInput,
  team: BpmTeamContext,
  minutesShare: number,
): { roleRaw: number; roleBlended: number; thresholdPts: number; pctThresholdPts: number } {
  if (player.minutes <= 0 || minutesShare <= 0) {
    return { roleRaw: 4.0, roleBlended: 4.0, thresholdPts: 0, pctThresholdPts: 0 };
  }

  const tmTsa = team.fga + 0.44 * team.fta;
  const tmPtsPerTsa = tmTsa > 0 ? team.pts / tmTsa : 1.0;
  const thresholdEff = tmPtsPerTsa - 0.33;

  const playerTsa = player.fga + 0.44 * player.fta;
  const thresholdPts = Math.max(0, player.pts - playerTsa * thresholdEff);

  // Total team threshold points while player is on court
  const tmThresholdPtsTotal = Math.max(0, team.pts - tmTsa * thresholdEff);
  const tmThresholdPtsOnCourt = tmThresholdPtsTotal * minutesShare;
  const pctThresholdPts =
    tmThresholdPtsOnCourt > 0 ? thresholdPts / tmThresholdPtsOnCourt : 0;

  const tmAstOnCourt = team.ast * minutesShare;
  const pctAst = tmAstOnCourt > 0 ? player.ast / tmAstOnCourt : 0;

  const roleRaw = 6.00 - 6.642 * pctAst - 8.544 * pctThresholdPts;
  const roleBlended = (roleRaw * player.minutes + 4.0 * 50) / (player.minutes + 50);
  const roleClipped = Math.max(1.0, Math.min(5.0, roleBlended));

  return { roleRaw, roleBlended: roleClipped, thresholdPts, pctThresholdPts };
}

/**
 * Compute raw unadjusted BPM and OBPM for a player from per-100 stats, position, and role.
 */
export function computeRawPlayerBpm(
  player: BpmPlayerInput,
  pos: number,
  role: number,
  playerPoss: number,
): { rawBpm: number; rawObpm: number; per100: Record<string, number> } {
  if (playerPoss <= 0) {
    return { rawBpm: 0, rawObpm: 0, per100: {} };
  }

  const scale = 100 / playerPoss;
  const pts100 = player.pts * scale;
  const fga100 = player.fga * scale;
  const fta100 = player.fta * scale;
  const fg3m100 = player.fg3m * scale;
  const ast100 = player.ast * scale;
  const tov100 = player.tov * scale;
  const orb100 = player.orb * scale;
  const drb100 = player.drb * scale;
  const stl100 = player.stl * scale;
  const blk100 = player.blk * scale;
  const pf100 = player.pf * scale;

  // BPM coefficients
  const cPts = interpolateCoeff(BPM_COEFFICIENTS.pts[0], BPM_COEFFICIENTS.pts[1], pos);
  const cFg3m = interpolateCoeff(BPM_COEFFICIENTS.fg3m[0], BPM_COEFFICIENTS.fg3m[1], pos);
  const cAst = interpolateCoeff(BPM_COEFFICIENTS.ast[0], BPM_COEFFICIENTS.ast[1], pos);
  const cTov = interpolateCoeff(BPM_COEFFICIENTS.tov[0], BPM_COEFFICIENTS.tov[1], pos);
  const cOrb = interpolateCoeff(BPM_COEFFICIENTS.orb[0], BPM_COEFFICIENTS.orb[1], pos);
  const cDrb = interpolateCoeff(BPM_COEFFICIENTS.drb[0], BPM_COEFFICIENTS.drb[1], pos);
  const cStl = interpolateCoeff(BPM_COEFFICIENTS.stl[0], BPM_COEFFICIENTS.stl[1], pos);
  const cBlk = interpolateCoeff(BPM_COEFFICIENTS.blk[0], BPM_COEFFICIENTS.blk[1], pos);
  const cPf = interpolateCoeff(BPM_COEFFICIENTS.pf[0], BPM_COEFFICIENTS.pf[1], pos);
  const cFga = interpolateCoeff(BPM_COEFFICIENTS.fgaByRole[0], BPM_COEFFICIENTS.fgaByRole[1], role);
  const cFta = interpolateCoeff(BPM_COEFFICIENTS.ftaByRole[0], BPM_COEFFICIENTS.ftaByRole[1], role);

  const constPos = positionConstant(BPM_COEFFICIENTS.posConstant, pos);
  const constRole = roleConstant(BPM_COEFFICIENTS.roleConstant, role);

  const rawBpm =
    cPts * pts100 +
    cFg3m * fg3m100 +
    cAst * ast100 +
    cTov * tov100 +
    cOrb * orb100 +
    cDrb * drb100 +
    cStl * stl100 +
    cBlk * blk100 +
    cPf * pf100 +
    cFga * fga100 +
    cFta * fta100 +
    constPos +
    constRole;

  // OBPM coefficients
  const cOPts = interpolateCoeff(OBPM_COEFFICIENTS.pts[0], OBPM_COEFFICIENTS.pts[1], pos);
  const cOFg3m = interpolateCoeff(OBPM_COEFFICIENTS.fg3m[0], OBPM_COEFFICIENTS.fg3m[1], pos);
  const cOAst = interpolateCoeff(OBPM_COEFFICIENTS.ast[0], OBPM_COEFFICIENTS.ast[1], pos);
  const cOTov = interpolateCoeff(OBPM_COEFFICIENTS.tov[0], OBPM_COEFFICIENTS.tov[1], pos);
  const cOOrb = interpolateCoeff(OBPM_COEFFICIENTS.orb[0], OBPM_COEFFICIENTS.orb[1], pos);
  const cODrb = interpolateCoeff(OBPM_COEFFICIENTS.drb[0], OBPM_COEFFICIENTS.drb[1], pos);
  const cOStl = interpolateCoeff(OBPM_COEFFICIENTS.stl[0], OBPM_COEFFICIENTS.stl[1], pos);
  const cOBlk = interpolateCoeff(OBPM_COEFFICIENTS.blk[0], OBPM_COEFFICIENTS.blk[1], pos);
  const cOPf = interpolateCoeff(OBPM_COEFFICIENTS.pf[0], OBPM_COEFFICIENTS.pf[1], pos);
  const cOFga = interpolateCoeff(OBPM_COEFFICIENTS.fgaByRole[0], OBPM_COEFFICIENTS.fgaByRole[1], role);
  const cOFta = interpolateCoeff(OBPM_COEFFICIENTS.ftaByRole[0], OBPM_COEFFICIENTS.ftaByRole[1], role);

  const constOPos = positionConstant(OBPM_COEFFICIENTS.posConstant, pos);
  const constORole = roleConstant(OBPM_COEFFICIENTS.roleConstant, role);

  const rawObpm =
    cOPts * pts100 +
    cOFg3m * fg3m100 +
    cOAst * ast100 +
    cOTov * tov100 +
    cOOrb * orb100 +
    cODrb * drb100 +
    cOStl * stl100 +
    cOBlk * blk100 +
    cOPf * pf100 +
    cOFga * fga100 +
    cOFta * fta100 +
    constOPos +
    constORole;

  return {
    rawBpm,
    rawObpm,
    per100: {
      pts100,
      fga100,
      fta100,
      fg3m100,
      ast100,
      tov100,
      orb100,
      drb100,
      stl100,
      blk100,
      pf100,
    },
  };
}

/**
 * Compute team adjustment and final BPM, OBPM, DBPM, and VORP for all players on a team.
 *
 * Team adjustment method (Myers / Basketball-Reference BPM 2.0):
 * 1. NetRtg = 100 * (Tm_PTS - Opp_PTS) / Tm_Poss
 * 2. Lead adjustment: Engelmann lead effect (+0.35/2 per point of avg lead):
 *    avgLead = (Tm_PTS - Opp_PTS) / (2 * GP)
 *    leadAdj = (0.35 / 2) * avgLead
 * 3. Target team rating:
 *    targetTeamBpm = NetRtg + leadAdj
 *    targetTeamObpm = (Tm_ORtg - Lg_ORtg) + (leadAdj / 2)  [requires league context; null otherwise]
 * 4. BPM is a per-slot contribution: with %Min = MP / (Tm_MP / 5) summing to 5.0 across a
 *    5-player floor, sum(BPM_i * %Min_i) must equal targetTeamBpm.
 * 5. Additive adjustment constant:
 *    adj = (targetTeamBpm - sum(rawBpm_i * %Min_i)) / sum(%Min_i)
 *    BPM_i = rawBpm_i + adj
 * 6. For OBPM:
 *    adjO = (targetTeamObpm - sum(rawObpm_i * %Min_i)) / sum(%Min_i)
 *    OBPM_i = rawObpm_i + adjO
 * 7. DBPM_i = BPM_i - OBPM_i
 * 8. VORP_i = (BPM_i - (-2.0)) * (%Minutes_i) * (teamGames / 82)
 */
export function computeTeamBpm(
  players: BpmPlayerInput[],
  team: BpmTeamContext,
  league?: BpmLeagueContext,
): PlayerBpmResult[] {
  const tmGameMinutes = team.minutes > 0 ? team.minutes / 5 : 48 * team.games;
  if (tmGameMinutes <= 0 || team.possessions <= 0 || players.length === 0) {
    return players.map((p) => ({
      playerId: p.playerId,
      estPosition: null,
      estRole: null,
      rawBpm: null,
      rawObpm: null,
      bpm: null,
      obpm: null,
      dbpm: null,
      vorp: null,
      minutesShare: 0,
      metrics: { status: 'NO_MINUTES_OR_POSSESSIONS' },
    }));
  }

  // Step 1 & 2: Estimate position, role, and raw BPM per player
  const playerIntermediates = players.map((p) => {
    const minutesShare = tmGameMinutes > 0 ? p.minutes / tmGameMinutes : 0;
    const playerPoss = team.possessions * minutesShare;

    if (p.minutes <= 0 || playerPoss <= 0) {
      return {
        player: p,
        minutesShare: 0,
        playerPoss: 0,
        pos: 3.0,
        role: 4.0,
        rawBpm: 0,
        rawObpm: 0,
        per100: {},
        thresholdPts: 0,
        pctThresholdPts: 0,
        hasMinutes: false,
      };
    }

    const { posBlended } = estimatePlayerPosition(p, team, minutesShare);
    const { roleBlended, thresholdPts, pctThresholdPts } = estimatePlayerRole(
      p,
      team,
      minutesShare,
    );
    const { rawBpm, rawObpm, per100 } = computeRawPlayerBpm(
      p,
      posBlended,
      roleBlended,
      playerPoss,
    );

    return {
      player: p,
      minutesShare,
      playerPoss,
      pos: posBlended,
      role: roleBlended,
      rawBpm,
      rawObpm,
      per100,
      thresholdPts,
      pctThresholdPts,
      hasMinutes: true,
    };
  });

  // Step 3: Team-level targets
  const netRtg =
    team.possessions > 0 ? (100 * (team.pts - team.oppPts)) / team.possessions : 0;
  const tmOrtg = team.possessions > 0 ? (100 * team.pts) / team.possessions : 0;

  // League context is strictly required for OBPM (relative offensive rating above league average).
  // Never silently invent an arbitrary league average.
  const hasLeagueContext = !!(
    league &&
    Number.isFinite(league.poss) &&
    league.poss > 0 &&
    Number.isFinite(league.pts)
  );
  const lgOrtg = hasLeagueContext ? (100 * league!.pts) / league!.poss : null;

  const avgLead = team.games > 0 ? (team.pts - team.oppPts) / (2 * team.games) : 0;
  const leadAdj = (0.35 / 2) * avgLead;
  const targetTeamBpm = netRtg + leadAdj;
  const targetTeamObpm = lgOrtg !== null ? tmOrtg - lgOrtg + leadAdj / 2 : null;

  // Minutes-share weighted sums across the team:
  // With %Min = MP / (team MP / 5), the sum of %Min across a complete 5-player floor is 5.0.
  // Team efficiency equals sum(BPM_i * %Min_i).
  // Therefore:
  //   sum((raw_i + adj) * %Min_i) = Target
  //   sum(raw_i * %Min_i) + adj * sum(%Min_i) = Target
  //   adj = (Target - sum(raw_i * %Min_i)) / sum(%Min_i)
  const sumMinShare = playerIntermediates.reduce((sum, p) => sum + p.minutesShare, 0);
  const sumRawBpmWeighted = playerIntermediates.reduce(
    (sum, p) => sum + p.rawBpm * p.minutesShare,
    0,
  );
  const sumRawObpmWeighted = playerIntermediates.reduce(
    (sum, p) => sum + p.rawObpm * p.minutesShare,
    0,
  );

  const bpmTeamAdj = sumMinShare > 0 ? (targetTeamBpm - sumRawBpmWeighted) / sumMinShare : 0;
  const obpmTeamAdj =
    targetTeamObpm !== null && sumMinShare > 0
      ? (targetTeamObpm - sumRawObpmWeighted) / sumMinShare
      : null;

  return playerIntermediates.map((pi) => {
    if (!pi.hasMinutes) {
      return {
        playerId: pi.player.playerId,
        estPosition: null,
        estRole: null,
        rawBpm: null,
        rawObpm: null,
        bpm: null,
        obpm: null,
        dbpm: null,
        vorp: null,
        minutesShare: 0,
        metrics: {
          status: 'ZERO_MINUTES',
          note: 'ZERO_MINUTES',
        },
      };
    }

    const finalBpm = pi.rawBpm + bpmTeamAdj;
    const finalObpm = obpmTeamAdj !== null ? pi.rawObpm + obpmTeamAdj : null;
    const finalDbpm =
      finalBpm !== null && finalObpm !== null ? finalBpm - finalObpm : null;

    // VORP: (BPM - (-2.0)) * (%Minutes) * (teamGames / 82)
    const vorp = (finalBpm + 2.0) * pi.minutesShare * (team.games / 82);

    return {
      playerId: pi.player.playerId,
      estPosition: pi.pos,
      estRole: pi.role,
      rawBpm: pi.rawBpm,
      rawObpm: pi.rawObpm,
      bpm: finalBpm,
      obpm: finalObpm,
      dbpm: finalDbpm,
      vorp,
      minutesShare: pi.minutesShare,
      metrics: {
        status: hasLeagueContext ? 'OK' : 'MISSING_LEAGUE_CONTEXT',
        methodology: 'BASKETBALL_REFERENCE_BPM_2_0',
        formulaSource: 'https://www.basketball-reference.com/about/bpm2.html',
        teamAdjustmentMethod: 'JEREMIAS_ENGELMANN_LEAD_ADJUSTMENT',
        avgLeadApproximation: 'HALF_FINAL_MARGIN',
        thresholdPtsApproximation: 'GAME_TS_THRESHOLD',
        bpmTeamAdj,
        obpmTeamAdj: obpmTeamAdj !== null ? obpmTeamAdj : 'MISSING_LEAGUE_CONTEXT',
        netRtg,
        leadAdj,
        targetTeamBpm,
        targetTeamObpm: targetTeamObpm !== null ? targetTeamObpm : 'MISSING_LEAGUE_CONTEXT',
        ...pi.per100,
      },
    };
  });
}
