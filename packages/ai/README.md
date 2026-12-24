# Provisional trade evaluator: SURPLUS_DOLLARS_V3

V3 (Lane E/T slice 1, policy B9, 2026-11-08) supersedes V2. It values multi-year
contracts, options, partial and non-guaranteed money, two-way and minimum deals,
injured players and players without BPM evidence, each by a documented
**GAME convention** (standing policy A1). It also adds medium-strictness
anti-exploit rules backed by persisted, replay-safe memory. Every coefficient
here is a game design choice, not a calibrated League market value. The constants
live in `TRADE_AI_RULES` (`src/trade.ts`). Changing one changes saved decisions,
so bump `version` / `currency` when you do.

The package is pure. The server adapter (`apps/server/src/transactions/acceptance.ts`)
loads saved evidence and memory inside the trade transaction, and the CBA validator
remains the only legality authority. True attributes and hidden potential are never
read. The ratings fallback uses the **displayed public OVR** that any front office sees.

## Economy (unchanged from V2)

`dollarsPerWar = (saved cap - 13 * saved zero-YOS minimum) / (41 - 14)` (`CAP_BUDGET_PROXY_V1`,
R4 §1.5.3 with the cap as a payroll-budget proxy). That is about $5.64M/WAR at a $170M cap.
Annual WAR = `max(0, (BPM + 2) * 2000 / (82 * 48) * 2.70)`.

## Production evidence (server adapter)

1. **Current season** rows are authoritative when present, summed over **all stints**
   (minutes-weighted BPM). Every stint needs a matching stats/advanced pair, a clean row
   and a valid `computedAt` inside the cap season. Otherwise the asset is
   `EVIDENCE_INTEGRITY` (never a fallback to history).
2. Otherwise, the creation-time **prior-season snapshot** (all-team totals).
3. With at least 500 minutes and 10 games, |BPM| > 20 is corrupt.
4. **Rating anchor (work-queue Item 1).** With a displayed public rating,
   `bpm = w * observed + (1 - w) * bpmFromOverall(OVR)`, where `w = min(0.65, minutes / 1200, games / 30)`
   (`SAMPLE_RAMP`, `observedBpmWeight`). `w = 0` without observed BPM. Below 500 minutes or 10 games,
   `observed` is clamped to ±15. The rating keeps at least 35% weight all season. With **no** rating, a sample of
   at least 500 minutes and 10 games is used alone, and a smaller one is unvaluable. `bpmFromOverall` is the exact
   inverse of the engine's OVR anchors. The evidence source is reported per component: `BLEND` or `RATINGS`
   when a rating exists, and `CURRENT_SEASON` or `PRIOR_SEASON` only for the no-rating, observed-alone case.

## Contract valuation (per remaining season `t`, current cap season `t = 0`)

| Rule | GAME convention |
|---|---|
| Horizon | Every remaining consecutive season, up to 6. |
| Aging | BPM changes from age `a` to `a + 1` by +1.0 (≤22), +0.5 (23–25), 0 (26–28), -0.5 (29–30), -1.0 (31–32), -1.5 (33+). The cumulative change is clamped to [-6, +4]. Unknown birth date: flat. |
| Discount | Year `t` weight is `d^t`, with `d` = 0.92 REBUILD, 0.88 BALANCED, 0.82 CONTEND. |
| Direction weight | Production × 1.10 for CONTEND (unchanged). |
| Team cost | Base salary plus likely bonus. A one-year reimbursed veteran minimum costs its reimbursed cap hit, since the league pays the rest. |
| Guarantees | Year surplus is `max(production - salary, -guaranteed)`. A losing partial or non-guaranteed year is **waived**, so only the guarantee is owed. FULL guarantees reduce to `production - salary`. |
| Team / rookie team option | The team exercises when production is at least the salary. Otherwise it declines: surplus 0, and the contract ends. |
| Player option / ETO | The player opts in when the salary is at least his market (production at the league rate, without the direction weight), and the team keeps that surplus, usually negative. Otherwise he opts out: surplus 0, and the contract ends. |
| Current-year options | Treated as decided (no option) unless the option is undecided and its deadline is today or later. |
| Two-way | Role factor 0.5 (the 50-active-game limit). |
| Injury | Rest-of-season availability is `1 - days out / days left in the regular season`. With no return date it is 0.85. It discounts only year-0 production, not talent. **Season-ending** (expected return after the regular season, or "for season") stays unvaluable. |

`productionDollars - salaryDollars = surplusDollars` holds for every component. Each
component lists its years: offset, weight, BPM, WAR, production, salary, guarantee,
option, decision (`KEEP`, `WAIVE`, `EXERCISE`, `DECLINE`, `OPT_IN`, `OPT_OUT`, `ENDED`)
and surplus.

## Decision

- `incomingValue`: incoming surplus, sorted. Positive surplus after the largest asset is weighted 0.85. Negative surplus always counts in full.
- `utility = incomingValue - outgoingValue + needDelta + cash in - cash out`. `needDelta` is $250k per primary position gained, counting only incoming assets with non-negative surplus.
- **Required edge** = `multiplier * (0.004 * cap + 0.02 * max(incoming, outgoing gross production $))`.
  `multiplier` lies in **[0.75, 1.25]** (±25%). It is seeded only by save seed and team (`edge-v3`),
  so no day, date, reload or proposal term can reroll it.

Checks (all must pass). Each failure maps to a readable code in `reasons`; an accepted
proposal returns `AI_ACCEPTED`.

| Check | Code | Rule |
|---|---|---|
| `financials` | `AI_FINANCIALS_UNAVAILABLE` | The saved cap and minimum are consistent. |
| `exchange` | `AI_ONE_SIDED` | Each side sends at least one player or draft pick. |
| `positiveIncoming` | `AI_NO_INCOMING_VALUE` | **Sanity check:** incoming gross production > 0, **or** utility ≥ 3 × the edge. A gross-value gate never vetoes a wide-margin offer (calibration question 2). |
| `rosterBalance` | `AI_ROSTER_BALANCE` | Do not empty a covered position group (PG/SG, SF/PF, C). |
| `concentration` | `AI_STAR_CONCENTRATION` | Best incoming healthy WAR ≥ 0.80 × best outgoing. |
| `productionRetention` | `AI_PRODUCTION_RETENTION` | Incoming healthy WAR ≥ 0.90 × outgoing. |
| `bundle` | `AI_NEGATIVE_BUNDLE` | With two or more negative-surplus incoming assets, retention counting only the best of them must still clear 0.90. |
| `cooldown` | `AI_NEGOTIATION_COOLDOWN` | No repeat of a proposal this team rejected in the last 7 days: same player sets, and cash within the edge. |
| `split` | `AI_SPLIT_TRADE` | This proposal plus the trades executed with this team in the last 30 days, netted by player, must pass both quality floors. |
| `edge` | `AI_EDGE_NOT_MET` | `utility ≥ required edge`. |

Memory (`EvaluationInput.memory`) is loaded by the server from saved rows: rejections
come from `trade_offer`, and executed legs from each trade's stored `_acceptance`
receipt. The same saved state therefore always gives the same answer.

## Draft picks: `PICK_VALUE_V1` (`src/picks.ts`, `PICK_VALUE_RULES`, GAME conventions)

`EvaluationInput.incomingPicks` / `outgoingPicks` carry `{ id, value, yearsOut }`. `value` is the
direction-free expected value from `valuePick`:
- **Expected position:** the owner's strength rank (1 = weakest).
- **Regression:** the center moves toward 15.5 by `0.6^yearsOut`.
- **Spread:** a normal with σ = `2.5 + 3 * yearsOut` slots.
- **Slot curve (work-queue Item 2):** round 1 is `cap * 0.40 * (0.046 + 0.954 e^(-(slot-1)/8.5))`; round 2 is
  `cap * 0.025 e^(-(slot-31)/15)`. #1 = 40.0%, #30 = 3.10%, #31 = 2.50% and #60 = 0.36% of the cap. The curve is
  strictly decreasing, and #30 / #31 = 1.24 (it was a 2.68x cliff).
- **Protections:** TOP_N, RANGE and LOTTERY remove their probability mass, and fallbacks count 0.
- **Resolved and locked picks:** a resolved position is used exactly, and a B8 penalty pick is locked
  to #30.

`swapValue` gives a swap's expected difference: FAVORABLE is positive, LEAST_FAVORABLE is the mirror
liability.

The evaluator turns `value` into surplus with `value * d^yearsOut * pickWeight`, where `d` is the
team's direction discount and pickWeight is REBUILD 1.15, BALANCED 1, CONTEND 0.85. A pick:
- has no salary;
- counts toward the quality floors at 50% of its value-equivalent WAR (`value / dollarsPerWar`);
- joins the cooldown key and the evaluation seed.

With no picks, the evaluation is byte-identical to V3; `pickModel: 'PICK_VALUE_V1'` appears only when a
pick is present.

## Still unvaluable (`COUNTERPARTY_ACCEPTANCE_UNAVAILABLE`)

The following stay unvaluable, and the blocker detail names the reason and the asset:
- frozen picks (`FROZEN_PICK`, B8);
- picks that are past, selected, extinguished, in a swap pool or carry a swap/pool protection kind
  (`PICK_VALUATION`);
- ten-day, hardship, offer-sheet, sign-and-trade and rookie-extension contracts;
- unwaived trade kickers;
- season-ending injuries;
- corrupt current-season evidence;
- players with no BPM and no public rating;
- non-consecutive or invalid contract terms;
- proposals that are not two-team or do not involve the proposing team.
