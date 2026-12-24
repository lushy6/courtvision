import {
  addDays,
  isValidIsoDate,
  isoDate,
  nthWeekdayOfMonth,
  weekdayOnOrAfter,
  type IsoDate,
} from '@nba/core';

/**
 * League calendar state machine (docs/research/02 §5, spec C6).
 *
 * One `LeagueCalendar` per Salary Cap Year: July 1 of `season` through June 30 of `season + 1`
 * (`season` = start year, so 2026 means 2026-27). Phases are a contiguous partition of that year.
 *
 * Day granularity: a date's phase is the phase in force for the bulk of that day. Intraday
 * transitions resolve to the day they open: the deadline day (3 PM ET) still allows trades,
 * and July 6 (moratorium ends at noon) is already FREE_AGENCY_OPEN.
 */

export const CALENDAR_PHASES = [
  'MORATORIUM',
  'FREE_AGENCY_OPEN',
  'OFFSEASON_LATE',
  'TRAINING_CAMP_PRESEASON',
  'REGULAR_SEASON_PRE_DEADLINE',
  'REGULAR_SEASON_POST_DEADLINE',
  'PLAY_IN',
  'PLAYOFFS',
  'POST_FINALS_PRE_DRAFT',
  'DRAFT',
  'PRE_FREE_AGENCY',
] as const;
export type CalendarPhase = (typeof CALENDAR_PHASES)[number];

export const CALENDAR_SUB_EVENTS = [
  'SUMMER_LEAGUE',
  'NBA_CUP_GROUP',
  'NBA_CUP_KNOCKOUT',
  'ALL_STAR',
  'DRAFT_LOTTERY',
  'DRAFT_COMBINE',
] as const;
export type CalendarSubEvent = (typeof CALENDAR_SUB_EVENTS)[number];

export interface CalendarKeyDates {
  capYearStart: IsoDate;
  moratoriumEnd: IsoDate;
  summerLeagueStart: IsoDate;
  summerLeagueEnd: IsoDate;
  qoWithdrawDeadline: IsoDate;
  stretchCutoff: IsoDate;
  trainingCampOpen: IsoDate;
  rookieExtensionDeadline: IsoDate;
  regularSeasonStart: IsoDate;
  rookieOptionDeadline: IsoDate;
  /** Waiver priority uses the previous season's standings before this date. */
  waiverStandingsSwitch: IsoDate;
  cupGroupStart: IsoDate;
  cupGroupEnd: IsoDate;
  cupKnockoutStart: IsoDate;
  cupFinal: IsoDate;
  faTradableDate: IsoDate;
  tenDayStart: IsoDate;
  waiveForGuarantee: IsoDate;
  guaranteeDate: IsoDate;
  dpeApplyDeadline: IsoDate;
  tradeDeadline: IsoDate;
  allStarGame: IsoDate;
  playoffWaiverDeadline: IsoDate;
  twoWayDeadline: IsoDate;
  dpeExpiry: IsoDate;
  regularSeasonEnd: IsoDate;
  playoffsStart: IsoDate;
  draftLottery: IsoDate;
  draftCombineStart: IsoDate;
  draftCombineEnd: IsoDate;
  /** Scheduled latest Finals date; replace with the actual date once the Finals end. */
  finalsEnd: IsoDate;
  optionDeadline: IsoDate;
  qoDeadline: IsoDate;
  draftNight1: IsoDate;
  draftNight2: IsoDate;
  faNegotiationOpen: IsoDate;
  capYearEnd: IsoDate;
}
export type CalendarKeyDate = keyof CalendarKeyDates;

export interface DateRange<T> {
  phase: T;
  start: IsoDate;
  end: IsoDate;
}

export interface LeagueCalendar {
  season: number;
  keyDates: CalendarKeyDates;
  phaseRanges: DateRange<CalendarPhase>[];
  subEvents: DateRange<CalendarSubEvent>[];
}

const TUE = 2;
const WED = 3;
const THU = 4;
const FRI = 5;
const SUN = 0;

/**
 * Rule-generated key dates. The weekday rules reproduce the 2023-24 to 2025-26 schedules;
 * real published dates (or actual event dates such as the Finals end) come in as overrides.
 */
export function generateKeyDates(season: number): CalendarKeyDates {
  const s = season;
  const n = s + 1;
  const opener = weekdayOnOrAfter(isoDate(s, 10, 20), TUE);
  const seasonEnd = weekdayOnOrAfter(addDays(opener, 170), SUN);
  const playoffsStart = addDays(seasonEnd, 6);
  const draft1 = weekdayOnOrAfter(isoDate(n, 6, 22), WED);
  const cupKnockout = weekdayOnOrAfter(isoDate(s, 12, 8), TUE);
  const lottery = nthWeekdayOfMonth(n, 5, SUN, 2);
  return {
    capYearStart: isoDate(s, 7, 1),
    moratoriumEnd: isoDate(s, 7, 6),
    summerLeagueStart: isoDate(s, 7, 10),
    summerLeagueEnd: isoDate(s, 7, 20),
    qoWithdrawDeadline: isoDate(s, 7, 13),
    stretchCutoff: isoDate(s, 8, 31),
    trainingCampOpen: addDays(opener, -21),
    rookieExtensionDeadline: addDays(opener, -1),
    regularSeasonStart: opener,
    rookieOptionDeadline: isoDate(s, 10, 31),
    waiverStandingsSwitch: isoDate(s, 11, 30),
    cupGroupStart: weekdayOnOrAfter(addDays(opener, 10), FRI),
    cupGroupEnd: weekdayOnOrAfter(isoDate(s, 11, 25), FRI),
    cupKnockoutStart: cupKnockout,
    cupFinal: addDays(cupKnockout, 7),
    faTradableDate: isoDate(s, 12, 15),
    tenDayStart: isoDate(n, 1, 5),
    waiveForGuarantee: isoDate(n, 1, 7),
    guaranteeDate: isoDate(n, 1, 10),
    dpeApplyDeadline: isoDate(n, 1, 15),
    tradeDeadline: weekdayOnOrAfter(isoDate(n, 2, 4), THU),
    allStarGame: weekdayOnOrAfter(isoDate(n, 2, 15), SUN),
    playoffWaiverDeadline: isoDate(n, 3, 1),
    twoWayDeadline: isoDate(n, 3, 4),
    dpeExpiry: isoDate(n, 3, 10),
    regularSeasonEnd: seasonEnd,
    playoffsStart,
    draftLottery: lottery,
    draftCombineStart: lottery,
    draftCombineEnd: addDays(lottery, 6),
    finalsEnd: addDays(playoffsStart, 64) < draft1 ? addDays(playoffsStart, 64) : addDays(draft1, -3),
    optionDeadline: isoDate(n, 6, 29),
    qoDeadline: isoDate(n, 6, 29),
    draftNight1: draft1,
    draftNight2: addDays(draft1, 1),
    faNegotiationOpen: isoDate(n, 6, 30),
    capYearEnd: isoDate(n, 6, 30),
  };
}

const calendarMemo = new Map<number, LeagueCalendar>();
const deepFreeze = <T>(v: T): T => { if (v && typeof v === 'object' && !Object.isFrozen(v)) { Object.freeze(v); for (const x of Object.values(v)) deepFreeze(x); } return v; };

/** Built once per season (pure; per-day hooks call this daily). Override calls are built fresh. The result is frozen. */
export function buildLeagueCalendar(season: number, overrides: Partial<CalendarKeyDates> = {}): LeagueCalendar {
  if (Object.keys(overrides).length) return buildLeagueCalendarUncached(season, overrides);
  let cal = calendarMemo.get(season);
  if (!cal) { cal = deepFreeze(buildLeagueCalendarUncached(season, {})); calendarMemo.set(season, cal); }
  return cal;
}

function buildLeagueCalendarUncached(season: number, overrides: Partial<CalendarKeyDates>): LeagueCalendar {
  const k: CalendarKeyDates = { ...generateKeyDates(season), ...overrides };
  for (const [name, d] of Object.entries(k)) {
    if (!isValidIsoDate(d)) throw new RangeError(`Key date ${name} is not a valid ISO date: ${d}`);
    if (d < k.capYearStart || d > k.capYearEnd) {
      throw new RangeError(`Key date ${name} (${d}) is outside cap year ${season}`);
    }
  }

  const offseasonLateStart = isoDate(season, 8, 1);
  // Phase boundaries must be strictly chronological (`≤` where a phase may be empty).
  const chain: [CalendarKeyDate | 'aug1', IsoDate, '<' | '<='][] = [
    ['capYearStart', k.capYearStart, '<'],
    ['moratoriumEnd', k.moratoriumEnd, '<='],
    ['aug1', offseasonLateStart, '<='],
    ['trainingCampOpen', k.trainingCampOpen, '<'],
    ['regularSeasonStart', k.regularSeasonStart, '<='],
    ['tradeDeadline', k.tradeDeadline, '<'],
    ['regularSeasonEnd', k.regularSeasonEnd, '<'],
    ['playoffsStart', k.playoffsStart, '<='],
    ['finalsEnd', k.finalsEnd, '<'],
    ['draftNight1', k.draftNight1, '<='],
    ['draftNight2', k.draftNight2, '<'],
    ['capYearEnd', k.capYearEnd, '<'],
  ];
  for (let i = 1; i < chain.length; i++) {
    const [prevName, prev, op] = chain[i - 1]!;
    const [name, cur] = chain[i]!;
    if (op === '<' ? !(prev < cur) : !(prev <= cur)) {
      throw new RangeError(`Calendar ${season} breaks chronology: ${prevName} (${prev}) must be ${op} ${name} (${cur})`);
    }
  }

  const ranges: DateRange<CalendarPhase>[] = [
    { phase: 'MORATORIUM', start: k.capYearStart, end: addDays(k.moratoriumEnd, -1) },
    { phase: 'FREE_AGENCY_OPEN', start: k.moratoriumEnd, end: addDays(offseasonLateStart, -1) },
    { phase: 'OFFSEASON_LATE', start: offseasonLateStart, end: addDays(k.trainingCampOpen, -1) },
    { phase: 'TRAINING_CAMP_PRESEASON', start: k.trainingCampOpen, end: addDays(k.regularSeasonStart, -1) },
    { phase: 'REGULAR_SEASON_PRE_DEADLINE', start: k.regularSeasonStart, end: k.tradeDeadline },
    { phase: 'REGULAR_SEASON_POST_DEADLINE', start: addDays(k.tradeDeadline, 1), end: k.regularSeasonEnd },
    { phase: 'PLAY_IN', start: addDays(k.regularSeasonEnd, 1), end: addDays(k.playoffsStart, -1) },
    { phase: 'PLAYOFFS', start: k.playoffsStart, end: k.finalsEnd },
    { phase: 'POST_FINALS_PRE_DRAFT', start: addDays(k.finalsEnd, 1), end: addDays(k.draftNight1, -1) },
    { phase: 'DRAFT', start: k.draftNight1, end: k.draftNight2 },
    { phase: 'PRE_FREE_AGENCY', start: addDays(k.draftNight2, 1), end: k.capYearEnd },
  ];
  const phaseRanges = ranges.filter((r) => r.start <= r.end);

  const subEvents: DateRange<CalendarSubEvent>[] = [
    { phase: 'SUMMER_LEAGUE', start: k.summerLeagueStart, end: k.summerLeagueEnd },
    { phase: 'NBA_CUP_GROUP', start: k.cupGroupStart, end: k.cupGroupEnd },
    { phase: 'NBA_CUP_KNOCKOUT', start: k.cupKnockoutStart, end: k.cupFinal },
    { phase: 'ALL_STAR', start: addDays(k.allStarGame, -2), end: k.allStarGame },
    { phase: 'DRAFT_LOTTERY', start: k.draftLottery, end: k.draftLottery },
    { phase: 'DRAFT_COMBINE', start: k.draftCombineStart, end: k.draftCombineEnd },
  ];

  return { season, keyDates: k, phaseRanges, subEvents };
}

export function phaseAt(cal: LeagueCalendar, date: IsoDate): CalendarPhase {
  for (const r of cal.phaseRanges) if (date >= r.start && date <= r.end) return r.phase;
  throw new RangeError(`${date} is outside the ${cal.season} cap year`);
}

export function subEventsAt(cal: LeagueCalendar, date: IsoDate): CalendarSubEvent[] {
  return cal.subEvents.filter((r) => date >= r.start && date <= r.end).map((r) => r.phase);
}

/** The first Play-In games follow one rest day after the regular season. */
export function playInOpeningDate(regularSeasonEnd: IsoDate): IsoDate {
  return addDays(regularSeasonEnd, 2);
}

/** Key dates that fall on `date` — the daily tick's `calendar.fireKeyDates(date)`. */
export function keyDatesOn(cal: LeagueCalendar, date: IsoDate): CalendarKeyDate[] {
  return (Object.keys(cal.keyDates) as CalendarKeyDate[]).filter((name) => cal.keyDates[name] === date);
}

export interface PhaseInfo {
  allowsTrades: boolean;
  /** Max players under contract (standard + camp deals); two-way slots are separate (3). */
  rosterMax: number;
  /** Offseason for cap purposes: cap holds and the incomplete-roster charge count. */
  capHoldsApply: boolean;
  isRegularSeason: boolean;
  isPostseason: boolean;
}

const OFFSEASON_CAP_PHASES: ReadonlySet<CalendarPhase> = new Set([
  'MORATORIUM',
  'FREE_AGENCY_OPEN',
  'OFFSEASON_LATE',
  'TRAINING_CAMP_PRESEASON',
]);
const NO_TRADE_PHASES: ReadonlySet<CalendarPhase> = new Set([
  'MORATORIUM',
  'REGULAR_SEASON_POST_DEADLINE',
  'PLAY_IN',
  'PLAYOFFS',
]);

export function phaseInfo(phase: CalendarPhase): PhaseInfo {
  const offseason = OFFSEASON_CAP_PHASES.has(phase);
  return {
    allowsTrades: !NO_TRADE_PHASES.has(phase),
    rosterMax: offseason ? 21 : 15,
    capHoldsApply: offseason,
    isRegularSeason: phase === 'REGULAR_SEASON_PRE_DEADLINE' || phase === 'REGULAR_SEASON_POST_DEADLINE',
    isPostseason: phase === 'PLAY_IN' || phase === 'PLAYOFFS',
  };
}

/** The calendar-derived inputs of `LeagueTradeContext`. */
export function tradeCalendarFlags(
  cal: LeagueCalendar,
  date: IsoDate,
): { tradeWindowOpen: boolean; offseason: boolean } {
  const info = phaseInfo(phaseAt(cal, date));
  return { tradeWindowOpen: info.allowsTrades, offseason: info.capHoldsApply };
}

export type CalendarAction =
  | 'TRADE'
  | 'SIGN_FREE_AGENT'
  | 'SIGN_MINIMUM'
  | 'SIGN_ROOKIE_SCALE'
  | 'SIGN_TWO_WAY'
  | 'SIGN_TEN_DAY'
  | 'OFFER_SHEET'
  | 'WAIVE'
  | 'EXTEND_VETERAN'
  | 'EXTEND_ROOKIE_SCALE';

/** Calendar-level legality only; cap, roster and player-eligibility rules are checked elsewhere. */
export function isActionAllowed(cal: LeagueCalendar, action: CalendarAction, date: IsoDate): boolean {
  const phase = phaseAt(cal, date);
  const k = cal.keyDates;
  switch (action) {
    case 'TRADE':
      return phaseInfo(phase).allowsTrades;
    case 'SIGN_FREE_AGENT':
    case 'EXTEND_VETERAN':
      return phase !== 'MORATORIUM';
    case 'SIGN_MINIMUM':
    case 'SIGN_ROOKIE_SCALE':
    case 'WAIVE':
      return true;
    case 'SIGN_TWO_WAY':
      return !(date > k.twoWayDeadline && date <= k.finalsEnd);
    case 'SIGN_TEN_DAY':
      return date >= k.tenDayStart && date <= k.regularSeasonEnd;
    case 'OFFER_SHEET':
      return date >= k.moratoriumEnd && date < k.regularSeasonStart;
    case 'EXTEND_ROOKIE_SCALE':
      return date >= k.moratoriumEnd && date <= k.rookieExtensionDeadline;
  }
}
