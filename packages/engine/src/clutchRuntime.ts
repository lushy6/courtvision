import { shouldAttemptTwoForOne } from './clutchPolicies.js';
import { effective, emit, type GameState, type PlayerState, type TeamState } from './gameState.js';

/**
 * League Rule 5 VI: seven regulation, at most four in Q4, two per overtime.
 * https://official.nba.com/rule-no-5-scoring-and-timing/
 * This possession model omits mandatory/media timeout scheduling. Accordingly its
 * late Q4 cap is applied at 3:00, without the second-mandatory-timeout exception.
 */
export function startClutchPeriod(s: GameState): void {
  s.inboundTeam = undefined; s.inboundTouched = false; s.activeOffense = undefined;
  for (const team of s.teams) {
    if (s.period > 4) team.timeoutsRemaining = 2;
    else if (s.period === 4) team.timeoutsRemaining = Math.min(team.timeoutsRemaining, 4);
    team.lateTimeoutCapApplied = false;
  }
}

function capLateTimeouts(s: GameState): void {
  if (s.period !== 4 || s.clock > 1800) return;
  for (const team of s.teams) if (!team.lateTimeoutCapApplied) {
    team.timeoutsRemaining = Math.min(team.timeoutsRemaining, 2);
    team.lateTimeoutCapApplied = true;
  }
}

function atoTarget(offense: TeamState): PlayerState | undefined {
  let best: PlayerState | undefined;
  let bestClutch = -Infinity;
  for (const p of offense.court) {
    if (!p.view.available || p.log.fouledOut) continue;
    if (p.view.playerId === offense.clutch.atoPrimaryTargetPlayerId) return p;
    const clutch = effective(p, 'clutch');
    if (clutch > bestClutch || clutch === bestClutch && best !== undefined && p.view.playerId < best.view.playerId) {
      best = p; bestClutch = clutch;
    }
  }
  return best;
}

/**
 * Begin a chance with real possession/inbound state. The coach spends a remaining
 * timeout on a late dead-ball possession when tied or trailing by up to five.
 * The returned target applies only to this actual out-of-timeout chance.
 * Timeout duration is wall time; neither game nor shot clock advances here.
 */
export function prepareClutchChance(s: GameState, offense: TeamState, defense: TeamState): PlayerState | undefined {
  s.activeOffense = offense;
  s.inboundTouched = false;
  s.inboundTeam = s.source === 'INBOUND' ? offense : undefined;
  capLateTimeouts(s);
  const deficit = defense.log.pts - offense.log.pts;
  if (!s.inboundTeam || s.period < 4 || s.clock <= 0 || s.clock > 1200 || deficit < 0 || deficit > 5 || offense.timeoutsRemaining <= 0) return undefined;
  const target = atoTarget(offense);
  offense.timeoutsRemaining--;
  offense.timeoutsUsed++;
  emit(s, 'TIMEOUT', offense, 'Clutch timeout: organize an out-of-timeout play', target, 0, undefined, { timeoutType: 'FULL' });
  return target;
}

/**
 * Explicitly record the receiver touching the inbound, once per throw-in. The
 * pass/touch is simplified to the current decisecond; subsequent play runs clock.
 * Rule 12 B X: deliberate contact is directed at this live ball carrier, never
 * an away-from-play recipient before release (which would award FT + possession).
 * https://official.nba.com/rule-no-12-fouls-and-penalties/
 */
export function touchInbound(s: GameState): void {
  if (!s.inboundTeam || s.inboundTouched || s.clock <= 0) return;
  s.inboundTouched = true;
  emit(s, 'INBOUND_TOUCH', s.inboundTeam, 'Inbound pass touched inbounds');
}

export function isTwoForOne(s: GameState, offense: TeamState): boolean {
  return shouldAttemptTwoForOne(offense.clutch.twoForOne, s.clock);
}

/** Allocation-free hot check, using the resolved policy and actual timeout stock. */
export function shouldIntentionallyFoulUpThree(s: GameState, defense: TeamState, offense: TeamState, clockDs = s.clock): boolean {
  const policy = defense.clutch.foulUpThree;
  return policy !== 'NEVER' && s.period >= 4 && clockDs > 0 && clockDs < 70
    && defense.log.pts - offense.log.pts === 3
    && s.activeOffense === offense && s.inboundTeam === offense && s.inboundTouched === true
    && (policy === 'ALWAYS' || offense.timeoutsRemaining === 0);
}
