/**
 * Wave 2 slice 3: adaptive CPU coaches plan game by game and pay the same familiarity cost as a user team. One flag
 * for planning and for CPU Coverage Chameleon spending; on only while the balance and speed checks pass.
 * Mutable so diagnostics and tests can compare off with on.
 *
 * OFF: full-season checks on seeds 11/29 moved pace -0.8%/-1.2% (limit 0.5%), seed 29 also scoring, 3PA rate and net
 * spread, and seasons ran slower (measured with the earlier, six times larger familiarity cost; not remeasured since).
 * Paired games still show the plan rules gaining nothing on their own.
 */
export const CPU_GAME_PLANS = { enabled: false, minAdaptivity: 0.7 };
