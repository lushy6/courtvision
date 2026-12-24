import { describe, expect, it } from 'vitest';
import * as cba from '@nba/cba';
import * as S from './enums.js';

/** Strict type equality (both directions assignable, no `any` leakage). */
type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Extends<A, B> = [A] extends [B] ? true : false;

// Type-level guards against drift between @nba/schema and @nba/cba (checked by tsc).
const typeChecks = {
  contractType: true satisfies Equals<S.ContractType, cba.ContractType>,
  signingMechanism: true satisfies Equals<S.SigningMechanism, cba.SigningMechanism>,
  optionType: true satisfies Equals<S.OptionType, cba.OptionType>,
  guaranteeType: true satisfies Equals<S.GuaranteeType, cba.GuaranteeType>,
  birdRightsLevel: true satisfies Equals<S.BirdRightsLevel, cba.BirdRightsLevel>,
  hardCapLevel: true satisfies Equals<S.HardCapLevel, cba.HardCapLevel>,
  teamCapStatus: true satisfies Equals<S.TeamCapStatus, cba.TeamCapStatus>,
  apronStatus: true satisfies Equals<S.ApronStatus, cba.ApronStatus>,
  /** Signing violations live in ViolationCode too, so cba's trade codes are a subset. */
  tradeViolationSubset: true satisfies Extends<cba.TradeViolationCode, S.ViolationCode>,
  /** cba's signing-exception subset must be valid ExceptionType values. */
  signingExceptionSubset: true satisfies Extends<cba.SigningExceptionType, S.ExceptionType>,
  /** cba hold situations (INCOMPLETE_ROSTER not modelled there yet) must be valid CapHoldKind values. */
  capHoldKindSubset: true satisfies Extends<cba.CapHoldSituation['kind'], S.CapHoldKind>,
  pickProtectionKindSubset: true satisfies Extends<cba.PickProtection['kind'], S.PickProtectionKind>,
  tradeAssetTypeSubset: true satisfies Extends<cba.TradeAsset['kind'], S.TradeAssetType>,
  calendarPhase: true satisfies Equals<S.CalendarPhase, cba.CalendarPhase>,
  calendarSubEventSubset: true satisfies Extends<cba.CalendarSubEvent, S.CalendarSubEvent>,
  signingViolationSubset: true satisfies Extends<cba.SigningViolationCode, S.ViolationCode>,
  pickFallbackSubset: true satisfies Extends<cba.PickFallback['kind'], S.PickFallback>,};

describe('enums', () => {
  it('type-level checks against @nba/cba compile', () => {
    expect(Object.values(typeChecks).every(Boolean)).toBe(true);
  });

  it('runtime arrays shared with @nba/cba are identical (same order)', () => {
    expect(S.CONTRACT_TYPES).toEqual(cba.CONTRACT_TYPES);
    expect(S.SIGNING_MECHANISMS).toEqual(cba.SIGNING_MECHANISMS);
    expect(S.TEAM_CAP_STATUSES).toEqual(cba.TEAM_CAP_STATUSES);
    expect(S.APRON_STATUSES).toEqual(cba.APRON_STATUSES);
    expect(S.CALENDAR_PHASES).toEqual(cba.CALENDAR_PHASES);
  });

  it('waiver/stretch violation codes are registered', () => {
    for (const code of ['STRETCH_LIMIT', 'NO_ABSORPTION_MECHANISM', 'HARD_CAP_EXCEEDED', 'ROSTER_OVER_MAX', 'TWO_WAY_SLOTS_FULL']) {
      expect(S.VIOLATION_CODES).toContain(code);
    }
  });

  it.each(Object.entries(S.ENUMS))('%s has no duplicate values', (_name, values) => {
    expect(values.length).toBeGreaterThan(0);
    expect(new Set(values).size).toBe(values.length);
  });

  it('every exported *_S enum array is registered in ENUMS', () => {
    const registered = new Set<readonly string[]>(Object.values(S.ENUMS));
    const arrays = Object.entries(S).filter(
      ([k, v]) => /^[A-Z][A-Z0-9_]*$/.test(k) && Array.isArray(v) && k !== 'ENUMS',
    );
    expect(arrays.length).toBeGreaterThan(50);
    for (const [k, v] of arrays) expect(registered.has(v as readonly string[]), k).toBe(true);
  });

  it('spec §5.1 sizes', () => {
    expect(S.ARCHETYPES).toHaveLength(16);
    expect(S.OFFENSIVE_SYSTEMS).toHaveLength(10);
    expect(S.DEFENSE_BASES).toHaveLength(7);
    expect(S.PNR_COVERAGES).toHaveLength(7);
    expect(S.AWARD_TYPES).toHaveLength(22); // +ECF_MVP, WCF_MVP (series MVPs, 2026-11-16)
    expect(S.STAFF_ROLES).toContain('GM');
    expect(S.STAFF_ROLES).toHaveLength(16);
    expect(S.DATA_QUALITIES).toEqual(['REAL', 'DERIVED', 'GENERATED']);
  });

  it('every attribute key has an age-curve group', () => {
    expect(Object.keys(S.ATTRIBUTE_GROUP_OF).sort()).toEqual([...S.ATTRIBUTE_KEYS].sort());
  });
});
