/**
 * Basketball-Reference draft page (`/draft/NBA_<year>.html`) → one row per selection.
 * Round comes from the "Round N" over-header rows that precede each round's picks.
 * `bbrefTeam` is the selecting team as BBRef lists it (draft-night trades are not resolved here).
 */
export interface BbrefDraftEntry {
  year: number;
  round: number;
  pick: number;
  bbrefTeam: string;
  playerId: string;
}

export function parseDraftPage(html: string, year: number): BbrefDraftEntry[] {
  const start = html.indexOf('id="stats"');
  if (start < 0) throw new Error(`Draft ${year}: stats table not found`);
  const end = html.indexOf('</table>', start);
  const table = html.slice(start, end < 0 ? undefined : end);
  const out: BbrefDraftEntry[] = [];
  let round = 0;
  for (const row of table.split('<tr').slice(1)) {
    const header = /data-stat="header_draft"[^>]*>\s*Round\s+(\d+)/.exec(row);
    if (header) { round = Number(header[1]); continue; }
    const pick = /data-stat="pick_overall"[^>]*csk="(\d+)"/.exec(row);
    const team = /data-stat="team_id"[^>]*>(?:<a[^>]*>)?([A-Z]{3})</.exec(row);
    const player = /data-stat="player"[^>]*>\s*<a href='\/players\/[a-z]\/([a-z0-9]+)\.html'/.exec(row);
    if (!pick || !team || !player) continue;
    if (round < 1) throw new Error(`Draft ${year}: pick ${pick[1]} precedes any round header`);
    out.push({ year, round, pick: Number(pick[1]), bbrefTeam: team[1]!, playerId: player[1]! });
  }
  if (out.length < 30) throw new Error(`Draft ${year}: only ${out.length} selections parsed`);
  return out;
}
