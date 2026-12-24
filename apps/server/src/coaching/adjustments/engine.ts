import { deriveSeed, Rng } from '@nba/core';
import {
  isTacticalLever, RECENT_REVIEWS, snapshotDelta,
  type ActiveAdjustment, type AdjustmentEvent, type Lever, type LeverValue, type PendingSuggestion, type TeamAdjustmentState, type TeamStatSnapshot,
} from './state.js';

/**
 * In-season coaching adjustments — the weekly review (Step 2). Pure and deterministic: every input is passed
 * in, randomness comes only from an isolated stream `hash(saveSeed, season, weekIndex, teamId)`, so a review
 * never moves the injury, development, trade or game streams. Every threshold below is a labelled GAME
 * convention (standing policy A1), tuned for plausibility, not sourced.
 *
 * Rules (user-locked 2026-11-18):
 *  - at most one tactical lever (TEMPO, SHOT_MIX, PNR_COVERAGE, PNR_HUNT, HELP, TRANSITION) and one rotation lever
 *    (ROTATION_SIZE, AGE_TILT) change per review, the largest deviation first;
 *  - a change is a delta on the coach's immutable base plan, never more than one step from it;
 *  - a change is locked for `lockDays` and needs `minGames` games of evidence since it was applied, then it is
 *    judged ONLY on games since it was applied: kept while it works, flipped on a counter-trigger, reverted when
 *    the team still underperforms;
 *  - a fundamental roster change (top-3 minutes player injured/returned, a ≥15 MPG player traded) bypasses the
 *    lock and evidence requirements for that review;
 *  - no review after the team's regular season: its active deltas freeze as the postseason baseline.
 */
export const ADJUSTMENT_RULES = {
  version: 1,
  lockDays: 14,
  minGames: 5,
  /** Base trigger score a deviation must exceed; scaled by the coach's adaptivity (0.5–0.85). */
  threshold: 1,
  /** High-ego (≥70), non-adaptable coaches need this much more evidence to leave their pace/shot identity. */
  egoResistance: 1.5,
  egoMinimum: 70,
  /** ± fraction of jitter on the threshold from the isolated stream, so equal coaches do not move in lockstep. */
  jitter: 0.1,
  /** Rates are judged against the league; these widths turn a gap into a score of 1. */
  width: { tov: 0.012, three: 0.035, threePct: 0.025, net: 4, ortg: 3, oppThree: 0.03, drtg: 3 },
  /** A kept change: the team's net rating since the change is at least this, or the trigger metric normalized. */
  keepNet: 0,
  /** A reverted change: the team's net rating since the change is below this. */
  revertNet: -2,
  rotation: { minDepth: 8, maxDepth: 11 },
  ageTilt: { contenderWinPct: 0.55, outOfRaceWinPct: 0.4 },
} as const;

export type TempoStep = 'VERY_SLOW' | 'SLOW' | 'NORMAL' | 'FAST' | 'VERY_FAST';
export interface CoachBase {
  staffId: string | null;
  adaptivity: number;
  ego: number;
  adaptable: boolean;
  tacticalOffense: number;
  tempo: TempoStep;
  shotProfile: number;
  pnrCoverage: 'DROP' | 'SWITCH_ALL' | 'BLITZ_AND_RECOVER' | 'ICE_SIDE_PNR' | 'HIGH_HEDGE';
  pnrHunt: boolean;
  /** Absent means STANDARD. */
  helpPolicy?: 'STANDARD' | 'LOW_MAN_TAG' | 'NAIL_HELP' | 'STAY_HOME';
  transitionPolicy?: 'STANDARD' | 'PUSH' | 'SET';
  rotationDepth: number;
  youthTrust: number;
}
export interface LeagueRates { tovRate: number; threeRate: number; threePct: number; ortg: number; drtg: number; oppThreeRate: number }
export interface ReviewInput {
  saveSeed: number; season: number; weekIndex: number; date: string; teamId: string;
  coach: CoachBase;
  /** Cumulative regular-season totals today. */
  now: TeamStatSnapshot;
  league: LeagueRates;
  state: TeamAdjustmentState;
  rosterSignature: string;
  /** A top-3 minutes player went out multi-week or returned, or a ≥15 MPG player left: bypass the lock and evidence rules. */
  rosterChanged: boolean;
  /** All of the team's regular-season games are final: freeze instead of reviewing. */
  regularSeasonOver: boolean;
  /** After the All-Star break (age tilt for teams out of the race). */
  afterAllStar: boolean;
  /** AUTO applies; SUGGEST (full-GM user team) only proposes one tactical lever. */
  mode: 'AUTO' | 'SUGGEST';
  /** Levers the user locked (shared control): never changed by the coach. */
  locked: ReadonlySet<Lever>;
}
export interface ReviewResult { state: TeamAdjustmentState; events: AdjustmentEvent[] }

interface Rates { gp: number; tovRate: number; threeRate: number; threePct: number; ortg: number; drtg: number; net: number; oppThreeRate: number; oppThreePct: number; winPct: number }
export function rates(s: TeamStatSnapshot): Rates {
  const poss = Math.max(1, s.poss);
  const ortg = s.pts / poss * 100, drtg = s.oppPts / poss * 100;
  return { gp: s.gp, tovRate: s.tov / poss, threeRate: s.fg3a / Math.max(1, s.fga), threePct: s.fg3m / Math.max(1, s.fg3a),
    ortg, drtg, net: ortg - drtg, oppThreeRate: s.oppFg3a / Math.max(1, s.oppFga), oppThreePct: s.oppFg3m / Math.max(1, s.oppFg3a), winPct: s.w / Math.max(1, s.w + s.l) };
}

interface Candidate { lever: Lever; value: LeverValue; score: number; trigger: string; reason: string }
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const fmt = (x: number) => (x >= 0 ? '+' : '') + x.toFixed(1);

/** Each coach has his own answer to a team that lives at the arc (stable per coach, not random per week). */
const PERIMETER = ['SWITCH_ALL', 'HIGH_HEDGE', 'ICE_SIDE_PNR'] as const;
const PERIMETER_REASON: Readonly<Record<(typeof PERIMETER)[number], string>> = { SWITCH_ALL: 'Switching everything', HIGH_HEDGE: 'Hedging high on the ball', ICE_SIDE_PNR: 'Icing side pick-and-rolls' };
export function perimeterCoverage(base: CoachBase): (typeof PERIMETER)[number] {
  let h = 2166136261;
  for (const ch of base.staffId ?? 'staff') h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  const options = PERIMETER.filter(c => c !== base.pnrCoverage);
  return options[(h >>> 0) % options.length]!;
}

/** Every lever move the evidence supports right now, with its deviation score (larger = stronger case). */
export function candidates(r: Rates, lg: LeagueRates, base: CoachBase, afterAllStar: boolean, seasonWinPct: number): Candidate[] {
  const W = ADJUSTMENT_RULES.width, out: Candidate[] = [];
  // TEMPO — careless and losing: slow down; secure but stagnant half-court offense: push the pace.
  // Both directions need a clear signal and a losing team, so pace does not drift one way league-wide.
  if (r.tovRate > lg.tovRate + W.tov && r.net < 0) out.push({ lever: 'TEMPO', value: -1, score: (r.tovRate - lg.tovRate) / W.tov + -r.net / W.net / 2,
    trigger: 'TURNOVERS_LOSING', reason: `Slowing the pace: turnovers on ${pct(r.tovRate)} of possessions (league ${pct(lg.tovRate)}) with a ${fmt(r.net)} net rating.` });
  if (r.ortg < lg.ortg - W.ortg / 2 && r.tovRate <= lg.tovRate + W.tov / 2 && r.net < 0) out.push({ lever: 'TEMPO', value: 1, score: (lg.ortg - r.ortg) / W.ortg + -r.net / W.net / 2,
    trigger: 'STAGNANT_OFFENSE', reason: `Pushing the pace: the half-court offense is stalling (${r.ortg.toFixed(1)} offensive rating, league ${lg.ortg.toFixed(1)}) while protecting the ball.` });
  // SHOT_MIX — hot and under-shooting threes: let it fly; cold while relying on them: attack the paint.
  if (r.threePct > lg.threePct + W.threePct && r.threeRate < lg.threeRate) out.push({ lever: 'SHOT_MIX', value: 1, score: (r.threePct - lg.threePct) / W.threePct + (lg.threeRate - r.threeRate) / W.three,
    trigger: 'HOT_FROM_THREE', reason: `More threes: shooting ${pct(r.threePct)} from deep (league ${pct(lg.threePct)}) on a below-average share of attempts.` });
  if (r.threePct < lg.threePct - W.threePct && r.threeRate >= lg.threeRate) out.push({ lever: 'SHOT_MIX', value: -1, score: (lg.threePct - r.threePct) / W.threePct + (r.threeRate - lg.threeRate) / W.three,
    trigger: 'COLD_FROM_THREE', reason: `Attacking the paint: ${pct(r.threePct)} from three (league ${pct(lg.threePct)}) on a heavy diet of attempts.` });
  // PNR_COVERAGE — opponents living at the arc: switch everything; a leaky defense that is not giving up threes: drop and protect the rim.
  const perimeter = perimeterCoverage(base);
  if (r.oppThreeRate > lg.oppThreeRate + W.oppThree && base.pnrCoverage !== perimeter) out.push({ lever: 'PNR_COVERAGE', value: perimeter, score: (r.oppThreeRate - lg.oppThreeRate) / W.oppThree + Math.max(0, r.drtg - lg.drtg) / W.drtg / 2,
    trigger: 'OPPONENT_THREES', reason: `${PERIMETER_REASON[perimeter]}: opponents take ${pct(r.oppThreeRate)} of their shots from three (league ${pct(lg.oppThreeRate)}).` });
  if (r.drtg > lg.drtg + W.drtg && r.oppThreeRate <= lg.oppThreeRate && base.pnrCoverage !== 'DROP') out.push({ lever: 'PNR_COVERAGE', value: 'DROP', score: (r.drtg - lg.drtg) / W.drtg,
    trigger: 'INTERIOR_DEFENSE', reason: `Dropping the big to protect the rim: a ${r.drtg.toFixed(1)} defensive rating (league ${lg.drtg.toFixed(1)}) without giving up threes.` });
  // PNR_HUNT — a struggling offense under a coach who can design it starts hunting the weakest defender.
  // Hunting lengthens possessions, so only a clearly broken offense under a strong play-caller turns it on.
  if (!base.pnrHunt && r.ortg < lg.ortg - W.ortg && r.net < 0 && base.tacticalOffense >= 70) out.push({ lever: 'PNR_HUNT', value: true, score: (lg.ortg - r.ortg) / W.ortg - 0.5 + (base.tacticalOffense - 70) / 60,
    trigger: 'HUNT_MISMATCHES', reason: `Hunting the weakest perimeter defender in pick-and-roll to jump-start a ${r.ortg.toFixed(1)} offense.` });
  // HELP — shooters burning a leaky defense: stay home; a leaky defense the three does not explain: help at the nail.
  if (r.oppThreePct > lg.threePct + W.threePct && r.drtg > lg.drtg) out.push({ lever: 'HELP', value: 'STAY_HOME', score: (r.oppThreePct - lg.threePct) / W.threePct + (r.drtg - lg.drtg) / W.drtg / 2,
    trigger: 'OPPONENT_SHOOTING', reason: `Staying home on shooters: opponents make ${pct(r.oppThreePct)} of their threes (league ${pct(lg.threePct)}).` });
  if (r.drtg > lg.drtg + W.drtg && r.oppThreeRate <= lg.oppThreeRate && r.oppThreePct <= lg.threePct) out.push({ lever: 'HELP', value: 'NAIL_HELP', score: (r.drtg - lg.drtg) / W.drtg,
    trigger: 'DRIVING_LANES', reason: `Helping at the nail to close driving lanes: a ${r.drtg.toFixed(1)} defensive rating (league ${lg.drtg.toFixed(1)}) that outside shooting does not explain.` });
  // TRANSITION — a secure but stagnant offense runs for easier looks. The coach never picks SET on his own: it
  // lengthens half-court possessions far more than PUSH shortens them and dragged league pace and scoring down
  // about 1.5% in full-season checks. The GM can still choose it.
  if (r.ortg < lg.ortg - W.ortg && r.tovRate <= lg.tovRate && r.net < 0) out.push({ lever: 'TRANSITION', value: 'PUSH', score: (lg.ortg - r.ortg) / W.ortg,
    trigger: 'NEEDS_EASY_BASKETS', reason: `Running after stops for easier looks: a ${r.ortg.toFixed(1)} offensive rating (league ${lg.ortg.toFixed(1)}) while protecting the ball.` });
  // ROTATION_SIZE — a slumping team leans on its best players; a comfortable one spreads the load.
  if (r.net < -W.net) out.push({ lever: 'ROTATION_SIZE', value: -1, score: -r.net / W.net, trigger: 'SLUMP_TIGHTEN',
    reason: `Tightening the rotation to lean on the best players during a ${fmt(r.net)} stretch.` });
  if (r.net > W.net && afterAllStar) out.push({ lever: 'ROTATION_SIZE', value: 1, score: r.net / W.net, trigger: 'REST_LOAD',
    reason: `Spreading minutes to rest the core: a comfortable ${fmt(r.net)} stretch after the All-Star break.` });
  // AGE_TILT — contenders in a slump trust veterans; teams out of the race after the break develop youth.
  const T = ADJUSTMENT_RULES.ageTilt;
  if (seasonWinPct >= T.contenderWinPct && r.net < -W.net / 2) out.push({ lever: 'AGE_TILT', value: -1, score: (seasonWinPct - T.contenderWinPct) * 10 + -r.net / W.net,
    trigger: 'CONTENDER_SLUMP', reason: `Leaning on veterans: a contender (${pct(seasonWinPct)} wins) in a ${fmt(r.net)} slump.` });
  if (afterAllStar && seasonWinPct < T.outOfRaceWinPct) out.push({ lever: 'AGE_TILT', value: 1, score: (T.outOfRaceWinPct - seasonWinPct) * 10, trigger: 'DEVELOP_YOUTH',
    reason: `More minutes for young players: out of the race (${pct(seasonWinPct)} wins) after the All-Star break.` });
  return out;
}

/** Whether a lever's original problem has normalized on the post-change window. */
function normalized(trigger: string, r: Rates, lg: LeagueRates): boolean {
  switch (trigger) {
    case 'TURNOVERS_LOSING': return r.tovRate <= lg.tovRate;
    case 'OPPONENT_SHOOTING': return r.oppThreePct <= lg.threePct;
    case 'DRIVING_LANES': return r.drtg <= lg.drtg;
    case 'STAGNANT_OFFENSE': case 'HUNT_MISMATCHES': case 'NEEDS_EASY_BASKETS': return r.ortg >= lg.ortg;
    case 'HOT_FROM_THREE': return r.threePct >= lg.threePct;
    case 'COLD_FROM_THREE': return r.threePct >= lg.threePct - ADJUSTMENT_RULES.width.threePct / 2;
    case 'OPPONENT_THREES': return r.oppThreeRate <= lg.oppThreeRate;
    case 'INTERIOR_DEFENSE': return r.drtg <= lg.drtg;
    default: return r.net >= ADJUSTMENT_RULES.keepNet;
  }
}

const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
const sameValue = (a: LeverValue | undefined, b: LeverValue) => a === b;

/** The coach's weekly review for one team. Idempotent per date; never touches shared random streams. */
export function reviewTeam(input: ReviewInput): ReviewResult {
  const R = ADJUSTMENT_RULES, { state, date, teamId, coach } = input;
  const events: AdjustmentEvent[] = [];
  const ev = (kind: AdjustmentEvent['kind'], lever: Lever | null, from: LeverValue | null, to: LeverValue | null, trigger: string, reason: string): AdjustmentEvent =>
    ({ id: `${input.season}:${teamId}:${date}:${kind}:${lever ?? '-'}`, teamId, coachId: coach.staffId, date, kind, lever, from, to, trigger, reason });
  if (state.lastReviewOn === date) return { state, events };
  let next: TeamAdjustmentState = { ...state, active: { ...state.active } };
  // A new head coach brings his own base plan: earlier deltas belonged to someone else.
  if (state.coachId !== null && coach.staffId !== state.coachId) {
    events.push(ev('COACH_CHANGE', null, null, null, 'COACH_CHANGE', 'A new head coach starts from his own game plan.'));
    next = { ...next, active: {}, pendingSuggestion: null, recent: [] };
  }
  next.coachId = coach.staffId;
  if (state.frozenOn) return { state: { ...next, lastReviewOn: date }, events };
  if (input.regularSeasonOver) {
    events.push(ev('FREEZE', null, null, null, 'REGULAR_SEASON_END', 'Regular-season adjustments carried into the postseason as its baseline.'));
    return { state: { ...next, frozenOn: date, lastReviewOn: date, pendingSuggestion: null }, events };
  }

  const bypass = input.rosterChanged;
  const windowStart = next.recent.length >= RECENT_REVIEWS ? next.recent[0]!.snapshot : null;
  const recentWindow = windowStart ? snapshotDelta(windowStart, input.now) : input.now;
  const record = (s: TeamAdjustmentState): TeamAdjustmentState => ({ ...s, lastReviewOn: date, rosterSignature: input.rosterSignature,
    recent: [...s.recent, { date, snapshot: input.now }].slice(-RECENT_REVIEWS) });
  const seasonRates = rates(input.now);
  if (input.now.gp < R.minGames) return { state: record(next), events };

  const rng = new Rng(deriveSeed(input.saveSeed, 'coach-adjustments-v1', input.season, input.weekIndex, teamId));
  const jitter = 1 + R.jitter * (2 * rng.nextFloat() - 1);
  const resistant = coach.ego >= R.egoMinimum && !coach.adaptable;
  const need = (lever: Lever) => R.threshold * (1.35 - Math.max(0.5, Math.min(0.85, coach.adaptivity))) / 0.6 * jitter
    * (resistant && (lever === 'TEMPO' || lever === 'SHOT_MIX') ? R.egoResistance : 1);

  // 1. Judge active changes past their lock, on games since each was applied only.
  type Action = { group: 'T' | 'R'; lever: Lever; score: number; apply: () => void };
  const actions: Action[] = [];
  const recentRates = rates(recentWindow);
  const fresh = candidates(recentRates, input.league, coach, input.afterAllStar, seasonRates.winPct).filter(c => !input.locked.has(c.lever));
  for (const lever of Object.keys(next.active) as Lever[]) {
    const adj = next.active[lever]!;
    if (input.locked.has(lever)) continue;
    const since = snapshotDelta(adj.snapshot, input.now);
    const locked = daysBetween(adj.appliedOn, date) < R.lockDays || since.gp < R.minGames;
    if (locked && !bypass) continue;
    const r = since.gp > 0 ? rates(since) : recentRates;
    const group = isTacticalLever(lever) ? 'T' : 'R';
    // Counter-trigger for hunting: it costs clock and legs, so once the offense is clearly fixed the coach stands it down.
    if (lever === 'PNR_HUNT' && r.ortg > input.league.ortg + R.width.ortg / 2) {
      actions.push({ group, lever, score: (r.ortg - input.league.ortg) / R.width.ortg, apply: () => {
        delete next.active[lever];
        events.push(ev('REVERT', lever, adj.value, null, 'OFFENSE_FIXED', `Back to normal sets: the offense is humming (${r.ortg.toFixed(1)} offensive rating in ${since.gp} games), no need to keep hunting mismatches.`));
      } });
      continue;
    }
    if (r.net >= R.keepNet || normalized(adj.trigger, r, input.league)) continue; // it works: keep it
    const counter = fresh.find(c => c.lever === lever && !sameValue(adj.value, c.value) && c.score >= need(lever));
    if (counter) {
      actions.push({ group, lever, score: counter.score, apply: () => {
        next.active[lever] = { lever, value: counter.value, appliedOn: date, appliedAtGp: input.now.gp, snapshot: input.now, trigger: counter.trigger, reason: counter.reason };
        events.push(ev('FLIP', lever, adj.value, counter.value, counter.trigger, counter.reason));
      } });
    } else if (r.net < R.revertNet) {
      actions.push({ group, lever, score: -r.net / R.width.net, apply: () => {
        delete next.active[lever];
        events.push(ev('REVERT', lever, adj.value, null, 'NOT_WORKING', `Back to the base plan: the change did not help (${fmt(r.net)} net rating in ${since.gp} games since).`));
      } });
    }
  }
  // 2. New changes for levers not already adjusted (one step from base only: no stacking).
  for (const c of fresh) {
    if (next.active[c.lever] || c.score < need(c.lever)) continue;
    if (input.mode === 'SUGGEST' && !isTacticalLever(c.lever)) continue; // the GM owns the rotation
    if (c.lever === 'ROTATION_SIZE') { const d = coach.rotationDepth + (c.value as number); if (d < R.rotation.minDepth || d > R.rotation.maxDepth) continue; }
    if (c.lever === 'TEMPO' && ((coach.tempo === 'VERY_SLOW' && c.value === -1) || (coach.tempo === 'VERY_FAST' && c.value === 1))) continue;
    if (c.lever === 'SHOT_MIX' && Math.abs(coach.shotProfile + (c.value as number)) > 2) continue;
    if (c.lever === 'PNR_COVERAGE' && c.value === coach.pnrCoverage) continue;
    if (c.lever === 'HELP' && c.value === coach.helpPolicy) continue;
    if (c.lever === 'TRANSITION' && c.value === coach.transitionPolicy) continue;
    const group = isTacticalLever(c.lever) ? 'T' : 'R';
    actions.push({ group, lever: c.lever, score: c.score, apply: () => {
      if (input.mode === 'SUGGEST') {
        next.pendingSuggestion = { lever: c.lever, value: c.value, suggestedOn: date, trigger: c.trigger, reason: c.reason } satisfies PendingSuggestion;
        events.push(ev('SUGGEST', c.lever, null, c.value, c.trigger, c.reason));
        return;
      }
      next.active[c.lever] = { lever: c.lever, value: c.value, appliedOn: date, appliedAtGp: input.now.gp, snapshot: input.now, trigger: c.trigger, reason: c.reason } satisfies ActiveAdjustment;
      events.push(ev('APPLY', c.lever, null, c.value, c.trigger, c.reason));
    } });
  }
  // 3. At most one tactical and one rotation action per review, the largest deviation first (stable on ties).
  // HELP and TRANSITION only take the tactical slot when the four original levers have nothing to do: letting them
  // outbid a slow-down or mismatch hunt moved league pace and scoring.
  const secondary = (a: Action) => Number(a.lever === 'HELP' || a.lever === 'TRANSITION');
  if (input.mode === 'SUGGEST') next.pendingSuggestion = null;
  for (const group of ['T', 'R'] as const) {
    const best = actions.filter(a => a.group === group).sort((a, b) => secondary(a) - secondary(b) || b.score - a.score)[0];
    if (best && (input.mode === 'AUTO' || group === 'T')) best.apply();
  }
  return { state: record(next), events };
}
