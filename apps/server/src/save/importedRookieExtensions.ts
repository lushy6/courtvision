import { createHash } from 'node:crypto';
import type { LeagueFile } from '@nba/league-import';
import { cbaEvidence, contract, contractExtension, contractYear, extensionOffer, type ContractHistoryPayload, type EvidenceContractYear, type ExtensionSnapshot, type SaveHandle } from '@nba/schema';
import { and, eq, gte } from 'drizzle-orm';
import { extensionClock } from '../contracts/extensionClock.js';
import { originalTermSnapshot, parseFixedExtensionAgreement, readAcceptedCommitments } from './extensionCommitments.js';

/**
 * P12-5: split imported rookie-scale extensions signed before the save starts (P10-6 `PENDING_START`) into the
 * current ROOKIE_SCALE Year 4 plus an accepted ROOKIE extension commitment from the extension's first season.
 *
 * Honest representation, two steps around the labelled import baseline:
 *  1. `prepare` (before the baseline): the merged row becomes ROOKIE_SCALE / ROOKIE_EXCEPTION and keeps only its
 *     rookie years, so the baseline derives the four-season rookie term (U5/U13 conventions) for it.
 *  2. `commit` (after the baseline): the sourced extension years are restored unchanged and recorded as a RESOLVED
 *     ROOKIE_FIXED agreement citing that baseline revision, executed at the save-start noon clock (the real
 *     signing date stays in the import evidence; the game cannot backdate execution before its own history).
 *     Cap books are unchanged; the accepted ROOKIE kind carries the pre-start poison-pill trade block.
 * Ineligible rows stay merged: agreed years must be option-free, fully guaranteed, bonus-free (a final-year player
 * option is not representable in the accepted-extension model), and the baseline must be KNOWN.
 */
export const IMPORTED_ROOKIE_EXTENSION_MODEL = 'GAME_IMPORTED_ROOKIE_EXTENSION_SPLIT_V1';

type Split = { contractId: string; playerId: string; teamId: string; firstSeason: number; signedDate: string; future: (typeof contractYear.$inferSelect)[]; before: { type: string; mechanism: string } };
export interface PendingSplitPlan { splits: Split[]; skipped: { contractId: string; reason: string }[] }

const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const envelope = (value: unknown): ExtensionSnapshot => ({ version: 1, data: JSON.parse(JSON.stringify(value)) });
const evidenceYear = (y: typeof contractYear.$inferSelect): EvidenceContractYear => ({ season: y.season, baseSalary: y.baseSalary, capHit: y.capHit, taxHit: y.taxHit,
  guaranteeType: y.guaranteeType as EvidenceContractYear['guaranteeType'], guaranteeAmount: y.guaranteeAmount, optionType: y.optionType as EvidenceContractYear['optionType'],
  optionExercised: y.optionExercised ?? null, likelyBonus: y.likelyBonus, unlikelyBonus: y.unlikelyBonus });

export function preparePendingRookieExtensionSplits(save: SaveHandle, league: LeagueFile): PendingSplitPlan {
  const plan: PendingSplitPlan = { splits: [], skipped: [] };
  for (const entry of league.contracts) {
    const ev = (entry as { rookieScaleExtension?: { status: string; extensionFirstSeason: number; signedDate: string } }).rookieScaleExtension;
    if (ev?.status !== 'PENDING_START') continue;
    const c = save.db.select().from(contract).where(eq(contract.id, entry.contract.id)).get();
    if (!c) continue;
    const skip = (reason: string) => plan.skipped.push({ contractId: c.id, reason });
    const future = save.db.select().from(contractYear).where(and(eq(contractYear.contractId, c.id), gte(contractYear.season, ev.extensionFirstSeason))).all().sort((a, b) => a.season - b.season);
    const rookieYears = save.db.select().from(contractYear).where(eq(contractYear.contractId, c.id)).all().filter((y) => y.season < ev.extensionFirstSeason);
    if (!future.length || !rookieYears.length) { skip('No rookie Year 4 or extension years in the imported row.'); continue; }
    const bad = future.find((y) => y.optionType !== 'NONE' || y.guaranteeType !== 'FULL' || y.guaranteeAmount !== y.baseSalary || y.likelyBonus || y.unlikelyBonus
      || y.capHit !== y.baseSalary || y.taxHit !== y.baseSalary || y.isReimbursedMin);
    if (bad) { skip(`${bad.season} carries ${bad.optionType !== 'NONE' ? `a ${bad.optionType} option` : 'non-standard guarantee/bonus terms'}, which the accepted-extension model cannot represent; kept merged.`); continue; }
    plan.splits.push({ contractId: c.id, playerId: c.playerId, teamId: c.teamId, firstSeason: ev.extensionFirstSeason, signedDate: ev.signedDate, future, before: { type: c.type, mechanism: c.mechanism } });
    save.db.delete(contractYear).where(and(eq(contractYear.contractId, c.id), gte(contractYear.season, ev.extensionFirstSeason))).run();
    save.db.update(contract).set({ type: 'ROOKIE_SCALE', mechanism: 'ROOKIE_EXCEPTION' }).where(eq(contract.id, c.id)).run();
  }
  return plan;
}

export function commitPendingRookieExtensionSplits(save: SaveHandle, plan: PendingSplitPlan, startDate: string): { split: string[]; skipped: { contractId: string; reason: string }[] } {
  const clock = extensionClock(startDate), at = clock.evidenceAsOf;
  const split: string[] = [], skipped = [...plan.skipped];
  for (const s of plan.splits) {
    const restore = (reason: string) => {
      for (const y of s.future) save.db.insert(contractYear).values(y).run();
      save.db.update(contract).set({ type: s.before.type as typeof contract.$inferInsert['type'], mechanism: s.before.mechanism as typeof contract.$inferInsert['mechanism'] }).where(eq(contract.id, s.contractId)).run();
      skipped.push({ contractId: s.contractId, reason });
    };
    const historyRef = `hist:v1:CONTRACT_HISTORY:${s.contractId}:import-baseline`;
    const history = save.db.select().from(cbaEvidence).where(eq(cbaEvidence.id, historyRef)).get();
    if (!history || history.status !== 'KNOWN' || !history.payload) { restore('Import baseline history is not KNOWN for the rookie Year 4 term; kept merged.'); continue; }
    if (clock.executedOnET >= `${s.firstSeason}-07-01`) { restore('Save starts on or after the extension start; nothing pending to split.'); continue; }
    const originalTerm = originalTermSnapshot(historyRef, history.payload as ContractHistoryPayload);
    const agreedYears = s.future.map(evidenceYear);
    const evidenceIds = [historyRef];
    const source = { model: IMPORTED_ROOKIE_EXTENSION_MODEL, contractId: s.contractId, signedDate: s.signedDate, firstSeason: s.firstSeason, agreedYears };
    const validationInputHash = sha({ source, originalTerm, at });
    const agreement = parseFixedExtensionAgreement(JSON.parse(JSON.stringify({ version: 1, data: { kind: 'ROOKIE_FIXED', playerId: s.playerId, contractId: s.contractId, negotiatingTeamId: s.teamId,
      firstSeason: s.firstSeason, execution: { at, onET: clock.executedOnET, clockPolicy: clock.policy }, originalTerm, firstYearTerms: { kind: 'FIXED', amount: agreedYears[0]!.baseSalary },
      agreedYears, adjustmentPolicy: 'CBA_2023_FIXED_EXTENSION_START_RECONCILIATION_V1', evidenceIds, validationInputHash } })));
    const offerId = `imported-rookie-extension:${s.contractId}`, extensionId = `contract-extension:${offerId}`;
    const label = `Imported real rookie-scale extension signed ${s.signedDate} (${agreedYears.length} years from ${s.firstSeason}); recorded at save start under ${IMPORTED_ROOKIE_EXTENSION_MODEL}.`;
    save.db.insert(extensionOffer).values({ id: offerId, teamId: s.teamId, playerId: s.playerId, contractId: s.contractId, kind: 'ROOKIE', status: 'ACCEPTED',
      createdAt: at, respondOn: clock.executedOnET, expiresAt: clock.executedOnET, idempotencyKey: offerId, requestHash: sha({ offerId, source }), stateVersion: IMPORTED_ROOKIE_EXTENSION_MODEL,
      proposal: envelope({ kind: 'ROOKIE_FIXED', imported: true, label, agreedYears }), evidenceIds, inputHash: validationInputHash, ruleVersion: IMPORTED_ROOKIE_EXTENSION_MODEL, modelVersion: IMPORTED_ROOKIE_EXTENSION_MODEL,
      originalTermSnapshot: envelope({ playerId: s.playerId, contractId: s.contractId, originalTerm }), responseSnapshot: envelope({ outcome: 'ACCEPTED', at, onET: clock.executedOnET, imported: true, label }),
      validationSnapshot: envelope({ imported: true, source }), acceptanceReceipt: envelope({ extensionId, imported: true, inputHash: validationInputHash }) }).run();
    for (const y of s.future) save.db.insert(contractYear).values(y).run();
    save.db.insert(contractExtension).values({ id: extensionId, offerId, contractId: s.contractId, kind: 'ROOKIE', executedAt: at, executedOnET: clock.executedOnET, firstSeason: s.firstSeason,
      agreedTerms: agreement as unknown as ExtensionSnapshot, originalTermSnapshot: envelope({ playerId: s.playerId, contractId: s.contractId, originalTerm }),
      validationSnapshot: envelope({ imported: true, source }), evidenceIds, resolutionState: 'RESOLVED', resolvedSchedule: agreedYears,
      financialAuthorityHash: sha({ model: IMPORTED_ROOKIE_EXTENSION_MODEL, agreedYears }), resolvedAt: at }).run();
    // Self-check with the canonical reader; a failure keeps the save honest by aborting the seed transaction.
    const read = readAcceptedCommitments(save, { contractId: s.contractId });
    if (read.blockers.length || read.commitments.length !== 1) throw new Error(`P12-5 split of ${s.contractId} failed canonical commitment read: ${read.blockers.map((b) => b.detail).join('; ')}`);
    split.push(s.contractId);
  }
  return { split, skipped };
}
