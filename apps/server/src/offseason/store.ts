import type { OfferSheetProposal } from './offerSheets.js';
import type { QoPlayerResponse } from './qoAcceptance.js';
import { type SaveHandle } from '@nba/schema';
import type { CapProjection } from './financials.js';
import type { FaOffer } from './freeAgency.js';
import type { OptionLedgerEntry } from './options.js';
import type { QoAmountOffer, QoLedgerEntry } from './qualifyingOffers.js';
import type { RolloverResult } from './rollover.js';
import type { HistoricalOptionOutcome } from './historicalOptions.js';
import type { SeasonCloseBooks } from './seasonCloseBooks.js';
import type { LastRegularSeasonGameBooks } from './lastRegularSeasonGameBooks.js';
import type { SeasonTaxAssessment } from './seasonTaxAssessment.js';
import type { SeasonFrozenPicksAssessment } from './frozenPicks.js';
import type { ProjectedGameRookieScale } from '@nba/cba';
import { savedSettings, updateSettingsNamespace } from '../save/settingsMemo.js';
import { mergedColdNamespace } from '../save/coldSettings.js';

/**
 * The `settings.offseason` namespace. Writers always re-read save_meta and spread every other
 * settings key through unchanged; nothing here replaces the whole settings document.
 */
export interface OffseasonEvent {
  qualifyingOffer?: QoAmountOffer;
  id: string;
  season: number;
  date: string;
  kind: string;
  entityId?: string;
  summary: string;
}
export interface OffseasonSettings {
  version?: 1;
  optionDecisions?: Record<string, OptionLedgerEntry>;
  historicalOptionOutcomes?: Record<string, HistoricalOptionOutcome>;
  financials?: Record<string, CapProjection>;
  rookieScaleProjections?: Record<string, ProjectedGameRookieScale>;
  rollovers?: Record<string, RolloverResult>;
  seasonCloseBooks?: Record<string, SeasonCloseBooks>;
  lastRegularSeasonGameBooks?: Record<string, Record<string, LastRegularSeasonGameBooks>>;
  /** Written once with the closing books; the only source of saved tax (repeater) history. */
  seasonTaxAssessments?: Record<string, SeasonTaxAssessment>;
  frozenPickAssessments?: Record<string, SeasonFrozenPicksAssessment>;
  /** Keyed by stable per-season event id, e.g. `2026:EXPIRE:smithjo01`. */
  events?: Record<string, OffseasonEvent>;
  offers?: Record<string, FaOffer>;
  /** Players whose tendered restricted rights remain held pending player acceptance; offer sheets/matching are unavailable. */
  qoHeld?: Record<string, string[]>;
  /**
   * Closed (rejected or void) CPU offers are pruned from `offers` into this compact record, keyed
   * `${season}:${teamId}:${playerId}`, so the settings document stays small. User offers and every
   * accepted offer are kept in full.
   */
  cpuAttempts?: Record<string, { n: number; lastDate: string; lastSalary: number; lastStatus: 'REJECTED' | 'VOID' }>;
  /** Qualifying-offer tenders, keyed `${nextSeason}:${playerId}`. */
  qualifyingOffers?: Record<string, QoLedgerEntry>;
  qoPlayerResponses?: Record<string, QoPlayerResponse>;
  /** Unsigned offer-sheet proposals by id; signed sheets live in the `offer_sheet` table. */
  offerSheetProposals?: Record<string, OfferSheetProposal>;
  /** Last calendar day on which CPU offer sheets were drawn; a day is never evaluated twice. */
  cpuOfferSheetLastDate?: string;
  [k: string]: unknown;
}

/** Reads go through the parsed-settings memo (`save/settingsMemo.ts`, Item 10): frozen, never mutate. */
export function offseasonSettings(save: SaveHandle): OffseasonSettings {
  return (mergedColdNamespace(save, 'offseason', savedSettings(save).offseason) ?? {}) as OffseasonSettings;
}

export function writeOffseasonSettings(save: SaveHandle, fn: (off: OffseasonSettings) => OffseasonSettings, events: readonly OffseasonEvent[] = []): void {
  updateSettingsNamespace(save, 'offseason', value => {
    const updated = fn((value ?? {}) as OffseasonSettings);
    return { ...updated, ...(events.length ? { events: { ...updated.events, ...Object.fromEntries(events.map(e => [e.id, e])) } } : {}), version: 1 };
  });
}

export function hasEvent(save: SaveHandle, id: string): boolean {
  return offseasonSettings(save).events?.[id] !== undefined;
}

export function recordEvents(save: SaveHandle, events: OffseasonEvent[]): void {
  if (!events.length) return;
  writeOffseasonSettings(save, (off) => ({ ...off, events: { ...off.events, ...Object.fromEntries(events.map((e) => [e.id, e])) } }));
}
