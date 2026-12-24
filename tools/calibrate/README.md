# M2 simulation diagnostics

The calibration runner streams deterministic games between the real imported rosters and compares their aggregate output with the fixed research targets. It reports observed behavior; it does not tune parameters or weaken tolerances.

From the repository root:

```powershell
npm run run -w @nba/calibrate -- --games 1000 --seed 1
npm run run -w @nba/calibrate -- --games 20000 --seed 1 --check --out artifacts/calibration.json
```

The default input is `data/league-2026-27.json`. Override it with `--league`. Saves are created in memory for snapshot extraction; no player franchise is opened or modified. Pairings cycle through deterministic round-robin offsets, and each game seed is derived independently from the root seed and game index.

`--check` exits nonzero unless there are at least 20,000 games and every target passes. A smaller diagnostic run exits zero after successful execution, even when the model is outside the realism targets; read `calibrationPassed` and `targets` in its report. Performance includes engine execution plus metric aggregation, not database import or a complete simulated league week.

Reports capture the Git commit and dirty state, engine version, source-data SHA-256 and snapshot date, configuration, Node version, root seed, metrics, targets, and elapsed runtime. Keep the original dataset to reproduce a report: the real league JSON is intentionally gitignored. Before citing a run, record it in `docs/experiments.md` with its code/data provenance.

Pace is normalized to regulation-equivalent game time, including overtime in the denominator. Shooting and rebound rates are weighted by total opportunities, not averaged percentages. TOV% uses `TOV / (FGA + 0.44 × FTA + TOV)`; ORB% uses `ORB / (ORB + opposing DRB)`. The initial target values come from `docs/research/03_possession_simulation_engine.md` §1.1 and the milestone tolerances in `docs/MASTER_SPEC.md` §7.
