# CourtVision desktop interface

The player-facing product is the [standalone Windows application](../desktop/README.md). This workspace supplies its interface; browser mode remains available for development.

Next.js App Router screens for the current save and a playable single-game exhibition preview. The persistent management shell provides league, exhibition, and contextual franchise navigation. All pages fetch the local API on the server with `cache: 'no-store'`. The only imports from `@nba/server/api` are TypeScript types; SQLite stays in the API process. See [UI_DESIGN.md](UI_DESIGN.md) for the verified Soccer Manager 2027 screenshot references and the original basketball adaptation.

From the repository root, create a save if you do not already have one:

```powershell
npm run new-save -w @nba/server -- --name default --team BOS
```

The imported `data/league-2026-27.json` must exist. Add `--force` only when you intend to replace an existing save.

Start the API in one PowerShell terminal:

```powershell
$env:SAVE = 'default'
$env:PORT = '4000'
npm run start -w @nba/server
```

Start the UI in another terminal:

```powershell
npm run dev -w @nba/web
```

Open <http://localhost:3000>. Set `NBA_API_URL` in the **web process** to use a different API origin; the default is `http://127.0.0.1:4000`.

| Route | Contents |
| --- | --- |
| `/` | Save/date/phase, cap lines, 30 teams by conference, highlighted user franchise |
| `/exhibition` | Home/away team selection and unsigned game seed; explicit Simulate game submission |
| `/exhibition?home=BOS&away=LAL&seed=1&run=1` | Final score, quarters/OT, player box scores, grouped team comparison, optional play-by-play |
| `/teams/BOS` | Roster with 1–20 overall ratings, injury and contract information |
| `/teams/BOS/cap-sheet` | Five-season commitments, options, guarantees, dead money, cap summary and exceptions |
| `/teams/PHX/picks` | Owned and owed-away picks, current owners and protection text |
| `/players/tatumja01` | Bio, contract years, 1–20 attributes and potential, data quality |

Replace the example team/player IDs with any ID in the save. Unknown records show a 404 page. Tables scroll horizontally on narrow screens, and full dollar amounts are available in the compact money values' tooltips.

Exhibition uses `GET /api/exhibition?home=BOS&away=LAL&seed=1`. The `run=1` parameter is a UI submission marker only; opening the setup screen does not simulate. Seed defaults to `1` and accepts integers from `0` to `4294967295`. The same teams, rosters, and seed reproduce the same result. Validation and roster eligibility failures appear beside the form. Games leave the franchise date, player health, and season records unchanged. The model is an **exhibition preview** with an initial fitted league-average profile; this screen does not provide season advancement or imply complete M2. Player-level realism and broader model calibration remain in progress.

Verification from the repository root:

```powershell
npx tsc -p tsconfig.json --noEmit
npx vitest run
npm run typecheck -w @nba/web
npm run smoke -w @nba/web  # API and web must be running with the imported league save
npm run build -w @nba/web
```

The smoke check verifies visible HTML for all management screens, all 30 league teams, roster rating conversion, protection text and unknown-record 404s. It also checks Exhibition setup, explicit GET submission, player/result content and input validation alerts. Override `NBA_WEB_URL` and `NBA_API_URL` if the UI/API run on other origins. For production mode, build first, stop the dev server, then run `npm run start -w @nba/web`.

Cap commitments include options and non-guaranteed years at their stated cap hit. Two-way salaries appear for reference and are excluded from team totals. Luxury tax assumes non-repeater status; exception availability reflects salary eligibility without a historical usage ledger. These are the existing M1 API assumptions. Roster, rating and contract accuracy depends on the imported snapshot and its data-quality flags; LAC/LAL's 16 standard contracts remain visible as imported.
