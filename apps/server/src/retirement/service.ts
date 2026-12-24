import { and, eq, isNull, sql } from 'drizzle-orm';
import { noteExtensionMutationInTransaction } from '../contracts/extensionLifecycle.js';
import { ACCEPTED_EXTENSION_TERMINATION_UNSUPPORTED, readExtensionTerminationBlockers, type ExtensionTerminationBlocker } from '../contracts/extensionTermination.js';
import { deriveSeed, Rng, type IsoDate } from '@nba/core';
import {
  contract,
  contractYear,
  inboxMessage,
  injury,
  person,
  player,
  playerAttributes,
  playerGameLog,
  rosterSlot,
  saveMeta,
  type SaveHandle,
} from '@nba/schema';
import { ATTRIBUTE_KEYS, type AttributeKey } from '@nba/schema/enums';
import { overallRating, type Attributes } from '@nba/engine';
import { ageOn, progressionAgeFallback } from '../save/readModel.js';
import { evaluateRetirementCandidate } from './hazard.js';
import { scheduleRetiredCoaches } from '../coaching/retiredPipeline.js';
import type { RetiredPlayerSummary, RetirementCandidate, RetirementDeferral, RetirementRunResult } from './types.js';

const INJURY_SEVERITY_MAP: Record<string, number> = {
  CATASTROPHIC: 1.0,
  MAJOR: 0.8,
  CHRONIC: 0.6,
  SIGNIFICANT: 0.4,
  MODERATE: 0.2,
  MINOR: 0.05,
};

/**
 * Evaluates retirement for all active League players at the end of a season (MASTER_SPEC M5, R4 §4.2).
 *
 * Runs once per ending season inside the offseason transition/rollover transaction.
 * Idempotent: players with `retiredSeason !== null` are skipped.
 */
export function evaluateRetirements(
  save: SaveHandle,
  endingSeason: number,
  date: IsoDate,
  seed: number,
): RetirementRunResult {
  const meta = save.db.select().from(saveMeta).get();
  const userTeamId = meta?.userTeamId ?? null;

  // Active players
  const players = save.db.select().from(player).where(isNull(player.retiredSeason)).all();
  if (players.length === 0) {
    return {
      season: endingSeason,
      date,
      evaluatedCount: 0,
      retiredCount: 0,
      retirements: [],
      deferrals: [],
    };
  }

  // Preload person info
  const people = new Map(save.db.select().from(person).all().map((p) => [p.id, p]));
  const fallbackAge = progressionAgeFallback(
    players.map((p) => ({ yos: p.yos, birthDate: people.get(p.personId)?.birthDate ?? null })),
    date,
  );

  // Preload attributes and compute overall ratings
  const allAttrs = save.db.select().from(playerAttributes).all();
  const attrsByPlayer = new Map<string, Partial<Record<AttributeKey, number>>>();
  for (const a of allAttrs) {
    let map = attrsByPlayer.get(a.playerId);
    if (!map) {
      map = {};
      attrsByPlayer.set(a.playerId, map);
    }
    map[a.attrKey as AttributeKey] = a.current;
  }

  const getOvr = (pid: string): number => {
    const map = attrsByPlayer.get(pid);
    if (!map) return 60;
    const full = Object.fromEntries(
      ATTRIBUTE_KEYS.map((k) => [k, map[k] ?? 50]),
    ) as Attributes;
    return overallRating(full);
  };

  // Preload next season contracts
  const nextSeason = endingSeason + 1;
  const nextYears = save.db
    .select()
    .from(contractYear)
    .where(eq(contractYear.season, nextSeason))
    .all();
  const activeContracts = new Map(
    save.db
      .select()
      .from(contract)
      .where(isNull(contract.terminatedDate))
      .all()
      .map((c) => [c.id, c]),
  );

  const nextContractsByPlayer = new Map<string, { guaranteedAmount: number; teamId: string }>();
  for (const y of nextYears) {
    const parent = activeContracts.get(y.contractId);
    if (!parent) continue;
    nextContractsByPlayer.set(parent.playerId, {
      guaranteedAmount: y.guaranteeAmount,
      teamId: parent.teamId,
    });
  }

  // Preload current roster slots
  const slots = save.db.select().from(rosterSlot).all();
  const slotByPlayer = new Map(slots.map((s) => [s.playerId, s]));

  // Preload season game minutes to detect wentUnsigned
  const seasonGamesPlayed = new Set(
    save.db
      .select({ playerId: playerGameLog.playerId })
      .from(playerGameLog)
      .where(eq(playerGameLog.season, endingSeason))
      .groupBy(playerGameLog.playerId)
      .all()
      .map((r) => r.playerId),
  );

  // Preload injuries
  const activeInjuries = save.db.select().from(injury).where(isNull(injury.actualReturn)).all();
  const injuryByPlayer = new Map<string, number>();
  for (const inj of activeInjuries) {
    const sev = INJURY_SEVERITY_MAP[inj.class] ?? 0.1;
    const currentMax = injuryByPlayer.get(inj.playerId) ?? 0;
    if (sev > currentMax) injuryByPlayer.set(inj.playerId, sev);
  }

  const retiredSummaries: RetiredPlayerSummary[] = [];
  const deferrals: RetirementDeferral[] = [];
  const terminationByPlayer = new Map<string, ExtensionTerminationBlocker[]>();
  const unattributed: ExtensionTerminationBlocker[] = [];
  for (const blocker of readExtensionTerminationBlockers(save, date)) {
    if (!blocker.playerIds.length) unattributed.push(blocker);
    for (const id of blocker.playerIds) terminationByPlayer.set(id, [...(terminationByPlayer.get(id) ?? []), blocker]);
  }

  // Deterministic evaluation in stable playerId order
  for (const p of players.sort((a, b) => a.personId.localeCompare(b.personId))) {
    const pInfo = people.get(p.personId);
    if (!pInfo) continue;

    const blockers = [...unattributed, ...(terminationByPlayer.get(p.personId) ?? [])];
    if (blockers.length) {
      deferrals.push({ playerId: p.personId, code: ACCEPTED_EXTENSION_TERMINATION_UNSUPPORTED,
        reason: `Retirement deferred: accepted extension termination is unsupported. ${blockers.map(b => b.reason).join('; ')}`,
        contractIds: [...new Set(blockers.map(b => b.contractId))].sort() });
      continue;
    }

    const age = ageOn(pInfo.birthDate, date) ?? fallbackAge(p.yos);
    const ovr = getOvr(p.personId);
    const nextContract = nextContractsByPlayer.get(p.personId);
    const hasGuaranteed = (nextContract?.guaranteedAmount ?? 0) > 0;
    const currentSlot = slotByPlayer.get(p.personId);
    const currentTeamId = currentSlot?.teamId ?? nextContract?.teamId ?? null;
    const played = seasonGamesPlayed.has(p.personId);
    const wentUnsigned = !currentSlot && !played;
    const injurySeverity = injuryByPlayer.get(p.personId) ?? 0;

    const candidate: RetirementCandidate = {
      playerId: p.personId,
      age,
      ovr,
      yos: p.yos,
      hasGuaranteedContractNextSeason: hasGuaranteed,
      guaranteedSalaryNextSeason: nextContract?.guaranteedAmount ?? 0,
      wentUnsigned,
      injurySeverity,
    };

    const rng = new Rng(deriveSeed(seed, 'retirement', endingSeason, p.personId));
    const evaluation = evaluateRetirementCandidate(candidate, rng);

    if (evaluation.retires) {
      noteExtensionMutationInTransaction(save, { date, kind: 'RETIREMENT', sourceId: `${endingSeason}:${p.personId}`, playerIds: [p.personId] });
      // Execute retirement
      save.db
        .update(player)
        .set({ retiredSeason: endingSeason })
        .where(eq(player.personId, p.personId))
        .run();

      save.db
        .update(person)
        .set({ kind: 'RETIRED' })
        .where(eq(person.id, p.personId))
        .run();

      if (currentSlot) {
        save.db.delete(rosterSlot).where(eq(rosterSlot.playerId, p.personId)).run();
      }

      // If under future contract, terminate
      save.db
        .update(contract)
        .set({ terminatedDate: date })
        .where(and(eq(contract.playerId, p.personId), isNull(contract.terminatedDate)))
        .run();

      const name = `${pInfo.firstName} ${pInfo.lastName}`.trim();
      const wasUser = currentTeamId !== null && currentTeamId === userTeamId;
      const isNotable = wasUser || ovr >= 75 || p.yos >= 10;

      retiredSummaries.push({
        playerId: p.personId,
        name,
        teamId: currentTeamId,
        age,
        ovr,
        yos: p.yos,
        retiredSeason: endingSeason,
        wasUserTeam: wasUser,
        isNotable,
        reason: evaluation.reason,
      });

      if (isNotable) {
        save.db
          .insert(inboxMessage)
          .values({
            id: `retire-${endingSeason}-${p.personId}`,
            date,
            category: 'LEAGUE',
            from: 'League Office',
            subject: `${name} announces retirement after ${p.yos} seasons`,
            body: `${name} (age ${age}, ${p.yos} years of service) has officially retired from professional basketball. (${evaluation.reason})`,
            actions: [],
            read: false,
            resolved: false,
          })
          .run();
      }
    }
  }

  scheduleRetiredCoaches(save, retiredSummaries.map(p => p.playerId), endingSeason);
  return {
    season: endingSeason,
    date,
    evaluatedCount: players.length,
    retiredCount: retiredSummaries.length,
    retirements: retiredSummaries,
    deferrals,
  };
}
