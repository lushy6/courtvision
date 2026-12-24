import type { Dollars } from '@nba/core';

/** Canonical CBA enums (MASTER_SPEC §5.1, docs/research/02 Data Model). */

export const CONTRACT_TYPES = [
  'STANDARD',
  'ROOKIE_SCALE',
  'MINIMUM',
  'TWO_WAY',
  'TEN_DAY',
  'HARDSHIP_TEN_DAY',
  'EXHIBIT_10',
  'EXHIBIT_9',
  'REST_OF_SEASON',
  'OFFER_SHEET',
  'QUALIFYING_OFFER_ACCEPTED',
  'SIGN_AND_TRADE',
  'DVPE',
  'ROOKIE_EXTENSION',
  'VETERAN_EXTENSION',
] as const;
export type ContractType = (typeof CONTRACT_TYPES)[number];

export const SIGNING_MECHANISMS = [
  'CAP_ROOM',
  'FULL_BIRD',
  'EARLY_BIRD',
  'NON_BIRD',
  'NT_MLE',
  'TP_MLE',
  'ROOM_MLE',
  'BAE',
  'MINIMUM',
  'ROOKIE_EXCEPTION',
  'SECOND_ROUND_EXCEPTION',
  'DPE',
  'TPE',
  'TWO_WAY_SLOT',
  'OFFER_SHEET_MATCH',
] as const;
export type SigningMechanism = (typeof SIGNING_MECHANISMS)[number];

export type OptionType = 'NONE' | 'PLAYER' | 'TEAM' | 'ETO' | 'ROOKIE_TEAM_OPTION';
export type GuaranteeType = 'FULL' | 'PARTIAL' | 'NONE';
export type BirdRightsLevel = 'NONE' | 'NON_BIRD' | 'EARLY_BIRD' | 'FULL_BIRD';
export type HardCapLevel = 'NONE' | 'APRON1' | 'APRON2';

export interface ContractYear {
  /** Season start year (2026 = 2026-27). */
  season: number;
  baseSalary: Dollars;
  guarantee: { type: GuaranteeType; amount: Dollars };
  option: OptionType;
  likelyBonus: Dollars;
  unlikelyBonus: Dollars;
  /**
   * 1-year veteran minimum: the team's cap/tax hit is the 2-YOS minimum and the
   * league reimburses the rest (docs/research/02 §3.6).
   */
  reimbursedCapHit?: Dollars;
}

export interface Contract {
  id: string;
  playerId: string;
  teamId: string;
  type: ContractType;
  mechanism: SigningMechanism;
  /** Ordered, consecutive seasons. */
  years: readonly ContractYear[];
  tradeKickerPct?: number;
}

export interface Violation {
  code: string;
  detail: string;
}
