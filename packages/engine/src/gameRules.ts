import { sigmoid } from '@nba/core';
import { effective, emit, score, stat, z, type GameState, type PlayerState, type TeamState } from './gameState.js';
import { rotate } from './gameLineups.js';
import { offReboundFactor } from './playoffEffects.js';
import { grudgeFreeThrowFactor } from './atmosphereEffects.js';

/** League Rule 12-B-V: fifth quarter / fourth OT foul, or second foul in last two minutes. */
export function inPenalty(t: TeamState, period: number): boolean {
  return t.periodFouls >= (period <= 4 ? 5 : 4) || t.lastTwoFouls >= 2;
}

/** FT attempts never run game clock; only final ordinary misses can be rebounded. */
export function freeThrow(s: GameState, t: TeamState, shooter: PlayerState, technical = false, attempt = 1, ofAttempts = 1): boolean {
  const made = s.rng.chance(sigmoid(1.266 + 0.45 * z(effective(shooter, 'freeThrow'))) * grudgeFreeThrowFactor(s, t, shooter));
  stat(t, shooter, 'fta');
  if (made) { stat(t, shooter, 'ftm'); score(s, t, shooter, 1); }
  emit(
    s,
    'FREE_THROW',
    t,
    `${technical ? 'Technical free throw: ' : ''}${shooter.view.name} ${made ? 'makes' : 'misses'}`,
    shooter,
    Number(made),
    undefined,
    {
      made,
      technical,
      attempt,
      ofAttempts,
    },
  );
  return made;
}

/** Returns whether a shortage technical was assessed. Offensive fouls ordinarily do not enter bonus. */
export function foul(s: GameState, t: TeamState, p: PlayerState, opponent: TeamState, offensive: boolean, description: string, locked?: PlayerState): void {
  stat(t, p, 'pf');
  const shortage = p.log.pf >= 6 && !t.players.some(candidate => candidate.view.available && !candidate.log.fouledOut && !t.court.includes(candidate));
  if (!offensive || shortage) { t.periodFouls++; if (s.clock <= 1200) t.lastTwoFouls++; }
  if (p.log.pf >= 6) p.log.fouledOut = true;
  const foulType: 'OFFENSIVE' | 'SHOOTING' | 'PERSONAL' | 'TECHNICAL' | 'DEFENSIVE_SHORTAGE' =
    shortage ? 'DEFENSIVE_SHORTAGE' : offensive ? 'OFFENSIVE' : description.includes('Shooting foul') ? 'SHOOTING' : 'PERSONAL';
  emit(s, 'FOUL', t, description, p, 0, locked, {
    foulType,
    fouledPlayerId: locked?.view.playerId,
    isOffensive: offensive,
    isShooting: description.includes('Shooting foul'),
  });
  const technicalShooter = [...opponent.court].sort((a, b) => effective(b, 'freeThrow') - effective(a, 'freeThrow'))[0]!;
  // Mandatory disqualification replacement occurs before free throws; shooter remains on court.
  rotate(s, locked, true);
  if (shortage) {
    t.log.foulLimitExceptions++;
    freeThrow(s, opponent, technicalShooter, true, 1, 1);
  }
}

/** Individual rebound attribution, with defensive positioning advantage. No rebound is invented after the horn. */
export function rebound(s: GameState, offense: TeamState, defense: TeamState, free = false, hitRim = true): boolean {
  if (s.clock === 0) return false;
  const candidates = [...offense.court, ...defense.court];
  const weights = candidates.map((p, i) => {
    const attacking = i < 5;
    const ability = effective(p, attacking ? 'offRebounding' : 'defRebounding');
    // Positive bounded weights approximate the draft log-weight model without global math.
    return Math.max(0.1, 1 + z(ability) * 0.22 + (p.view.heightIn - 78) * 0.04) * (attacking ? offReboundFactor(s) * offense.scheme.ownOffRebound : free ? 6 : s.profile.defensiveReboundWeight * defense.scheme.defRebound);
  });
  const index = s.rng.weightedIndex(weights);
  const offensive = index < 5;
  s.source = offensive ? 'OREB' : 'DREB';
  const team = offensive ? offense : defense;
  const p = candidates[index]!;
  stat(team, p, offensive ? 'orb' : 'drb');
  if (offensive && hitRim) s.shotClock = 140;
  emit(s, 'REBOUND', team, `${p.view.name} ${offensive ? 'offensive' : 'defensive'} rebound`, p, 0, undefined, {
    reboundType: offensive ? 'OFFENSIVE' : 'DEFENSIVE',
  });
  return offensive;
}

export function freeThrows(s: GameState, offense: TeamState, defense: TeamState, shooter: PlayerState, count: number): boolean {
  let made = false;
  for (let i = 0; i < count; i++) {
    // Rule 3 V-9: optional substitutions are allowed before the final live free throw.
    if (i === count - 1) rotate(s, shooter);
    made = freeThrow(s, offense, shooter, false, i + 1, count);
  }
  return !made && rebound(s, offense, defense, true);
}
