# CourtVision for Windows

CourtVision is delivered as a standalone Windows x64 application. Launch `CourtVision.exe` to open the game in its own window. It includes Electron, Node 24, the interface, the league service, SQLite, and the imported league dataset. The player does not need Node, npm, a browser, or running development servers.

## Launch the packaged app

The current portable build is:

```text
apps/desktop/dist/CourtVision-win32-x64/CourtVision.exe
```

Double-click the executable. Keep its containing folder intact; the DLLs and `resources` folder are part of the application. You can move that entire folder or make a Windows shortcut to its executable. This is a portable folder build, not an installer.

First launch creates a Boston franchise from the bundled 2026–27 dataset. Later launches reopen the same save without reseeding. Saves are stored outside the application, under:

```text
%APPDATA%/CourtVision/saves/
```

Use **File → Open save…** (`Ctrl+O`) to open an existing `.sqlite` or `.nbasave` file, including `saves/default.sqlite` from the checkout. The app remembers that selection and opens the selected file in place. **File → Open saves folder** shows the default save directory. F11 toggles fullscreen; the View menu also controls zoom. Closing the app closes its local services. Two instances cannot open the same application profile at once.

The application includes the M1 management views and the first M2 playable slice. Select **Exhibition** to choose home and away teams and a repeatable game seed, then **Simulate game**. Results include quarter scores, full player boxes, advanced team statistics, and a collapsible play-by-play feed. The engine handles regulation, overtime, fouls, automatic substitutions and fatigue.

Exhibitions do not advance your franchise date, update season records, change player health, or write game results into the save. For franchise play, use **Continue** to progress through the regular season, play-in and playoffs to a champion. Standings, schedules, box scores, inbox recaps, injuries and player development persist in the save. The **Tactics** page lets you set tempo, shot profile and rotation minutes.

The **Draft lottery** page shows the saved lottery result and first-round original-team positions. The draw runs automatically on the franchise calendar once the playoff field is known. Completed saves from earlier builds receive their missed lottery when opened. Supported pick protections and conveyances then resolve automatically, including retained picks and future rollover obligations. Each pick shows its rights status; linked swaps, pools and incomplete fallbacks remain pending with an expandable source description. Older saves recover source conditions only when their pick inventory matches the bundled import. Draft selections, free agency and the next season remain in development; Continue still stops after the champion. See [the continuation checkpoint](../../docs/PROGRESS.md) for pending work.

The embedded interface uses a persistent management navigation rail, club identity, a compact season/date header and turquoise accents inspired by verified Soccer Manager 2027 screenshots. Source references and adaptation decisions are in [UI_DESIGN.md](../web/UI_DESIGN.md).

## Developer commands

Run from the repo root on Windows x64 with Node 24 and the generated `data/league-2026-27.json` present:

```powershell
npm install
npm run desktop:build
npm run desktop
```

Build the portable executable:

```powershell
npm run desktop:package
```

The builder copies the current Node 24 executable and its compatible SQLite addon. Electron never loads the server's native addon. The UI is copied from Next's standalone output, including static assets, with symlinks dereferenced so it can be moved away from the checkout. The dataset and runtime outputs remain gitignored; saves are never included in the build.

Verification:

```powershell
npx tsc -p tsconfig.json --noEmit
npx tsc -p apps/web/tsconfig.json --noEmit
npm run typecheck -w @nba/desktop
npx vitest run
npm run smoke -w @nba/desktop
npm run smoke -w @nba/desktop -- "dist/CourtVision-win32-x64/CourtVision.exe"
```

The packaged smoke test copies the app outside the checkout, removes Node from the child process's PATH, starts a disposable application profile, loads all management screens and a completed exhibition in the actual Electron renderer, checks that Node APIs are unavailable in that renderer, and verifies that child processes and HTTP services stop on exit. Test artifacts and reports are left in a `nba-desktop-smoke-*` temporary directory for inspection. They do not touch the player's saves.

For startup issues, the native error dialog points to `%APPDATA%/CourtVision/desktop.log`. The services use dynamic loopback ports; no fixed port or external account is required. The renderer is sandboxed, has no Node integration, denies permission prompts and new windows, and blocks requests/navigation to other origins. There is no desktop telemetry, updater, or remote service dependency.
