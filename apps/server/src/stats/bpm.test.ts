import { describe, expect, it } from 'vitest';
import {
  BPM_COEFFICIENTS,
  computeRawPlayerBpm,
  computeTeamBpm,
  estimatePlayerPosition,
  estimatePlayerRole,
  interpolateCoeff,
  positionConstant,
  roleConstant,
  type BpmLeagueContext,
  type BpmPlayerInput,
  type BpmTeamContext,
} from './bpm.js';

describe('BPM 2.0 Pure Engine (Daniel Myers / Basketball-Reference)', () => {
  const team: BpmTeamContext = {
    teamId: 'BOS',
    games: 1,
    minutes: 240, // 5 * 48
    possessions: 100,
    pts: 110,
    fga: 85,
    fta: 22,
    fg3m: 12,
    orb: 10,
    drb: 34,
    trb: 44,
    ast: 26,
    stl: 8,
    blk: 5,
    tov: 12,
    pf: 18,
    oppPts: 100,
    oppPoss: 100,
  };

  const league: BpmLeagueContext = {
    pts: 1100,
    poss: 1000,
    fga: 850,
    fta: 220,
  };

  const p1Guard: BpmPlayerInput = {
    playerId: 'p1-guard',
    minutes: 36,
    pts: 24,
    fgm: 8,
    fga: 16,
    fg3m: 3,
    fg3a: 7,
    ftm: 5,
    fta: 6,
    orb: 1,
    drb: 3,
    ast: 8,
    stl: 2,
    blk: 0,
    tov: 3,
    pf: 2,
  };

  const p2Center: BpmPlayerInput = {
    playerId: 'p2-center',
    minutes: 24,
    pts: 12,
    fgm: 5,
    fga: 7,
    fg3m: 0,
    fg3a: 0,
    ftm: 2,
    fta: 4,
    orb: 3,
    drb: 7,
    ast: 1,
    stl: 0,
    blk: 3,
    tov: 1,
    pf: 3,
  };

  // 3 filler players to round out 240 team minutes (5.0 minutes-share sum)
  const f1: BpmPlayerInput = { playerId: 'f1', minutes: 36, pts: 15, fgm: 6, fga: 12, fg3m: 2, fg3a: 5, ftm: 1, fta: 2, orb: 1, drb: 4, ast: 3, stl: 1, blk: 0, tov: 2, pf: 3 };
  const f2: BpmPlayerInput = { playerId: 'f2', minutes: 36, pts: 18, fgm: 7, fga: 14, fg3m: 3, fg3a: 6, ftm: 1, fta: 2, orb: 1, drb: 5, ast: 4, stl: 2, blk: 0, tov: 1, pf: 2 };
  const f3: BpmPlayerInput = { playerId: 'f3', minutes: 108, pts: 41, fgm: 14, fga: 36, fg3m: 4, fg3a: 14, ftm: 9, fta: 8, orb: 4, drb: 15, ast: 10, stl: 3, blk: 2, tov: 5, pf: 8 };

  describe('Position & Role estimation formulas', () => {
    it('Reference Player 1 (Guard): estimates position and offensive role within PG/Creator territory', () => {
      const minutesShare = 36 / 48; // 0.75
      const { posRaw, posBlended } = estimatePlayerPosition(p1Guard, team, minutesShare);

      // Pos_raw = 2.130 + 8.668*(4/33) - 2.486*(2/6) + 0.992*(2/13.5) - 3.536*(8/19.5) + 0
      // ~ 1.0483
      expect(posRaw).toBeCloseTo(1.0483, 3);
      // Blended with 50 min of Pos 3.0: (1.0483 * 36 + 3.0 * 50) / 86 ~ 2.183
      expect(posBlended).toBeCloseTo(2.183, 3);

      const { roleRaw, roleBlended } = estimatePlayerRole(p1Guard, team, minutesShare);
      // Role raw should be near 0.177, blended ~ 2.40 (primary creator)
      expect(roleRaw).toBeLessThan(1.0);
      expect(roleBlended).toBeGreaterThanOrEqual(1.0);
      expect(roleBlended).toBeLessThan(3.0);
    });

    it('Reference Player 2 (Center): estimates position and offensive role within C/Receiver territory', () => {
      const minutesShare = 24 / 48; // 0.50
      const { posRaw, posBlended } = estimatePlayerPosition(p2Center, team, minutesShare);

      // High rebounding (10 TRB / 22 team TRB on court) and 3 blocks pushes Pos high
      expect(posRaw).toBeGreaterThan(4.5);
      expect(posBlended).toBeGreaterThan(3.5);

      const { roleBlended } = estimatePlayerRole(p2Center, team, minutesShare);
      // Low assists (1 AST) and play finishing pushes role towards Receiver (4.0 - 5.0)
      expect(roleBlended).toBeGreaterThan(3.5);
    });
  });

  describe('Coefficient interpolation and constants', () => {
    it('linearly interpolates stat coefficients between Pos 1.0 and Pos 5.0', () => {
      // AST coef: 0.580 at Pos 1, 1.034 at Pos 5
      expect(interpolateCoeff(0.58, 1.034, 1.0)).toBeCloseTo(0.58, 6);
      expect(interpolateCoeff(0.58, 1.034, 5.0)).toBeCloseTo(1.034, 6);
      expect(interpolateCoeff(0.58, 1.034, 3.0)).toBeCloseTo(0.807, 6); // midpoint
    });

    it('handles position constant threshold at Pos 3.0', () => {
      // Pos 1.0: -0.818
      // Pos 2.0: -0.409
      // Pos 3.0+: 0.0
      expect(positionConstant(BPM_COEFFICIENTS.posConstant, 1.0)).toBeCloseTo(-0.818, 6);
      expect(positionConstant(BPM_COEFFICIENTS.posConstant, 2.0)).toBeCloseTo(-0.409, 6);
      expect(positionConstant(BPM_COEFFICIENTS.posConstant, 3.0)).toBe(0);
      expect(positionConstant(BPM_COEFFICIENTS.posConstant, 4.5)).toBe(0);
    });

    it('handles role constant centered at Role 3.0', () => {
      // Role 1.0: -2.774
      // Role 3.0: 0.0
      // Role 5.0: +2.774
      expect(roleConstant(BPM_COEFFICIENTS.roleConstant, 1.0)).toBeCloseTo(-2.774, 6);
      expect(roleConstant(BPM_COEFFICIENTS.roleConstant, 3.0)).toBe(0);
      expect(roleConstant(BPM_COEFFICIENTS.roleConstant, 5.0)).toBeCloseTo(2.774, 6);
    });
  });

  describe('Hand-Calculated Reference Players (Independent Derivations)', () => {
    /**
     * INDEPENDENT HAND DERIVATION FOR REFERENCE PLAYER 1 (Guard) & REFERENCE PLAYER 2 (Center)
     *
     * Team Boston Context:
     * - Games = 1, Minutes = 240 (5 slots * 48m), Possessions = 100, PTS = 110, OppPts = 100
     * - NetRtg = 100 * (110 - 100) / 100 = +10.0
     * - AvgLead = (110 - 100) / (2 * 1) = 5.0
     * - LeadAdj = (0.35 / 2) * 5.0 = 0.875
     * - TargetTeamBpm = NetRtg + LeadAdj = 10.0 + 0.875 = 10.875
     *
     * League Context:
     * - LgPts = 1100, LgPoss = 1000 => Lg_ORtg = (100 * 1100) / 1000 = 110.0
     * - Tm_ORtg = (100 * 110) / 100 = 110.0
     * - TargetTeamObpm = (Tm_ORtg - Lg_ORtg) + (LeadAdj / 2) = 0.0 + 0.4375 = 0.4375
     *
     * ---------------------------------------------------------------------------
     * Reference Player 1: p1Guard
     * MP = 36 min => minutesShare = 36 / 48 = 0.75
     * PlayerPoss = 100 * 0.75 = 75 possessions => per-100 scale = 100 / 75 = 4/3
     * Per-100 stats:
     *   PTS: 24 * 4/3 = 32.0, FGA: 16 * 4/3 = 21.3333, FTA: 6 * 4/3 = 8.0, 3PM: 3 * 4/3 = 4.0
     *   AST: 8 * 4/3 = 10.6667, TOV: 3 * 4/3 = 4.0, ORB: 1 * 4/3 = 1.3333, DRB: 3 * 4/3 = 4.0
     *   STL: 2 * 4/3 = 2.6667, BLK: 0, PF: 2 * 4/3 = 2.6667
     *
     * Position Estimation:
     *   Team stats on court (scale 0.75): TRB 33, STL 6, PF 13.5, AST 19.5, BLK 3.75
     *   %TRB = 4/33, %STL = 2/6 = 1/3, %PF = 2/13.5 = 4/27, %AST = 8/19.5 = 16/39, %BLK = 0
     *   Pos_raw = 2.130 + 8.668*(4/33) - 2.486*(1/3) + 0.992*(4/27) - 3.536*(16/39) = 1.0483
     *   Pos_blended = (1.0483 * 36 + 3.0 * 50) / 86 = 2.183008
     *
     * Offensive Role Estimation:
     *   Tm TSA = 85 + 0.44*22 = 94.68, thresholdEff = 110/94.68 - 0.33 = 0.831808
     *   Player TSA = 16 + 0.44*6 = 18.64, thresholdPts = 24 - 18.64 * 0.831808 = 8.495099
     *   Tm thresholdPts on court = (110 - 94.68*0.831808) * 0.75 = 23.4333
     *   %ThresholdPts = 8.495099 / 23.4333 = 0.362522
     *   Role_raw = 6.00 - 6.642*(16/39) - 8.544*0.362522 = 0.177689
     *   Role_blended = (0.177689 * 36 + 4.0 * 50) / 86 = 2.399960
     *
     * Raw BPM Dot Product:
     *   Pos factor = (2.183008 - 1)/4 = 0.295752; Role factor = (2.399960 - 1)/4 = 0.349990
     *   cPts = 0.860 => 0.860 * 32 = 27.52
     *   cFg3m = 0.389 => 0.389 * 4 = 1.556
     *   cAst = 0.580 + 0.295752 * 0.454 = 0.714271 => 0.714271 * 10.6667 = 7.61889
     *   cTov = -0.964 => -0.964 * 4 = -3.856
     *   cOrb = 0.613 - 0.295752 * 0.432 = 0.485235 => 0.485235 * 1.3333 = 0.64698
     *   cDrb = 0.116 + 0.295752 * 0.065 = 0.135224 => 0.135224 * 4 = 0.540896
     *   cStl = 1.369 - 0.295752 * 0.361 = 1.262234 => 1.262234 * 2.6667 = 3.365957
     *   cBlk = 0
     *   cPf = -0.367 => -0.367 * 2.6667 = -0.978667
     *   cFga = -0.560 - 0.349990 * 0.220 = -0.636998 => -0.636998 * 21.3333 = -13.58929
     *   cFta = -0.246 - 0.349990 * 0.097 = -0.279949 => -0.279949 * 8 = -2.23959
     *   constPos = -0.818 * (3 - 2.183008)/2 = -0.334150
     *   constRole = 2.774 * (2.399960 - 3)/2 = -0.832255
     *   Raw BPM sum = 19.4188
     *
     * Raw OBPM Dot Product:
     *   cOPts = 0.605 => 19.36
     *   cOFg3m = 0.477 => 1.908
     *   cOAst = 0.476 => 5.07733
     *   cOTov = -0.579 - 0.295752 * 0.303 = -0.668613 => -2.67445
     *   cOOrb = 0.606 - 0.295752 * 0.184 = 0.551582 => 0.73544
     *   cODrb = -0.112 + 0.295752 * 0.215 = -0.048413 => -0.19365
     *   cOStl = 0.177 + 0.295752 * 0.117 = 0.211603 => 0.56428
     *   cOBlk = 0
     *   cOPf = -0.439 => -1.17067
     *   cOFga = -0.330 - 0.349990 * 0.142 = -0.379699 => -8.10025
     *   cOFta = -0.145 - 0.349990 * 0.063 = -0.167049 => -1.33639
     *   constOPos = -1.698 * (3 - 2.183008)/2 = -0.693626
     *   constORole = 0.860 * (2.399960 - 3)/2 = -0.258017
     *   Raw OBPM sum = 13.2180
     *
     * ---------------------------------------------------------------------------
     * Reference Player 2: p2Center
     * MP = 24 min => minutesShare = 24 / 48 = 0.50
     * PlayerPoss = 100 * 0.50 = 50 possessions => per-100 scale = 2.0
     * Per-100 stats:
     *   PTS: 24.0, FGA: 14.0, FTA: 8.0, 3PM: 0, AST: 2.0, TOV: 2.0, ORB: 6.0, DRB: 14.0
     *   STL: 0, BLK: 6.0, PF: 6.0
     *
     * Position Estimation:
     *   Team stats on court (scale 0.50): TRB 22, STL 4, PF 9, AST 13, BLK 2.5
     *   %TRB = 10/22, %STL = 0, %PF = 3/9 = 1/3, %AST = 1/13, %BLK = 3/2.5 = 1.20
     *   Pos_raw = 2.130 + 8.668*(10/22) - 0 + 0.992*(1/3) - 3.536*(1/13) + 1.667*1.20 = 8.1291
     *   Pos_blended = (8.1291 * 24 + 3.0 * 50) / 74 = 4.6635
     *
     * Offensive Role Estimation:
     *   Player TSA = 7 + 0.44*4 = 8.76, thresholdPts = 12 - 8.76 * 0.831808 = 4.713362
     *   Tm thresholdPts on court = 31.2444 * 0.50 = 15.6222 => %ThresholdPts = 0.301709
     *   Role_raw = 6.00 - 6.642*(1/13) - 8.544*0.301709 = 2.911276
     *   Role_blended = (2.911276 * 24 + 4.0 * 50) / 74 = 3.6469
     *
     * Raw BPM & Raw OBPM Dot Products:
     *   Raw BPM sum = 15.3337
     *   Raw OBPM sum = 8.6868
     *
     * ---------------------------------------------------------------------------
     * Team Minutes-Share Weighted Sums & Corrected 5-Slot Adjustment:
     * Total team minutesShare = 0.75 + 0.50 + 0.75 + 0.75 + 2.25 = 5.0
     * sumRawBpmWeighted = (19.4188*0.75) + (15.3337*0.50) + (9.0769*0.75) + (15.5369*0.75) + (9.3327*2.25)
     *                   = 14.5641 + 7.66685 + 6.807675 + 11.652675 + 20.998575 = 61.689875
     *
     * TargetTeamBpm = 10.875
     * bpmTeamAdj = (TargetTeamBpm - sumRawBpmWeighted) / 5.0
     *            = (10.875 - 61.689875) / 5.0 = -50.814875 / 5.0 = -10.162975 ~ -10.1630
     *
     * sumRawObpmWeighted = (13.2180*0.75) + (8.6868*0.50) + (5.4124*0.75) + (9.7075*0.75) + (5.1471*2.25)
     *                    = 9.9135 + 4.3434 + 4.0593 + 7.280625 + 11.580975 = 37.1778
     * TargetTeamObpm = 0.4375
     * obpmTeamAdj = (TargetTeamObpm - sumRawObpmWeighted) / 5.0
     *             = (0.4375 - 37.1778) / 5.0 = -36.7403 / 5.0 = -7.34806 ~ -7.3481
     *
     * Final Player Values:
     * p1Guard:
     *   BPM = 19.4188 + (-10.1630) = 9.2558
     *   OBPM = 13.2180 + (-7.3481) = 5.8700 (rounded: 5.8700)
     *   DBPM = 9.2558 - 5.8700 = 3.3858
     *   VORP = (9.2558 + 2.0) * 0.75 * (1/82) = 0.1029
     *
     * p2Center:
     *   BPM = 15.3337 + (-10.1630) = 5.1708
     *   OBPM = 8.6868 + (-7.3481) = 1.3387
     *   DBPM = 5.1708 - 1.3387 = 3.8320
     *   VORP = (5.1708 + 2.0) * 0.50 * (1/82) = 0.0437
     */
    it('computes exact hand-derived BPM, OBPM, DBPM, VORP and team adjustments', () => {
      const results = computeTeamBpm([p1Guard, p2Center, f1, f2, f3], team, league);
      const guardRes = results.find((r) => r.playerId === 'p1-guard')!;
      const centerRes = results.find((r) => r.playerId === 'p2-center')!;

      // Reference Player 1: Hand-derived Guard Creator
      expect(guardRes.estPosition).toBeCloseTo(2.183, 3);
      expect(guardRes.estRole).toBeCloseTo(2.4, 2);
      expect(guardRes.rawBpm).toBeCloseTo(19.4188, 3);
      expect(guardRes.rawObpm).toBeCloseTo(13.218, 3);
      expect(guardRes.bpm).toBeCloseTo(9.2558, 3);
      expect(guardRes.obpm).toBeCloseTo(5.87, 2);
      expect(guardRes.dbpm).toBeCloseTo(3.3858, 3);
      expect(guardRes.vorp).toBeCloseTo(0.1029, 3);
      expect(guardRes.metrics.bpmTeamAdj).toBeCloseTo(-10.163, 3);
      expect(guardRes.metrics.obpmTeamAdj).toBeCloseTo(-7.348, 3);
      expect(guardRes.metrics.avgLeadApproximation).toBe('HALF_FINAL_MARGIN');

      // Reference Player 2: Hand-derived Center Rim Protector
      expect(centerRes.estPosition).toBeCloseTo(4.6635, 3);
      expect(centerRes.estRole).toBeCloseTo(3.6469, 3);
      expect(centerRes.rawBpm).toBeCloseTo(15.3337, 3);
      expect(centerRes.rawObpm).toBeCloseTo(8.6868, 3);
      expect(centerRes.bpm).toBeCloseTo(5.1708, 3);
      expect(centerRes.obpm).toBeCloseTo(1.3387, 3);
      expect(centerRes.dbpm).toBeCloseTo(3.832, 3);
      expect(centerRes.vorp).toBeCloseTo(0.0437, 3);
    });
  });

  describe('Mathematical Invariants', () => {
    it('Invariant 1: sum(BPM_i * %Min_i) equals the target team rating within 1e-6', () => {
      const results = computeTeamBpm([p1Guard, p2Center, f1, f2, f3], team, league);

      const targetTeamBpm = Number(results[0]!.metrics.targetTeamBpm);
      const sumBpmWeighted = results.reduce(
        (sum, r) => sum + (r.bpm ?? 0) * r.minutesShare,
        0,
      );

      // Invariant: sum(BPM_i * %Min_i) == targetTeamBpm
      expect(Math.abs(sumBpmWeighted - targetTeamBpm)).toBeLessThan(1e-6);
    });

    it('Invariant 2: sum(OBPM_i * %Min_i) equals the target team OBPM rating within 1e-6', () => {
      const results = computeTeamBpm([p1Guard, p2Center, f1, f2, f3], team, league);

      const targetTeamObpm = Number(results[0]!.metrics.targetTeamObpm);
      const sumObpmWeighted = results.reduce(
        (sum, r) => sum + (r.obpm ?? 0) * r.minutesShare,
        0,
      );

      // Invariant: sum(OBPM_i * %Min_i) == targetTeamObpm
      expect(Math.abs(sumObpmWeighted - targetTeamObpm)).toBeLessThan(1e-6);
    });

    it('Invariant 3: DBPM = BPM - OBPM holds identically for all players', () => {
      const results = computeTeamBpm([p1Guard, p2Center, f1, f2, f3], team, league);

      for (const res of results) {
        if (res.bpm !== null && res.obpm !== null && res.dbpm !== null) {
          expect(Math.abs(res.dbpm - (res.bpm - res.obpm))).toBeLessThan(1e-6);
        }
      }
    });

    it('Invariant 4: a league of average teams yields zero minutes-weighted mean BPM and roughly zero mean BPM', () => {
      // Create a simulated league of 4 average teams (each NetRtg = 0, avgLead = 0, Tm_ORtg = Lg_ORtg)
      const avgTeam1: BpmTeamContext = {
        ...team,
        teamId: 'AVG1',
        pts: 100,
        oppPts: 100,
      };
      const avgTeam2: BpmTeamContext = {
        ...team,
        teamId: 'AVG2',
        pts: 100,
        oppPts: 100,
      };
      const avgLeague: BpmLeagueContext = {
        pts: 1000,
        poss: 1000,
        fga: 850,
        fta: 220,
      };

      const res1 = computeTeamBpm([p1Guard, p2Center, f1, f2, f3], avgTeam1, avgLeague);
      const res2 = computeTeamBpm([p1Guard, p2Center, f1, f2, f3], avgTeam2, avgLeague);
      const allResults = [...res1, ...res2];

      // Total minutes share across the league (each team has 5.0)
      const totalMinShare = allResults.reduce((s, r) => s + r.minutesShare, 0);
      const totalBpmWeighted = allResults.reduce(
        (s, r) => s + (r.bpm ?? 0) * r.minutesShare,
        0,
      );
      const minutesWeightedMeanBpm = totalBpmWeighted / totalMinShare;

      // Unweighted arithmetic mean
      const unweightedMeanBpm =
        allResults.reduce((s, r) => s + (r.bpm ?? 0), 0) / allResults.length;

      // Minutes-weighted mean BPM must be exactly 0 (within floating point precision)
      expect(Math.abs(minutesWeightedMeanBpm)).toBeLessThan(1e-6);

      // Unweighted mean across the roster must be roughly zero (well within [-1.5, +1.5])
      expect(Math.abs(unweightedMeanBpm)).toBeLessThan(1.5);
    });

    it('Invariant 5: returns null for OBPM/DBPM when league context is absent (never invents inputs)', () => {
      // Call without league context
      const resultsWithoutLeague = computeTeamBpm([p1Guard, p2Center], team);
      const res = resultsWithoutLeague[0]!;

      // BPM is valid because team NetRtg is self-contained
      expect(res.bpm).not.toBeNull();
      expect(Number.isFinite(res.bpm)).toBe(true);

      // OBPM and DBPM require league context; must be null with explicit status
      expect(res.obpm).toBeNull();
      expect(res.dbpm).toBeNull();
      expect(res.metrics.status).toBe('MISSING_LEAGUE_CONTEXT');
      expect(res.metrics.obpmTeamAdj).toBe('MISSING_LEAGUE_CONTEXT');
      expect(res.metrics.targetTeamObpm).toBe('MISSING_LEAGUE_CONTEXT');
    });

    it('Invariant 6: handles players with 0 minutes cleanly without NaN or infinite values', () => {
      const dnpPlayer: BpmPlayerInput = {
        playerId: 'dnp',
        minutes: 0,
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

      const results = computeTeamBpm([p1Guard, dnpPlayer], team, league);
      const dnpRes = results.find((r) => r.playerId === 'dnp')!;

      expect(dnpRes.estPosition).toBeNull();
      expect(dnpRes.estRole).toBeNull();
      expect(dnpRes.rawBpm).toBeNull();
      expect(dnpRes.rawObpm).toBeNull();
      expect(dnpRes.bpm).toBeNull();
      expect(dnpRes.obpm).toBeNull();
      expect(dnpRes.dbpm).toBeNull();
      expect(dnpRes.vorp).toBeNull();
      expect(dnpRes.metrics.note).toBe('ZERO_MINUTES');
      expect(dnpRes.metrics.status).toBe('ZERO_MINUTES');
    });

    it('Invariant 7: does not clamp extreme BPMs (preserves real values for consumer checks)', () => {
      const superstar: BpmPlayerInput = {
        playerId: 'superstar',
        minutes: 40,
        pts: 70,
        fgm: 25,
        fga: 30,
        fg3m: 10,
        fg3a: 12,
        ftm: 10,
        fta: 10,
        orb: 5,
        drb: 15,
        ast: 15,
        stl: 5,
        blk: 5,
        tov: 0,
        pf: 1,
      };

      const weakTeammate: BpmPlayerInput = {
        playerId: 'weak',
        minutes: 200,
        pts: 20,
        fgm: 8,
        fga: 30,
        fg3m: 0,
        fg3a: 5,
        ftm: 4,
        fta: 10,
        orb: 2,
        drb: 5,
        ast: 2,
        stl: 1,
        blk: 0,
        tov: 10,
        pf: 15,
      };

      const results = computeTeamBpm([superstar, weakTeammate], team, league);
      const res = results.find((r) => r.playerId === 'superstar')!;

      // Extremely dominant individual performance yields BPM > 20, preserved unclamped
      expect(res.bpm).toBeGreaterThan(20);
      expect(Number.isFinite(res.bpm)).toBe(true);
    });
  });
});
