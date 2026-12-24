import { offerSheet, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';

export interface OfferSheetReservation {
  offeringTeamId: string; sheetId: string; playerId: string; amount: number; renounced: false;
  /** How the offering team funds the sheet: cap room, or its Non-Taxpayer MLE (user-approved 2026-11-07). */
  mechanism: 'CAP_ROOM' | 'NT_MLE';
}

/**
 * Article XI 5(c): a signed, unresolved offer sheet keeps the offering team's room reserved
 * until the prior team decides. Every book builder (signings and trades) must count each PENDING
 * sheet's offering-team cap amount as a hold for the offering team (year one, or the average
 * salary for an Arenas sheet), so this is the single source of that rule. An NT-MLE sheet also
 * reserves that exception amount and the First Apron hard cap its use triggers.
 * `playerId` is a pseudo id that never collides with a real cap-hold replacement.
 */
export function offerSheetReservations(save: SaveHandle, capSeason: number, opts: { teamId?: string; excludeOfferSheetId?: string } = {}): OfferSheetReservation[] {
  return save.db.select().from(offerSheet).where(eq(offerSheet.status, 'PENDING')).all()
    .filter(r => r.terms.years[0]?.season === capSeason && r.id !== opts.excludeOfferSheetId && (!opts.teamId || r.offeringTeamId === opts.teamId))
    .map(r => {
      const salaries = r.terms.years.map(y => y.baseSalary);
      const amount = r.arenasProvision ? salaries.reduce((a, b) => a + b, 0) / salaries.length : salaries[0]!;
      return { offeringTeamId: r.offeringTeamId, sheetId: r.id, playerId: `offer-sheet:${r.id}`, amount, renounced: false as const,
        mechanism: r.terms.mechanism === 'NT_MLE' ? 'NT_MLE' as const : 'CAP_ROOM' as const };
    });
}
