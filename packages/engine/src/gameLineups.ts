import { emit, type GameState, type PlayerState, type TeamState } from './gameState.js';
import { foulCaution } from './schemeTactics.js';

export function closeStint(s: GameState, t: TeamState): void {
  if (!t.stint) return;
  t.stint.endClockDs = s.clock;
  if (t.stint.startClockDs !== s.clock || t.stint.pointsFor || t.stint.pointsAgainst) s.result.stints.push(t.stint);
  t.stint = undefined;
}
export function openStint(s: GameState, t: TeamState): void {
  t.stint = { teamId: t.view.id, period: s.period, startClockDs: s.clock, endClockDs: s.clock,
    playerIds: t.court.map(p => p.view.playerId), pointsFor: 0, pointsAgainst: 0 };
}

/** Called only at period breaks, fouls and dead-ball violations, never a live rebound/made FG. */
export function rotate(s: GameState, locked?: PlayerState, mandatoryOnly = false): void {
  for (const t of s.teams) {
    const available = t.players.filter(p => p.view.available && !p.log.fouledOut);
    const planned = available.filter(p => p.target > 0);
    // Unplanned/zero-target reserves are emergency replacements, not normal rotation options.
    const eligible = [...planned, ...available.filter(p => p.target === 0).slice(0, Math.max(0, 5 - planned.length))];
    // Rule 3: a sixth-foul player already on court remains if no replacement exists.
    const exceptions = t.court.filter(p => p.view.available && p.log.fouledOut);
    const pool = [...eligible, ...exceptions.slice(0, Math.max(0, 5 - eligible.length))];
    // Ranked once per player, not once per comparison: nothing the rank reads changes during the sort.
    const policy = t.scheme.foulTrouble;
    for (const p of pool) {
      const targetShare = p.target / 48;
      const deficit = targetShare * s.elapsed - p.log.courtTimeDs;
      const continuity = t.court.includes(p) ? 450 : 0;
      const caution = foulCaution(policy, p.log.pf, s.period, s.clock);
      p.rank = deficit + (p.energy - 80) * 35 + continuity - caution;
    }
    pool.sort((a, b) => b.rank - a.rank || (a.view.playerId < b.view.playerId ? -1 : 1));
    const periodBreak = s.clock === (s.period <= 4 ? 7200 : 3000);
    const preserved = t.court.filter(p => pool.includes(p) && (p === locked || (!periodBreak && s.elapsed - p.enteredAtDs < 1200)));
    if (locked && pool.includes(locked) && !preserved.includes(locked)) preserved.push(locked);
    let next = [...preserved, ...pool.filter(p => !preserved.includes(p)).slice(0, 5 - preserved.length)];
    if (mandatoryOnly) {
      next = t.court.filter(p => pool.includes(p));
      next.push(...pool.filter(p => !next.includes(p)).slice(0, 5 - next.length));
    }
    if (!mandatoryOnly) next = coverPositions(next, pool, locked);
    if (next.length !== 5) throw new Error('Simulation cannot form legal five-player lineup');
    if (next.every(p => t.court.includes(p))) continue;
    closeStint(s, t);
    const out = t.court.filter(p => !next.includes(p));
    const incoming = next.filter(p => !t.court.includes(p));
    for (const p of incoming) p.enteredAtDs = s.elapsed;
    t.court = next;
    openStint(s, t);
    incoming.forEach((p, i) =>
      emit(s, 'SUBSTITUTION', t, `${p.view.name} enters for ${out[i]!.view.name}`, p, 0, out[i], {
        subInId: p.view.playerId,
        subOutId: out[i]!.view.playerId,
        lineup: next.map(player => player.view.playerId),
      }),
    );
  }
}

/** Cover a guard and a big when the eligible roster can supply them. */
function coverPositions(lineup: PlayerState[], pool: PlayerState[], locked?: PlayerState): PlayerState[] {
  const isGuard = (p: PlayerState) => p.view.positions.some(pos => pos === 'PG' || pos === 'SG');
  const isBig = (p: PlayerState) => p.view.positions.some(pos => pos === 'PF' || pos === 'C');
  for (const role of [isGuard, isBig]) {
    if (lineup.some(role)) continue;
    const candidate = pool.find(p => role(p) && !lineup.includes(p));
    if (!candidate) continue;
    const otherRole = role === isGuard ? isBig : isGuard;
    const replace = [...lineup].reverse().find(p => p !== locked && (!otherRole(p) || lineup.filter(otherRole).length > 1));
    if (replace) lineup = lineup.map(p => p === replace ? candidate : p);
  }
  return lineup;
}
