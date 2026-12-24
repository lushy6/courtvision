# First M2 single-game simulator

```ts
import { GAME_ENGINE_VERSION, simulateGame } from '@nba/engine';

const input = {
  gameId, engineVersion: GAME_ENGINE_VERSION, gameSeed: seed,
  home: homeSnapshot, away: awaySnapshot,
  env: { homeCourtAdvantage: 0.02 },
};
const result = simulateGame(input, { seed, sink: 'full' });
```

`seed` and `gameSeed` must be equal uint32 integers. The current version is
`0.3.0` (Phase 9 tactics and clutch controls on top of the Item 7 action blends and foul timing); mismatching versions throw rather than silently replaying with another
model. Team snapshots may carry a versioned `gameProfileId`; omitted IDs use the
original imported-league profile, while League 2K27 saves select `nba2k27-v1`. Both profiles were refit for 0.3.0.
`stats` omits only `events`, preserving identical shots, stints, energies,
box scores, and random draws. Snapshots and their ordered `Int16Array` attributes
are never modified. Rosters are traversed in player ID order.

The implementation runs four 7,200-decisecond periods, followed by complete
3,000-decisecond overtimes until untied. It throws after 100 tied overtimes or
1,000 chances in one possession; it never selects a synthetic winner. All ten
court players receive elapsed time and plus-minus, and team-specific stints
capture both scoring and time.

The chance model chooses a usage-weighted actor, matched defender, and a
POST/DRIVE/PERIMETER/PNR/OFF_BALL_SCREEN/HANDOFF action, with transition opportunities after live steals and
defensive rebounds and putback opportunities after offensive rebounds. Half-court action weights blend
ball handling with rim finishing for DRIVE and catch-and-shoot with mid-range for PERIMETER (Item 7). Actions
affect time, zone mix and shot quality. The initial profile has been manually
fitted against six imported-league aggregate targets using seed-1 training
batches. Action weights and physiology remain provisional; training fit is not
held-out validation or certification of statistically calibrated League realism.

The implemented rule boundaries follow official League rules:

- [Rule 3](https://official.nba.com/rule-no-3-players-substitutes-and-coaches/):
  six personal fouls disqualify a player; if no eligible replacement exists,
  keep five players and assess the additional technical penalty on that and
  every subsequent personal foul. Optional substitutions occur at eligible
  stoppages or before the final live free throw, keeping its shooter. No subs
  follow ordinary made baskets. Rotations retain guard/big coverage when
  available, favor target-minute debt and energy, use continuity hysteresis,
  and enforce a two-minute normal stint except at period breaks or mandatory
  disqualification replacement.
  Normal rotations and initial starters use available positive-target planned
  players; omitted or zero-target reserves enter only if fewer than five
  eligible planned players remain, such as after foul-outs.
- [Rule 5](https://official.nba.com/rule-no-5-scoring-and-timing/): regulation/OT
  lengths, final-horn shot handling and no invented rebounds after time expires.
  A possession beginning with less than 0.3 seconds runs out without an
  attempted catch-and-shoot; tips are not modeled.
- [Rule 7](https://official.nba.com/rule-no-7-24-second-clock/): 24-second new
  possessions, exactly 14 seconds on an offensive rebound after rim contact,
  retained remaining clock after a blocked recovery without rim contact, and
  at least 14 seconds after a frontcourt defensive foul.
- [Rule 12](https://official.nba.com/rule-no-12-fouls-and-penalties/): fifth
  quarter/fourth OT defensive team foul bonus, second defensive foul in the
  last two minutes, period counter resets, offensive fouls excluded from the
  normal bonus, shooting free throws and and-ones. Fouled missed attempts do
  not count as FGA; made and-ones do.

Energy drains with elapsed court time, stamina and tempo; bench recovery uses
deterministic exponential math and a freshness/load ceiling. Quarter,
halftime and overtime breaks recover energy without accruing game time.

Still outside this first single-game slice: the research document's full
multi-step advantage/action state machine and detailed play types, explicit
ball-flight/inbound clock phases, mandatory/media timeouts and timeout advances, team/OOB
rebounds, take/away-from-play/flagrant fouls, challenges, injuries, live coaching
commands, spatial shot coordinates and 2D playback, broader calibration fitting,
season persistence and season progression. Shot-clock inactivity near period
end uses a bounded numeric countdown in this contract rather than a separate
display-state flag. Technical penalties currently arise only from the Rule 3
shortage exception. Endgame timing includes two-for-one attempts, leading clock
management, quicker trailing chances and intentional fouling in close games: trailing by 1-3, only once the game clock is
within 4.0 s of the shot clock; trailing by 4-8, from 50.0 s (Item 7).

Verification command for this worker's scope:

```powershell
npx vitest run packages/engine/src/game.test.ts packages/engine/src/gameRules.test.ts packages/engine/src/engine.test.ts
npx tsc -p tsconfig.json --noEmit
```

The tests cover deterministic replay, roster-order independence, unchanged
inputs, sink equivalence, integer clock bounds, all score/box/shot sums,
player/stint time and plus-minus conservation over seeds, OT conservation,
bench use, energy recovery, foul/bonus/shortage boundaries, substitution timing,
position coverage, minimum stints, transitions and a stronger-roster seeded
advantage. They are invariant and boundary tests, not calibration certification.

## Phase 9 tactical model (0.3.0)

`PlayerSimView.badgeMask` is compiled from current ratings before simulation. All
six badge modifiers use bitwise flags and scalar calculations. PnR chances have
a handler, a separate roller and a separate weak-side corner outlet. Hunting
selects an eligible on-court defender and spends 2–3.5 seconds of available setup
time, bounded by the remaining release window. Drop, switch, blitz and ice change
shot selection/quality, turnovers, and defensive energy cost on those chances.

Hybrid clutch policies resolve once in `createTeam`. Explicit user values
override coach tendencies, including `false`. Server snapshots load actual
head-coach ratings/profile when available, with neutral defaults otherwise.
Two-for-one uses the 29–37 second window. A late timeout consumes timeout stock
and routes the next chance to the designated on-court target or best eligible
clutch rating, with a stable player-ID tie break. Up-three fouls target the live
ball carrier after an explicitly recorded inbound touch.

Timeouts follow the regulation/fourth-quarter/overtime stock limits from
[Rule 5](https://official.nba.com/rule-no-5-scoring-and-timing/). Mandatory/media
timeouts are not scheduled: the late fourth-quarter cap applies at 3:00 without
the second-mandatory-timeout exception. Timeout and inbound-touch events use zero
game-clock time; ball-flight, inbound violations and advance-the-ball options
are not simulated. The after-touch foul boundary follows
[Rule 12](https://official.nba.com/rule-no-12-fouls-and-penalties/).

Initial tactical approximations require balance validation: midrange is the
low-value-shot proxy; floor-general +2 ORtg is approximated through +0.02 expected
points per possession at 0.90 FGA opportunities; corner closeout speed is mapped
to contest strength; switch mismatches use relative height; ice assumes a side
PnR rather than tracking court coordinates. The badge/tactical helpers add no
explicit transient collections; the complete possession engine still allocates
shot/event records and existing rebound/rotation data.

## Initial imported-league training fit

The results below describe the earlier 0.2.0 model and do not certify the 0.3.0
tactical changes. Re-run calibration before treating these as current results.

The versioned parameter set is `initial-imported-2026-27-fit-1` in
`gameProfile.ts`, under the unreleased `0.2.0` engine implementation. No targets,
tolerances, attribute slopes, transition probabilities, transition/putback
durations, free-throw accuracy model, or scoring/accounting rules were changed.
Every basket, foul, turnover and rebound still resolves probabilistically with
the existing possession-derived RNG; no score/possession quotas or adjustments
are applied.

| Parameter | Before | Final | Reason |
|---|---|---|---|
| Halfcourt time base, deciseconds | 75 | 98 | Restore buildup time after adding fast live-ball transitions; uniform spread remains 0–110 and tempo still divides time |
| Turnover logit intercept | -2.08 | -2.00 | Raise low turnover frequency while retaining security/deflection slopes |
| Non-shooting foul logit intercept | -3.05 | -2.83 | Restore foul and bonus-trip frequency at the slower pace |
| Make logits, RIM/PAINT/MID/THREE | 0.98 / -0.02 / -0.20 / -0.54 | 0.965 / -0.035 / -0.215 / -0.555 | Modest -0.015 adjustment to lower initially high eFG |
| Shooting-foul logits, same zones | -1.66 / -2.20 / -3.18 / -4.18 | -1.22 / -1.76 / -2.74 / -3.74 | Increase legitimate foul trips to support scoring with more turnovers and slightly lower FG accuracy |
| Three-point tendency multiplier | 1 | 0.965 | Center the imported shot mix within the fixed 3PA-share tolerance |
| Defensive field-goal rebound weight | 3 | 2.86 | Correct slightly low offensive rebound share; free-throw defense weight remains 6 |

Training used 2,000-game seed-1 batches only, with the deterministic round-robin
pairing in `tools/calibrate`. All stages reuse the same training sample and
therefore are not independent validation runs. The imported data file is
`data/league-2026-27.json`, as of 2026-11-01, SHA256
`6afa250cf229e5c0c992220928b7d324168c68e526885374c29337a88253e969`.
The final run used Node v24.19.0 and dirty working changes on commit
`a5497fa07ed6fbfd3b1286a2872b6601984f2143`.

| Metric | Initial 2,000-game training batch | Final training batch | Fixed target and tolerance |
|---|---:|---:|---:|
| Pace per 48 minutes | 113.913747 | 98.673651 | 98.8 ± 1 |
| Offensive rating | 114.037466 | 114.299294 | 114.5 ± 1 |
| eFG | 0.550375 | 0.545802 | 0.543 ± 0.005 |
| Turnover percent | 11.721806 | 12.629045 | 12.6 ± 0.4 |
| Offensive rebound share | 0.243027 | 0.251001 | 0.252 ± 0.008 |
| Three-point attempt share | 0.430945 | 0.423483 | 0.421 ± 0.01 |

The final batch also produced 113.03 points, 26.20 assists and 18.00925 fouls
per team, with free-throw accuracy 0.768334. Every game passed the calibration
CLI's score/player/team/shot/time/stint accounting checks. All six aggregate
training targets pass, but the report's `calibrationPassed` remains false
because a 2,000-game training batch does not satisfy its 20,000-game gate.
Seed 2 was not inspected or used for fitting; the coordinator owns that
20,000-game held-out evaluation.

Diagnostic artifacts under the repository's `artifacts/` directory are
`engine-fit-baseline.json`, `engine-fit-a.json`, `engine-fit-b.json`,
`engine-fit-c.json` and authoritative final `engine-fit-d-rotation.json`.
The final rerun follows the independent review fix excluding omitted/zero-target
reserves from ordinary rotations and demonstrates that fix preserves training
fit. Remaining validation includes held-out aggregate targets, player/team
distributions, broader shot/foul accuracy, full-week performance and season/live
integration; this first single-game fit does not establish any of those.
