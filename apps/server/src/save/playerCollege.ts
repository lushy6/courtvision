import type { SaveHandle } from '@nba/schema';
import nbaBiographies from '../history/nba-biography-receipts.json' with { type: 'json' };
import bbrefBiographies from '../history/bbref-biography-receipts.json' with { type: 'json' };

const bbrefByNbaId: Readonly<Record<string, { bbrefId: string }>> = bbrefBiographies.found;
const colleges = new Map<string, string>();
for (const { nbaId, school } of nbaBiographies.players) {
  const college = normalizeSchool(school);
  if (!college) continue;
  const bbrefId = bbrefByNbaId[nbaId]?.bbrefId;
  colleges.set(String(nbaId), college);
  if (bbrefId) colleges.set(bbrefId, college);
}
const collegeLookup = JSON.stringify(Object.fromEntries(colleges));

export function normalizeSchool(school: string | null): string | null {
  const name = school?.trim();
  return name && name.toLowerCase() !== 'none' ? name : null;
}

export function collegeForExternalId(externalId: string): string | null {
  return colleges.get(externalId) ?? null;
}

export function backfillPlayerColleges({ sqlite }: SaveHandle): void {
  sqlite.transaction(() => {
    sqlite.prepare(`
      UPDATE person SET college = schools.value
      FROM json_each(?) AS schools
      WHERE person.college IS NULL AND person.kind = 'PLAYER' AND person.external_id = schools.key
    `).run(collegeLookup);
  })();
}
