import { evaluateMoveGrade, savedMoveGrade, type MoveGrade } from './moveGrades.js';
import { person, saveMeta, transactionLedger, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { readGmTenure } from './gmCareer.js';

export interface GmMovesDto {
  attribution: 'VERIFIED' | 'UNAVAILABLE';
  moves: { id: string; date: string; season: number; kind: 'TRADE' | 'SIGNING' | 'EXTENSION' | 'DRAFT_PICK';
    players: string[]; picks: string[]; teams: string[]; detail: string | null; attributed: boolean; grade: MoveGrade | null; gradeReason: string | null }[];
  notes: string[];
}
/** Project immutable team transaction receipts; never derive a past owner from today's roster or pick holder. */
export function gmMovesView(save: SaveHandle): GmMovesDto {
  const meta = save.db.select().from(saveMeta).get()!;
  const tenure = readGmTenure(meta.settings.gmCareer, meta.userTeamId);
  const verified = !!tenure && tenure.startDate <= meta.currentDate;
  const names = new Map(save.db.select({ id: person.id, first: person.firstName, last: person.lastName }).from(person).all().map(p => [p.id, `${p.first} ${p.last}`.trim()]));
  const kinds = { TRADE: 'TRADE', SIGN: 'SIGNING', RE_SIGN: 'SIGNING', EXTEND: 'EXTENSION', DRAFT_PICK: 'DRAFT_PICK' } as const;
  const rows = meta.userTeamId ? save.db.select().from(transactionLedger).where(eq(transactionLedger.teamId, meta.userTeamId)).all()
    .filter(r => r.type in kinds && r.date <= meta.currentDate && (!verified || r.date >= tenure.startDate)) : [];
  const unique = new Map<string, typeof rows[number]>();
  for (const row of [...rows].sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id))) {
    const id = `${row.type}:${row.transactionId}`;
    if (!unique.has(id)) unique.set(id, row);
  }
  return { attribution: verified ? 'VERIFIED' : 'UNAVAILABLE', moves: [...unique.values()].sort((a, b) => b.date.localeCompare(a.date) || a.transactionId.localeCompare(b.transactionId))
    .map(r => { const grade=verified?savedMoveGrade(save,r):null; const candidate=grade?null:evaluateMoveGrade(save,r); return { id: `${r.type}:${r.transactionId}`, date: r.date, season: r.season, kind: kinds[r.type as keyof typeof kinds],
      players: r.playerIds.map(id => names.get(id) ?? id), picks: r.pickIds, teams: r.teamIds, detail: r.notes, attributed: verified, grade, gradeReason:grade?null:candidate?.grade?'Ready to record a following-season production grade.':candidate?.reason??'Evidence unavailable.' }; }),
    notes: ['Stored team transaction receipts only: trades, signings, extensions and draft selections. Saved retrospective grades use following-ledger-season Win Shares as a game-convention production proxy, not WAR or cost efficiency.',
      'Verified tenure filters receipts by their original team and date; it does not imply every team action was manually initiated. Draft pedigree and current asset ownership cannot establish a missing transaction date.',
      ...(!verified ? ['GM tenure evidence is unavailable. These franchise records are not credited to your career.'] : []),
      'Grading window = ledger season + 1, across all recorded team stints, not wins caused for this franchise. Solo grades: A ?8 WS, B ?5, C ?2, D ?0, F <0. Player-only trade balance: A ?5 WS, B ?2, C ??2, D ??5, F <?5. Mixed pick/cash trades stay ungraded.',
      'Missing receipt history is unavailable. No entries are reconstructed from imported contracts, draft pedigree or current ownership.'] };
}
