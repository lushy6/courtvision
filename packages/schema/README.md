# @nba/schema

Canonical enums (MASTER_SPEC §5) and the Drizzle ORM SQLite tables for a save file (§6). One SQLite file per save (§3.3).

```ts
import { openSaveDb, team } from '@nba/schema';

const save = openSaveDb('saves/my-league.nbasave'); // creates + migrates; ':memory:' for tests
save.db.select().from(team).all();
save.close();
```

- `src/enums.ts`: every §5.1 enum as an `as const` array plus a union type. `ENUMS` is the registry of all of them.
- `src/tables/*.ts`: tables grouped by module (league, people, contracts, picks, trades, competition, games, staff, franchise, draft, ai, misc).
- `src/ddl.ts`: generates `CREATE TABLE` / `CREATE INDEX` SQL from the Drizzle objects, plus a CHECK constraint for every enum column (§6.3).
- `src/db.ts`: `openSaveDb`, `migrate`, `createSchema`, `createSchemaSql`, `SCHEMA_VERSION` (stored in `PRAGMA user_version`).

## Dependency choice

`better-sqlite3@13` + `drizzle-orm@0.45`. better-sqlite3 13 ships prebuilt binaries inside the npm package (`prebuilds/`). On Node 24 / Windows it loads without running node-gyp. npm's allow-scripts policy skipped its install script, and it still works. The `node:sqlite` fallback was not needed.

The DDL comes from our own small generator (`ddl.ts`), not drizzle-kit:
- drizzle-kit does not emit enum CHECK constraints, and §6.3 requires them.
- It keeps the runtime free of a dev tool.
- `createSchemaSql()` returns the exact SQL, so it can be committed as a migration later if wanted.

## Conventions

- **Ids:** TEXT (ULID unless noted). Players, prospects and staff share the `person` id space. `player.person_id` and `prospect.person_id` are both PK and FK.
- **Values:**
  - Money is INTEGER dollars.
  - Dates are TEXT ISO `YYYY-MM-DD`. `*_at` / `timestamp` columns hold full ISO timestamps.
  - `season` is the INTEGER start year.
  - Game clocks are INTEGER deciseconds (`*_ds`).
- **Storage types:**
  - Enums are TEXT with `{ enum: ARRAY }`, so they are typed in TS and CHECK-constrained in SQL.
  - Booleans are INTEGER 0/1 (`mode: 'boolean'`).
  - JSON is TEXT (`mode: 'json'`) with `$type<>()`.
- **Column names:** SQL names are explicit `snake_case`. TS keys are camelCase.
- **Pragmas:** `foreign_keys=ON` always. File saves also get `journal_mode=WAL` and `synchronous=NORMAL`.

## Decisions (where the spec was vague)

1. **Scope:** the 101 tables cover:
   - every table in the §6.1 ER diagram
   - every table in §6.2 for core/league, people, cba and franchise
   - the games/stats tables
   - the staff, draft/scouting, health, award and inbox tables used in M1–M4

   Deferred, to be added with their milestone and a `SCHEMA_VERSION` bump:
   - **dev:** `archetype_definition`, `coaching_system_definition`, `defensive_scheme_definition`, `familiarity`, `player_familiarity`, `lineup_fit_snapshot`, `team_fit_snapshot`, `age_curve`, `progression_config`, `skill_camp_plan`, `team_camp_capacity`, `practice_schedule`, `load_management_event`, `player_fatigue`, `development_event`, `mentorship_link`, `g_league_assignment`
   - **ai:** `roster_need_profile`, `league_economy_snapshot`, `player_valuation`, `consensus_value`, `pick_valuation`, `draft_value_chart`, `trade_evaluation`, `negotiation_fatigue`, `trust_ledger`, `trade_proposal_log`, `fa_market_state`, `fa_preference_weights`, `player_role_expectation`, `morale_component_config`, `morale_event_log`, `org_promise_record`, `contract_negotiation`, `agent_team_relationship`, `social_relationship`, `locker_room_state`, `sim_modifiers`, `media_event`, `media_sentiment`
   - **draft:** `org_bias`, `combine_event`, `workout_session`, `udfa_placement`, `overseas_club`, `overseas_contract`
   - **history:** `award_voter`, `hall_of_fame`, `hof_candidacy`, `record_entry`, `franchise_season_history`, `retired_jersey`, `retirement_decision`, `league_balance_snapshot`
2. **`team` table:** §6.2 does not list it. It is in `league.ts` and holds:
   - identity: abbrev, city, name, conference, division
   - R2's season-independent fields: `bae_used_seasons`, `designated_player_slots_used`

   R2's per-season Team fields (`hardCapLevel`, `usedRoomThisSeason`, tax/apron2 history) are on `team_season_snapshot`. No separate `league` table exists: `save_meta` is the root (one league per save).
3. **Natural composite keys** replace `id` for:
   - pure child/aggregate rows: `player_attributes`, `player_attr_snapshot`, `play_event`, `player_game_log`, `team_game_log`, `lineup_stint`
   - season aggregates
   - `award_eligibility`, `ticket_pricing`, `team_finance_season`, `facility_tier_definition`, `manager_perk`

   1:1 extension tables use the parent id as PK: `player_*`, `coach`, `scout`, `gm_personality`, `coach_profile`, `prospect_hidden`, `game_sim_input`, `market`.
4. **Denormalized for §6.3 hot paths:**
   - `contract_year.team_id` (from `contract`)
   - `player_game_log.season` and `shot_event.season` (from `game`)

   `transaction_ledger` has one row per (transaction, team), grouped by `transaction_id`, so `(season, team_id)` can be indexed. It stays append-only.
5. **Trades (C11):**
   - `trade_offer` holds the negotiation chain via `parent_offer_id`.
   - `trade_asset` legs belong to an offer and get `trade_id` set on execution.
   - `ref_id` points at a person / draft_pick / swap_right depending on `asset_type`. It is not FK-enforced because the target table varies.
6. **Polymorphic or loose references** are not FK-enforced:
   - `player.agent_id`, `prospect.agent_id`
   - `game.series_id`, `play_event.shot_event_id`
   - `transaction_ledger.contract_id`
   - `league_environment.season` (avoids a season ↔ environment FK cycle)
   - `cap_hold`'s player-or-pick rule (exactly one of the two should be set; not CHECKed yet)
7. **Nested R2/R3 structures:**
   - Flattened into columns where they are queried: contract guarantee/option, pick `frozen`/`resolved`, TPE/DPE fields on `cap_exception`.
   - Stored as JSON where they are only read whole: zone/play-type splits, line scores, tactics maps, lottery draws.
   - `pick_protection` has a `seq` column so one pick can carry year-specific protections.
8. **`DataQuality` (§9.1):**
   - Imported rows (`person`, `player`, `player_physical`, `team`, `contract`, `draft_pick`, `staff`) have a JSON per-field map, `data_quality`.
   - `player_attributes` has a per-row `data_quality` enum, since each row is one field.
9. **`CalendarPhase`:**
   - These are R2's Data Model values. `REGULAR_SEASON_OPENING` (R2 §5.1 row 12) is left out: it is an instant that transitions to phase 1, not a phase.
   - Sub-events are a separate `CalendarSubEvent` enum, plus `OFFSEASON_CAMP` (C6).
10. **`EventType`** is the game play-by-play enum (R3). R4's media `EventType` is called `MediaEventType`.
11. **Extra enums** not in the §5.1 registry are marked "(extra)" in `enums.ts`. They come from the research Data Model sections, for example:
    - `PersonKind`, `RosterSlotType`, `CapHoldKind`, `TradeAssetType`, `TradeStatus`, `TradeOfferStatus`
    - `Conference`, `Division`, `SeasonType`, `AttributeKey` (the §5.2 camelCase keys)
12. **`ViolationCode`:**
    - It is the union of R2 §4.10 and `@nba/cba`'s `TradeViolationCode`.
    - R2 writes `CASH_LIMIT_RECV` and `NOT_TRADABLE_10DAY`; cba writes `CASH_LIMIT_RECEIVE` and `NOT_TRADABLE_TEN_DAY`. The cba spellings were chosen.
    - Warning-only codes (`ROSTER_UNDER_MIN_2WEEK_CLOCK`) are included.
13. **`CapHoldKind`** is spelled like cba (`FULL_BIRD`/`EARLY_BIRD`/`NON_BIRD`), not R2's abbreviated `FA_BIRD/EARLY/NON`. `INCOMPLETE_ROSTER` is added.
14. **Drift guards:** `enums.test.ts` checks enums against `@nba/cba` at the type level.
    - Exact equality: `ContractType`, `SigningMechanism`, `OptionType`, `GuaranteeType`, `BirdRightsLevel`, `HardCapLevel`, `TeamCapStatus`.
    - Subset checks: cba's trade violation codes, signing exceptions, cap-hold kinds, pick-protection kinds and trade-asset kinds.

    `@nba/cba` is a test-only devDependency, so the runtime dependency direction stays `core ← schema ← cba`.
15. **`game_sim_input.snapshot`** is a BLOB with a `snapshot_codec` column (`'zstd'` or `'none'`), so compression can be added without a schema change.
