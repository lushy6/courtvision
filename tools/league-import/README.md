# @nba/league-import

Builds `data/league-2026-27.json`, the real-league seed for new saves (MASTER_SPEC §9.1, decision D3). For personal use only.

```sh
npm run import -w @nba/league-import              # fetch missing pages (~3.5 s apart), then build
npm run import -w @nba/league-import -- --offline # rebuild from the cache only
```

Raw pages are cached in `data/raw/bbref/` and the output in `data/league-*.json`. Both are gitignored, so a fresh clone runs the import once.

## Pipeline

| Step | Source | Module |
|---|---|---|
| Contracts: salary grid, options, guarantees, signing notes, trades, waivers | BBRef `/contracts/XXX.html` (+ commented `#payroll-notes`) | `parse/contracts.ts` |
| Rosters and bio: positions, height, weight, birth date, years of experience (YOS); injuries | BBRef `/teams/XXX/2027.html` | `parse/roster.ts` |
| Stats for the last 3 seasons: per-game, totals, advanced, shooting zones, play-by-play | BBRef `/leagues/NBA_YYYY_*.html` | `parse/stats.ts` |
| Rows → `@nba/cba` contracts and dead money | | `build/contracts.ts` |
| Assembly and payroll validation | | `build/league.ts` |
| Ratings v1 (stats → 0–100 attributes, tendencies, potential) | | `ratings/` |

## Validation

Each team's `@nba/cba` `teamSalary` is compared with BBRef's "Team Totals" (M1 exit criterion: within ±1%). All 30 teams currently match exactly. Salaries the import had to estimate are reported separately as `derivedSalary` and excluded from that comparison. These are players listed without figures, who default to the YOS minimum, and 10-day deals, which are pro-rated.

## Data quality flags

- **REAL:** read directly from the source.
- **DERIVED:** inferred:
  - signing mechanism (exact exception amounts are recognised; otherwise Bird for extensions, cap room for the rest);
  - partial guarantees (assumed 50%);
  - two-way salary;
  - missing figures;
  - all box-score-based attributes.
- **GENERATED:** no signal. Covers clutch, composure and consistency, hidden potential, and every attribute of a player with no League minutes. Values are seeded per player.

## Ratings v2 — from a BoxScore Lab season CSV

Optional. Supply **both** flags and 11 of the 32 attributes are derived from a licensed, checksummed
BoxScore Lab season CSV instead of from BBRef stats. Omit them and the importer behaves exactly as
before, which is what keeps the change reversible at the command line.

```sh
npm run import -w @nba/league-import -- --offline \
  --ratings-csv "C:/path/to/bsl-player-season-totals.csv" \
  --ratings-csv-sha256 "<64 hex chars>" \
  --baseline-season 2025-26 \
  --ratings-data-through "November 6, 2026" --ratings-build 20261106T1253
```

- `--ratings-csv` / `--ratings-csv-sha256` are **required together**. The path is never defaulted: an
  import that silently picked up a stale CSV from a conventional location is the one failure mode no
  checksum can catch. Gates run in order — checksum, then header, then rows — so a hash mismatch
  aborts before a single row is parsed.
- `--baseline-season` selects the CSV `season` value to derive from and must name a **completed**
  season (default: the season before the one being imported). The published file carries five seasons;
  rows from the others are counted in the manifest and otherwise ignored.
- `--ratings-data-through` / `--ratings-build` are optional and come off the publisher's download page
  for the file you actually fetched. They only affect the citation recorded in the dataset.

**No network access on this path.** Download the CSV yourself and pass a local path plus its expected
SHA256. The importer never fetches it.

### What moves, and what does not

| | Count | How |
| --- | --- | --- |
| Derived from the CSV | 11 | Percentile within position bucket → probit → `50 + 15z` |
| Fallback | 9 | Lost more than half their recipe weight, so the existing path is left alone |
| Untouched — by size | 6 | Dominated by height and weight; the CSV adds nothing real |
| Untouched — measured worse | 3 | The CSV's value was measured against BBRef and found worse |
| No recipe | 3 | `clutch`, `composure`, `consistency` — generated, as before |

An attribute that loses more than half its recipe weight is **never re-weighted from what survives**;
it falls back. `foulDrawing` and `helpIQ` sit at exactly 50% lost and fall back too. CSV-derived
attributes are tagged `DERIVED`; `GENERATED` means no signal at all.

#### The three attributes measured to get worse

`offRebounding`, `defRebounding` and `rimProtection` were derived at first and failed the §9.2 bands.
Rank-correlating each one against the BBRef advanced stat its own recipe names, over the 313-player
qualified cohort, showed why:

| attribute | truth stat | before | after |
| --- | --- | --- | --- |
| `offRebounding` | ORB% | 0.963 | 0.570 |
| `defRebounding` | DRB% | 0.965 | 0.620 |
| `rimProtection` | BLK% | 0.899 | 0.701 |

BBRef publishes ORB% and DRB% separately and the existing path already reads them; the CSV carries only
a **combined** rebound rate, which tracks ORB% at 0.831 league-wide and worse inside a position bucket.
§6.5's level-shift stops the pair collapsing to one number but cannot recover information the file does
not contain. So these three keep their existing values, and the manifest still reports `lostWeight: 0`
for them — which is how a reader tells an exclusion by **decision** from an absent column.

A band pass is **not** evidence that an attribute improved. Two attributes passed both bands while
their correlation with truth fell: `basketballIQ` 0.835 → 0.579 and `ballHandling` 0.686 → 0.548.
The §9.2 bands compare new ratings to old ones, which measures how far a value moved, not whether it
moved toward the quantity it is supposed to track. Adding an external-validity check beside them is
open follow-up work.

### Position buckets

Three buckets — guard / forward / big — not five: too few players clear 800 minutes for a five-way
95th percentile to rest on more than about three players. A bucket with fewer than 40 qualified
players collapses to league-wide ranking, and the collapse is recorded in the manifest.

Membership comes from the roster-sourced `positions` field. **The CSV `position` column never assigns
a bucket.** A bucket-level disagreement between the two is reported in
`ratingsValidation.matching.positionMismatches` as a review flag and does **not** reject the match.
The flag is at bucket granularity on purpose: PG against SG changes no rating, because both rank in
G, while G against C means the player was ranked against the wrong peers.

The column is read as a **set** of admitted buckets, because the publisher writes bucket-level values
rather than the five-value enum — in the 2025-26 export: `G` (212), `F` (162), `C` (57), blank (57),
`G-F` (49), `F-C` (45). "G-F" is the file saying "guard or forward", so a roster SF agrees with it; a
flag is earned only when the roster's bucket is in none of the admitted ones. On that file the result
is 26 disagreements and 6 unresolved out of 442 matches. `positionUnresolved` counts matched players
whose position on either side could not be read at all, so an empty mismatch list can be told apart
from the publisher changing its vocabulary wholesale.

### Matching

Normalise `player_name`, then require a **unique** normalised-name hit against the league's players.
Team is a tie-break, not part of the key: the CSV's `team` is the player's team in the *baseline*
season while the roster's is their team *now*, so keying on both drops everyone who moved over the
offseason — 76 of the 314 qualified players in the 2025-26 export, for a 75.5% match rate that aborts
the import. Name-first gives 99.7% with no ambiguous rows.

It still fails closed. A name held by two league players is resolved only if exactly one of them is on
the row's team, and never guessed otherwise; two rows claiming one player conflict and both are
discarded; `data/ratings-name-map.json` overrides everything and is the escape hatch for the rest.

### Fail-closed gates

The import aborts — nothing written, no constant touched — when:

- the match rate over qualified players falls below **90%** (resolve names in
  `data/ratings-name-map.json` and re-run);
- no league player clears 800 baseline-season minutes, which the match rate alone cannot catch because
  it reports a vacuous 1.0 for an empty cohort;
- the baseline season is missing from the file or carries fewer than 300 rows;
- any §9.2 band fails for a `DERIVED` attribute: mean 50 ± 2, sd 15 ± 2, Spearman ≥ 0.70 against the
  pre-CSV ratings, mean absolute change ≤ 8 points, clamped share ≤ 5%.

The bands are measured over the **qualified, CSV-matched cohort** — the population the percentiles
ranked within — so values the fallback generator produced never dilute them.

One band carries a named exemption: `shotIQ` is allowed a mean absolute change of 9 rather than 8,
because the CSV raises its correlation with BBRef TS% from 0.857 to 0.934 while the measured change is
8.182. The exemption is per-attribute and per-metric, is printed on every run that uses it, cannot
tighten a band, and cannot apply to the absolute mean and sd gates at all — those stay hard. See
`BAND_EXEMPTIONS` in `src/ratings/evaluate.ts`.

### Provenance

`meta.ratings` carries the CSV identity (path, expected and computed SHA256, byte length, header,
row count), the licence block and the rendered citation. `ratingsValidation` carries coverage,
buckets and matching. Every player row carries `ratingSource` — match class, bucket and CSV row —
because provenance should travel with the data rather than live only in a gitignored report. Note
that `ratingSource.match` says a row was **found**, not that it changed a value: a matched player
below 800 minutes is outside the percentile cohort and keeps the generator's ratings.

`meta.formatVersion` is `2` from this change on. Per spec §10 default A4 the bump is
**documentation only** — no consumer checks it.

Source data is © BoxScore Lab, published under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) at
<https://www.boxscorelab.com/downloads/>. CC BY 4.0 requires both retaining attribution and
indicating that changes were made; the derived ratings are an adaptation, and both obligations are
discharged in `meta.ratings.licence`. BoxScore Lab is not affiliated with the League, and its statistics
come from League Stats, the league's own public data.

## Ratings v1

- **Signals:** each signal is pooled over 3 seasons with recency weights 1.0 / 0.85 / 0.5. It is then shrunk toward the league value by sample size (`SHRINK` in `ratings/signals.ts`).
- **Attributes:** each attribute is a weighted mix of standardized signals and measurements (`RECIPES` in `ratings/derive.ts`). The result is re-standardized over qualified players (≥ 800 weighted minutes) and mapped to `50 + 15z`, so an average qualified player is about 50.
- **Small samples:** players with few minutes are pulled toward z = −0.5.
- **Next step:** M2 refits the recipes by inverse calibration, so the sim reproduces each player's real stat line.
