# CourtVision interface direction

Research and implementation: 1 November 2026. This is the embedded interface of the standalone Windows application, built with Next.js; the product is a local basketball management game.

## Verified reference

Soccer Manager **2027** is available and verifiable; no fallback to an older edition was necessary. The studio's [official global launch announcement](https://invinciblesstudio.com/soccer-manager-2027-launches-globally/) describes the refreshed colour scheme and Steam interface adapted for larger monitors. Its [official beta announcement](https://invinciblesstudio.com/soccer-manager-2027-open-beta-now-available/) also identifies the desktop UI and tactics refresh. The [developer-published Steam store](https://store.steampowered.com/app/3217240/) currently identifies the game as Soccer Manager 2027. Its older initial app release date belongs to the continuously updated app and should not be mistaken for the 2027 edition's launch date.

Actual screenshots were retrieved from the [Steam appdetails endpoint](https://store.steampowered.com/api/appdetails?appids=3217240), then visually inspected at full resolution. The following are vendor store screenshots, not community recreations:

- [Tactics / instructions screenshot](https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/3217240/a0d000a87b7ee7bf504c31bd95856aec4803ae4f/ss_a0d000a87b7ee7bf504c31bd95856aec4803ae4f.1920x1080.jpg): persistent narrow left navigation, turquoise selected row, compact top resources/date/action strip, club identity, outlined panels, and turquoise tab underlines.
- [League table screenshot](https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/3217240/f26a5a8ef6b228c74afd8c4b2d64184078f11e8e/ss_f26a5a8ef6b228c74afd8c4b2d64184078f11e8e.1920x1080.jpg): large table occupying the primary workspace, tightly spaced alternating dark rows, restrained secondary statistics, and a highlighted managed club.

Screenshots were used as design evidence only. No vendor screenshot, logo, kit, face, font, background, or game artwork is bundled in CourtVision.

## Adaptation and tokens

The selected approach uses a 216px persistent management rail, a 72px status header, and a fluid table workspace. A top-only navigation approach would lose the reference's management-game character; a tactics-board-first approach would obscure the roster and cap work already available. The implemented rail therefore exposes only functioning League, Exhibition, Roster, Cap sheet, and Draft picks routes. Viewing another team's page updates the contextual team links and identity; the league table still marks the user's saved franchise.

| Role | Value | Reason |
| --- | --- | --- |
| Workspace | `#0b1420` | Quiet dark blue ground for long desktop sessions |
| Navigation | `#08121e` | Separates persistent management controls |
| Table surface | `#101e2c` | Clear distinction from surrounding chrome |
| Panel headers | `#182a39` | Separates section names from data |
| Active / action | `#35d6bf` | Reference-inspired turquoise navigation and primary action |
| Main text | `#edf3f5` | High contrast with navy panels |

Windows-native Segoe UI carries the interface, with tabular numbers for aligned salaries, ratings, clocks and scores. Standard body text is 14px, tables 12–13px, panel headings 16px, and page titles 28px. Original text monograms identify franchises without relying on licensed crests. Strong emphasis is reserved for the active location, primary simulation button, and final score; the rest uses thin rules, modest radii and flat surfaces. No decorative gradient, animated entrance, external font request, or invented season statistic is needed.

```text
Management rail | Season / phase      Franchise date | Play exhibition
Club identity   | Page and context
League          | Salary thresholds / game setup
Exhibition      | Dense management table / final score
Roster          | Secondary detail tables
Cap sheet       |
Draft picks     | Ratings 1–20 / USD
```

## Exhibition behavior

`/exhibition` loads teams and league on the server with `cache: 'no-store'`. A native GET form submits `home`, `away`, an unsigned 32-bit integer `seed` (default `1`), and explicit `run=1`. Opening setup alone never simulates; the API query omits `run`. Duplicate parameters, unknown teams, identical teams, invalid seeds, roster eligibility errors, and local-service failures display readable messages beside the form. The backend remains authoritative for roster eligibility.

The result consumes only the type import `ExhibitionDto` from `@nba/server/api`. It presents a final home/away scoreboard, dynamic quarter/overtime columns, starter and DNP indicators, exact minutes:seconds from deciseconds, all basic player statistics, grouped shooting/possession/defense comparisons, and an optional collapsed play feed. The pure `@nba/engine/analytics` entry derives the advanced team comparison without loading server or database runtime code. Player rebounds and team rebounds remain distinct. Only when the API model-note header specifically reports missing attributes using neutral fallback does a visible status explain the substituted ratings; general model notes alone do not imply missing ratings. Exhibition is labeled a preview and explicitly leaves franchise date, health, and records unchanged. Its initial league-average profile is fitted, while player-level calibration and season integration remain unfinished. There is no season-advance control or claim of completed M2.

## Accessibility and verification boundary

Navigation exposes its current page; the interface has a skip link, visible keyboard focus, labeled native controls, semantic table headings and captions, keyboard-focusable horizontal table regions, and error alerts. At narrower sizes the rail becomes a horizontal navigation bar, forms stack, and tables retain their columns inside scroll regions. Reduced-motion preferences are respected; this interface needs no nonessential animation.

Verification completed in this session:

- `npm run typecheck -w @nba/web` passed after the parallel engine worker resolved its transient implicit-any errors.
- `git diff --check -- apps/web` passed.
- With explicit coordinator authorization, ran an isolated Next development instance on `127.0.0.1:3002` against the coordinator's local API on `127.0.0.1:4002`. `NBA_WEB_URL=http://127.0.0.1:3002 NBA_API_URL=http://127.0.0.1:4002 npm run smoke -w @nba/web` passed all existing management-screen checks, 30-team content, 1–20 ratings, unknown-record 404s, Exhibition setup, BOS–LAL result/player rows, and same-team/negative-seed/overflow-seed/unknown-team/duplicate-parameter/invalid-submission validation alerts.
- The React renderer reordered button attributes; the new smoke assertion was corrected to check the submission marker independently of attribute order.
- Attempted browser inspection through the available computer-use browser tool. It returned **“The browser access host is unavailable.”** No Chrome DevTools connector was available. Responsive layout, native keyboard interaction, and rendered screenshot review therefore remain unverified in this worker session; semantic HTML/source and live HTTP content were checked.

The worker stops its development instance before handoff. Production build, packaging, native Electron smoke tests, and full engine verification belong to coordinator integration. No engine, API, desktop, root configuration, or production-build source is changed by this worker.
