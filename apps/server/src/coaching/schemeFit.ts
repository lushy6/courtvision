import { ATTRIBUTE_KEYS, type AttributeKey, type OffensiveSystem } from '@nba/schema/enums';
import type { TeamSnapshot, PlayerSimView } from '@nba/engine';
import type { SchemeFitResult } from './types.js';

const attrIndex = new Map(ATTRIBUTE_KEYS.map((k, i) => [k, i]));
export type SchemePlayer = Pick<PlayerSimView, 'playerId' | 'name' | 'positions' | 'attrs' | 'usage'>;

function getAttr(p: SchemePlayer, key: AttributeKey): number {
  const idx = attrIndex.get(key);
  return idx !== undefined && p.attrs.length > idx ? p.attrs[idx]! : 50;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function average(players: readonly SchemePlayer[], value: (p: SchemePlayer) => number, minutes: ReadonlyMap<string, number>): number {
  const weight = (p: SchemePlayer) => minutes.get(p.playerId) ?? 1;
  return players.reduce((sum, p) => sum + value(p) * weight(p), 0) / (players.reduce((sum, p) => sum + weight(p), 0) || 1);
}

interface SchemeProfile {
  baseTempo: number;
  baseThreeBias: number;
  evaluate: (players: readonly SchemePlayer[], minutes: ReadonlyMap<string, number>) => {
    score: number;
    strengths: string[];
    deficits: string[];
  };
}

const SCHEME_PROFILES: Record<OffensiveSystem, SchemeProfile> = {
  PACE_AND_SPACE: {
    baseTempo: 0.04,
    baseThreeBias: 0.05,
    evaluate: (players, minutes) => {
      const top8 = players;
      const avg3 = average(top8, p => (getAttr(p, 'catchShoot3') + getAttr(p, 'pullUp3')) / 2, minutes);
      const avgSpeed = average(top8, p => getAttr(p, 'speed'), minutes);
      const avgOffBall = average(top8, p => getAttr(p, 'offBallMovement'), minutes);

      const strengths: string[] = [];
      const deficits: string[] = [];
      if (avg3 >= 70) strengths.push('Elite perimeter shooting spacing the floor');
      else if (avg3 < 60) deficits.push('Insufficient 3-point shooting to punish defensive help');

      if (avgSpeed >= 70) strengths.push('High transition pace and downhill speed');
      else if (avgSpeed < 60) deficits.push('Lacks transition quickness for high pace');

      const raw = (avg3 * 0.45 + avgSpeed * 0.35 + avgOffBall * 0.2) / 100;
      return { score: clamp(raw, 0.2, 0.9), strengths, deficits };
    },
  },

  FIVE_OUT_MOTION: {
    baseTempo: 0.01,
    baseThreeBias: 0.08,
    evaluate: (players, minutes) => {
      const bigs = players.filter((p) => p.positions.some((pos) => pos === 'C' || pos === 'PF'));
      const bigs3 = bigs.length ? average(bigs, p => getAttr(p, 'catchShoot3'), minutes) : 50;
      const teamIQ = average(players, p => getAttr(p, 'basketballIQ'), minutes);

      const strengths: string[] = [];
      const deficits: string[] = [];
      if (bigs3 >= 68) strengths.push('Stretch bigs capable of opening the entire paint');
      else if (bigs3 < 58) deficits.push('Big men lack reliable outside shooting for 5-out');

      if (teamIQ >= 70) strengths.push('High basketball IQ executing drive-and-kick reads');
      else if (teamIQ < 60) deficits.push('Turnover prone on complicated motion reads');

      const raw = (bigs3 * 0.6 + teamIQ * 0.4) / 100;
      return { score: clamp(raw, 0.2, 0.9), strengths, deficits };
    },
  },

  HELIOCENTRIC_PNR: {
    baseTempo: -0.02,
    baseThreeBias: 0.04,
    evaluate: (players, minutes) => {
      const primary = players.slice().sort((a, b) => b.usage - a.usage)[0];
      const primaryPlaymaking = primary ? (getAttr(primary, 'playmaking') + getAttr(primary, 'ballHandling')) / 2 : 50;
      const primaryUsage = primary ? primary.usage : 20;
      const shooters = players.filter((p) => p !== primary).slice(0, 6);
      const avg3 = average(shooters, p => getAttr(p, 'catchShoot3'), minutes);

      const strengths: string[] = [];
      const deficits: string[] = [];
      if (primary && primaryPlaymaking >= 78 && primaryUsage >= 25) {
        strengths.push(`Elite focal engine in ${primary.name} driving entire offense`);
      } else {
        deficits.push('Lacks a dominant primary engine capable of high usage creation');
      }

      if (avg3 >= 70) strengths.push('Reliable catch-and-shoot targets punishing help');
      else if (avg3 < 60) deficits.push('Supporting cast struggles to knock down open kickouts');

      const raw = (primaryPlaymaking * 0.55 + avg3 * 0.45) / 100;
      return { score: clamp(raw, 0.2, 0.9), strengths, deficits };
    },
  },

  SPREAD_PNR: {
    baseTempo: 0.00,
    baseThreeBias: 0.03,
    evaluate: (players, minutes) => {
      const guards = players.filter((p) => p.positions.some((pos) => pos === 'PG' || pos === 'SG'));
      const leadGuard = guards.sort((a, b) => getAttr(b, 'playmaking') - getAttr(a, 'playmaking'))[0];
      const bigs = players.filter((p) => p.positions.some((pos) => pos === 'C' || pos === 'PF'));
      const rollMan = bigs.sort((a, b) => (getAttr(b, 'screenSetting') + getAttr(b, 'rimFinishing')) - (getAttr(a, 'screenSetting') + getAttr(a, 'rimFinishing')))[0];

      const pnrPlaymaking = leadGuard ? getAttr(leadGuard, 'playmaking') : 50;
      const pnrRoll = rollMan ? (getAttr(rollMan, 'screenSetting') + getAttr(rollMan, 'rimFinishing')) / 2 : 50;

      const strengths: string[] = [];
      const deficits: string[] = [];
      if (pnrPlaymaking >= 75) strengths.push('Deft pick-and-roll ball handling and passing');
      else deficits.push('Ball handlers struggle against aggressive drop/blitz coverages');

      if (pnrRoll >= 72) strengths.push('Athletic vertical roll threat drawing rim gravity');
      else deficits.push('Screeners lack vertical pop or screen-setting solidity');

      const raw = (pnrPlaymaking * 0.5 + pnrRoll * 0.5) / 100;
      return { score: clamp(raw, 0.2, 0.9), strengths, deficits };
    },
  },

  GRIT_AND_GRIND: {
    baseTempo: -0.05,
    baseThreeBias: -0.06,
    evaluate: (players, minutes) => {
      const top8 = players;
      const avgStrength = average(top8, p => getAttr(p, 'strength'), minutes);
      const avgReb = average(top8, p => (getAttr(p, 'offRebounding') + getAttr(p, 'defRebounding')) / 2, minutes);
      const avgPost = average(top8, p => getAttr(p, 'postScoring'), minutes);

      const strengths: string[] = [];
      const deficits: string[] = [];
      if (avgStrength >= 70 && avgReb >= 68) strengths.push('Bruising interior physicality dominating paint and boards');
      else deficits.push('Lacks requisite muscle and rebounding to enforce halfcourt grind');

      const raw = (avgStrength * 0.4 + avgReb * 0.4 + avgPost * 0.2) / 100;
      return { score: clamp(raw, 0.2, 0.9), strengths, deficits };
    },
  },

  PRINCETON: {
    baseTempo: -0.03,
    baseThreeBias: 0.02,
    evaluate: (players, minutes) => {
      const top8 = players;
      const avgPass = average(top8, p => getAttr(p, 'playmaking'), minutes);
      const avgIQ = average(top8, p => (getAttr(p, 'basketballIQ') + getAttr(p, 'shotIQ')) / 2, minutes);
      const avgCut = average(top8, p => getAttr(p, 'offBallMovement'), minutes);

      const strengths: string[] = [];
      const deficits: string[] = [];
      if (avgPass >= 68 && avgIQ >= 70) strengths.push('Surgical backdoor cutting and ball-reversal discipline');
      else deficits.push('Stagnant ball movement and missed timing on backdoor cuts');

      const raw = (avgPass * 0.35 + avgIQ * 0.35 + avgCut * 0.3) / 100;
      return { score: clamp(raw, 0.2, 0.9), strengths, deficits };
    },
  },

  TRIANGLE: {
    baseTempo: -0.04,
    baseThreeBias: -0.04,
    evaluate: (players, minutes) => {
      const top8 = players;
      const avgMid = average(top8, p => getAttr(p, 'midRange'), minutes);
      const avgPost = average(top8, p => getAttr(p, 'postScoring'), minutes);
      const avgIQ = average(top8, p => getAttr(p, 'basketballIQ'), minutes);

      const strengths: string[] = [];
      const deficits: string[] = [];
      if (avgPost >= 65 && avgMid >= 65) strengths.push('Reliable mid-post anchors executing triple-threat pinches');
      else deficits.push('Lacks post scoring gravity to operate triangle pinch-post sets');

      const raw = (avgPost * 0.4 + avgMid * 0.35 + avgIQ * 0.25) / 100;
      return { score: clamp(raw, 0.2, 0.9), strengths, deficits };
    },
  },

  POINT_FORWARD_HUB: {
    baseTempo: 0.00,
    baseThreeBias: 0.02,
    evaluate: (players, minutes) => {
      const forwards = players.filter((p) => p.positions.some((pos) => pos === 'SF' || pos === 'PF'));
      const leadForward = forwards.sort((a, b) => getAttr(b, 'playmaking') - getAttr(a, 'playmaking'))[0];
      const forwardPlaymaking = leadForward ? getAttr(leadForward, 'playmaking') : 45;
      const shooters = players.filter((p) => p !== leadForward).slice(0, 6);
      const avg3 = average(shooters, p => getAttr(p, 'catchShoot3'), minutes);

      const strengths: string[] = [];
      const deficits: string[] = [];
      if (leadForward && forwardPlaymaking >= 72) strengths.push(`Point forward orchestration from ${leadForward.name}`);
      else deficits.push('Lacks an oversized forward with dynamic court vision');

      const raw = (forwardPlaymaking * 0.6 + avg3 * 0.4) / 100;
      return { score: clamp(raw, 0.2, 0.9), strengths, deficits };
    },
  },

  READ_AND_REACT: {
    baseTempo: 0.00,
    baseThreeBias: 0.00,
    evaluate: (players, minutes) => {
      const top8 = players;
      const avgIQ = average(top8, p => getAttr(p, 'basketballIQ'), minutes);
      const avgComposure = average(top8, p => getAttr(p, 'composure'), minutes);

      const strengths: string[] = [];
      const deficits: string[] = [];
      if (avgIQ >= 68) strengths.push('Adaptive situational reads minimizing unforced turnovers');
      else deficits.push('Hesitation on open reads leading to late shot clock possessions');

      const raw = (avgIQ * 0.6 + avgComposure * 0.4) / 100;
      return { score: clamp(raw, 0.2, 0.9), strengths, deficits };
    },
  },

  ISO_BALL: {
    baseTempo: -0.02,
    baseThreeBias: -0.02,
    evaluate: (players, minutes) => {
      const top3Scorers = players.slice().sort((a, b) => {
        const scoreB = getAttr(b, 'pullUp3') + getAttr(b, 'midRange') + getAttr(b, 'rimFinishing');
        const scoreA = getAttr(a, 'pullUp3') + getAttr(a, 'midRange') + getAttr(a, 'rimFinishing');
        return scoreB - scoreA;
      }).slice(0, 3);

      const avgIsoSkill = average(top3Scorers, p => (getAttr(p, 'pullUp3') + getAttr(p, 'midRange') + getAttr(p, 'rimFinishing')) / 3, minutes);

      const strengths: string[] = [];
      const deficits: string[] = [];
      if (avgIsoSkill >= 75) strengths.push('Lethal one-on-one shot creators breaking down tight coverage');
      else deficits.push('Shot creators lack individual separation against set defenses');

      const raw = avgIsoSkill / 100;
      return { score: clamp(raw, 0.2, 0.9), strengths, deficits };
    },
  },
};

/** Scout a player's own role without penalizing them for missing teammates in a roster formula. */
export function scoutSchemeStars(player: SchemePlayer, scheme: OffensiveSystem): number {
  const attr = (key: AttributeKey) => getAttr(player, key);
  const big = player.positions.some(pos => pos === 'PF' || pos === 'C');
  const guard = player.positions.some(pos => pos === 'PG' || pos === 'SG');
  const forward = player.positions.some(pos => pos === 'SF' || pos === 'PF');
  const spacing = attr('catchShoot3');
  let score: number;
  switch (scheme) {
    case 'FIVE_OUT_MOTION': score = spacing * 0.6 + attr('basketballIQ') * 0.4; break;
    case 'HELIOCENTRIC_PNR': score = guard ? Math.max((attr('playmaking') + attr('ballHandling')) / 2, spacing) : spacing; break;
    case 'SPREAD_PNR': score = Math.max(guard ? attr('playmaking') : spacing, big ? (attr('screenSetting') + attr('rimFinishing')) / 2 : spacing); break;
    case 'POINT_FORWARD_HUB': score = forward ? Math.max(attr('playmaking'), spacing) : spacing; break;
    default: score = (SCHEME_PROFILES[scheme] ?? SCHEME_PROFILES.READ_AND_REACT).evaluate([player], new Map()).score * 100;
  }
  return clamp(Math.round((score - 30) / 10), 1, 5);
}

/**
 * Evaluates how well a roster fits a specific offensive system.
 * Returns normalized score (0.0 to 1.0, 0.5 = neutral baseline) and bounded tactical modifiers.
 */
export function calculateSchemeFit(players: readonly PlayerSimView[], scheme: OffensiveSystem, rotation?: TeamSnapshot['rotation']): SchemeFitResult {
  const profile = SCHEME_PROFILES[scheme] ?? SCHEME_PROFILES.READ_AND_REACT;
  const minutes = new Map(rotation?.players.map(p => [p.playerId, p.targetMinutes]));
  const selected = rotation ? players.filter(p => p.available && (minutes.get(p.playerId) ?? 0) > 0)
    .sort((a, b) => minutes.get(b.playerId)! - minutes.get(a.playerId)! || a.playerId.localeCompare(b.playerId)) : players;
  const evalResult = profile.evaluate(selected, minutes);

  const fitScore = Math.round(evalResult.score * 1000) / 1000;
  // Bounded modifiers: bonuses and penalties never overwhelm core ratings
  const fitDelta = fitScore - 0.5; // [-0.3, +0.4]

  const tempoModifier = Math.round(clamp(profile.baseTempo + fitDelta * 0.05, -0.08, 0.08) * 1000) / 1000;
  const threePointModifier = Math.round(clamp(profile.baseThreeBias + fitDelta * 0.06, -0.10, 0.10) * 1000) / 1000;
  const efficiencyModifier = Math.round(clamp(fitDelta * 0.05, -0.03, 0.03) * 1000) / 1000;

  return {
    scheme,
    fitScore,
    tempoModifier,
    threePointModifier,
    efficiencyModifier,
    strengths: evalResult.strengths,
    deficits: evalResult.deficits,
  };
}
