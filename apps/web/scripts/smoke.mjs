import assert from 'node:assert/strict';

const apiUrl = process.env.NBA_API_URL ?? 'http://127.0.0.1:4000';
const webUrl = process.env.NBA_WEB_URL ?? 'http://127.0.0.1:3000';
const getJson = async (path) => {
  const response = await fetch(`${apiUrl}/api${path}`);
  assert.equal(response.status, 200, path);
  return response.json();
};
const visibleText = (html) => html
  .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
  .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
  .replace(/<!--[\s\S]*?-->/g, '')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&amp;/g, '&').replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"')
  .replace(/\s+/g, ' ').trim();

async function checkPage(path, phrases, status = 200, hasTable = true) {
  const response = await fetch(`${webUrl}${path}`);
  assert.equal(response.status, status, `${path} HTTP status`);
  const html = await response.text();
  const text = visibleText(html);
  // Next can send a 404 fallback in its hydration payload rather than initial body markup.
  const content = status === 404 ? html : text;
  for (const phrase of phrases) assert.ok(content.includes(phrase), `${path} missing content: ${phrase}`);
  if (status === 200 && hasTable) {
    assert.ok(html.includes('<caption'), `${path} missing table caption`);
    assert.ok(html.includes('scope="col"'), `${path} missing column headers`);
  } else if (status === 404) {
    assert.ok(html.includes('name="robots" content="noindex"'), `${path} missing 404 robots directive`);
  }
  console.log(`${status} ${path}: ${phrases.length} content checks passed`);
  return html;
}

const [league, teams, roster, player, sheet, picks] = await Promise.all([
  getJson('/league'), getJson('/teams'), getJson('/teams/BOS/roster'),
  getJson('/players/tatumja01'), getJson('/teams/BOS/cap-sheet'), getJson('/teams/PHX/picks'),
]);
assert.equal(teams.length, 30);
const userConf = teams.find((t) => t.id === league.userTeamId)?.conference ?? 'EAST';
const fullName = (t) => `${t.city} ${t.name}`;
const byConf = (c) => teams.filter((t) => t.conference === c).map(fullName);
const leagueHtml = await checkPage('/', [userConf === 'WEST' ? 'Western Conference Overview' : 'Eastern Conference Overview', league.saveName, 'Salary Cap', 'Luxury Tax', 'League Distance-to-Cap', 'Front Office', ...byConf(userConf)]);
assert.equal((leagueHtml.match(/data-user-team="true"/g) ?? []).length, league.userTeamId ? 1 : 0);
await checkPage('/?view=east', ['Eastern Conference Overview', ...byConf('EAST')]);
await checkPage('/?view=west', ['Western Conference Overview', ...byConf('WEST')]);
await checkPage('/?view=finance', ['League Payrolls', ...teams.map(fullName)]);
await checkPage('/?view=draft', ['League Draft Capital', ...teams.map(fullName)]);
await checkPage('/?view=transactions', ['Transaction History'], 200, false);

const rosterHtml = await checkPage('/teams/bos', ['First team roster', 'OVR', 'Yrs', 'Cap hit', ...roster.players.map((p) => p.name)]);
for (const p of roster.players) {
  const row = rosterHtml.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g)?.find((r) => r.includes(`href="/players/${p.id}"`));
  assert.ok(row, `Missing roster row for ${p.id}`);
  // Roster shows the 0–99 overall badge (see Ovr in components/ui.tsx), not the 1–20 attribute scale.
  const displayed = row.match(/class="ovr[^"]*">([^<]+)</)?.[1];
  assert.equal(displayed, p.overall === null ? '—' : String(p.overall), `${p.id} overall badge`);
}
// Attribute provenance is a ◆ marker on GENERATED values (legend: "generated estimate"), not a quality column.
const playerHtml = await checkPage('/players/tatumja01', [player.name, 'Contract', 'Shooting', 'Finishing', 'Playmaking', 'Defense', 'Rebounding', 'Physical', 'Mental', 'generated estimate']);
assert.equal((playerHtml.match(/<span class="gen-mark" title="Generated estimate"/g) ?? []).length, player.attributes.filter((a) => a.quality === 'GENERATED').length, 'one ◆ marker per generated attribute');
await checkPage('/teams/BOS/cap-sheet', ['Five-season cap sheet', 'Total team salary', 'Available signing exceptions', ...sheet.seasons.map((s) => `${s}–${String(s + 1).slice(-2)}`)]);
await checkPage('/teams/PHX/picks', ['Owned draft picks', 'Owed-away draft picks', '2027', 'HOU', ...picks.owedAway.filter((p) => p.protection).map((p) => p.protection)]);
const lottery = await getJson('/draft-lottery');
await checkPage('/draft-lottery', ['Draft lottery', lottery.status === 'COMPLETE' ? 'First-round draft order' : lottery.status === 'SCHEDULED' ? 'Lottery scheduled' : 'Waiting for the playoff field'], 200, lottery.status === 'COMPLETE');
const board = await getJson('/draft');
await checkPage('/draft', ['Draft board', board.status === 'READY' ? 'Media big board' : board.status === 'WAITING_FOR_CLASS' ? 'Waiting for the draft class' : 'Draft class needs attention'], 200, board.status === 'READY');
const room = await getJson('/draft/room');
assert.equal(room.tradesEnabled, false);
await checkPage('/draft/room', ['Draft room', room.status === 'NOT_OPEN' ? 'Draft not open' : room.status === 'COMPLETE' ? 'Draft complete' : 'On the clock', 'Draft order']);
const offseason = await getJson('/offseason');
assert.ok(!offseason.readiness.blockers.some((b) => b.code === 'DRAFT_UNAVAILABLE'), 'Offseason must use the real draft readiness');
await checkPage('/offseason', ['Offseason', 'Calendar', 'Free agency', 'Ready for']);
for (const path of ['/teams/XXX', '/teams/XXX/cap-sheet', '/teams/XXX/picks', '/players/nobody01']) {
  await checkPage(path, ['Record not found'], 404);
}
console.log('Read-only web smoke checks passed.');

const setup = await checkPage('/exhibition', ['Exhibition', 'Home team', 'Away team', 'Game seed', 'Simulate game', 'Exhibition preview'], 200, false);
assert.ok(setup.includes('method="get"'), 'Exhibition must use a GET form');
assert.match(setup, /<button\b(?=[^>]*name="run")(?=[^>]*value="1")[^>]*>/, 'Simulation needs an explicit submission marker');
assert.ok(!visibleText(setup).includes('Final score'), 'Setup must not run a game');
const resultPath = '/exhibition?home=BOS&away=LAL&seed=1&run=1';
const resultHtml = await checkPage(resultPath, ['Final score', 'Box score', 'Team comparison', 'Advanced performance', 'True shooting%', 'Play-by-play', 'Q1', 'Q4', 'MIN', 'OREB', 'DREB', 'Exhibition preview']);
const simulatedResponse = await fetch(`${apiUrl}/api/exhibition?home=BOS&away=LAL&seed=1`);
assert.equal(simulatedResponse.status, 200);
const simulated = await simulatedResponse.json();
const resultText = visibleText(resultHtml);
assert.equal(resultText.includes('Neutral ratings were used'), (simulatedResponse.headers.get('x-exhibition-model-note') ?? '').includes('missing attribute values use neutral fallback'), 'General model notes must not be labeled as missing ratings');
for (const score of [simulated.result.box.homeScore, simulated.result.box.awayScore]) {
  assert.ok(resultText.includes(String(score)), `Missing final score ${score}`);
}
for (const player of simulated.result.playerLogs) {
  assert.ok(resultText.includes(player.name), `Missing player box score for ${player.name}`);
}
for (const [query, message] of [
  ['home=BOS&away=BOS&seed=1&run=1', 'Choose different home and away teams'],
  ['home=BOS&away=LAL&seed=-1&run=1', 'Seed must be a whole number'],
  ['home=BOS&away=LAL&seed=4294967296&run=1', 'Seed must be a whole number'],
  ['home=XXX&away=LAL&seed=1&run=1', 'A selected team is missing'],
  ['home=BOS&home=LAL&away=LAL&seed=1&run=1', 'Use one home team'],
  ['home=BOS&away=LAL&seed=1&run=0', 'Select Simulate game'],
]) {
  const html = await checkPage(`/exhibition?${query}`, ['Game could not start', message], 200, false);
  assert.ok(html.includes('role="alert"'), 'Exhibition errors must be accessible alerts');
  assert.ok(!visibleText(html).includes('Final score'), 'Invalid input must not show a completed game');
}
console.log('Exhibition setup, result and validation smoke checks passed.');
