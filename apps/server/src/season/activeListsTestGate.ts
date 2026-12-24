/** Shared by the real-league Task 4A suites: local runs may skip, required CI runs must fail. */
export function requireActiveListLeague(hasLeague: boolean, required = process.env.NBA_REQUIRE_LEAGUE): void {
  if (!hasLeague && required === '1') {
    throw new Error('Task 4A integration requires data/league-2026-27.json when NBA_REQUIRE_LEAGUE=1; install the real league fixture before running this gate.');
  }
}
