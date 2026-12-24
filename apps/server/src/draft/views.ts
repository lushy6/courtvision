import { person, prospect, type SaveHandle } from '@nba/schema';
import { and, eq } from 'drizzle-orm';
import { ageOn } from '../save/readModel.js';
import { draftClassState, validDraftYear } from './service.js';
import { estimateSpread } from './generate.js';
import type { DraftBoardDto, PublicProspect } from './types.js';

/** Public projection only: hidden attributes are never selected or spread into DTOs. */
export function draftBoardView(save: SaveHandle, year: number): DraftBoardDto {
  if (!validDraftYear(year)) throw new Error('Invalid draft year');
  const state = draftClassState(save, year);
  const estimateLabel = 'Media estimates · OVR 0–99 · ranges widen for younger and less-scouted pathways · age on June 30';
  if (!state.header) return { year, status: 'WAITING_FOR_CLASS', estimateLabel, prospects: [] };
  if (!state.intact) return { year, status: 'INCOMPLETE', estimateLabel, prospects: [] };
  const rows = save.db.select({ id: prospect.personId, firstName: person.firstName, lastName: person.lastName,
    birthDate: person.birthDate, position: prospect.position, pathway: prospect.pathway })
    .from(prospect).innerJoin(person, eq(person.id, prospect.personId))
    .where(and(eq(prospect.draftYearEligible, year), eq(prospect.withdrawn, false))).all();
  const byId = new Map(rows.map(row => [row.id, row]));
  const prospects: PublicProspect[] = [];
  for (const entry of state.board!.entries) {
    const row = byId.get(entry.prospectId); if (!row) continue;
    const estimatedOverall = Math.round(entry.score);
    const age = ageOn(row.birthDate, `${year}-06-30`)!;
    // Width comes from public facts only (pathway, age), never from hidden development variance.
    const spread = estimateSpread(row.pathway, age);
    prospects.push({ id: row.id, name: `${row.firstName} ${row.lastName}`, age,
      position: row.position, pathway: row.pathway, estimatedOverall, estimatedRangeLow: Math.max(0, estimatedOverall - spread),
      estimatedRangeHigh: Math.min(99, estimatedOverall + spread), rank: entry.rank, generated: true });
  }
  prospects.sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id));
  return { year, status: 'READY', estimateLabel, prospects };
}
