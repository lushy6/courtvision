/**
 * Timezone-free calendar arithmetic on ISO `YYYY-MM-DD` strings.
 * `Date` is never used: its results depend on the host timezone, which would
 * break save determinism. Algorithms: H. Hinnant, "chrono-compatible low-level date algorithms".
 */

/** ISO calendar date, `YYYY-MM-DD`. Lexicographic order == chronological order. */
export type IsoDate = string;

/** 0 = Sunday … 6 = Saturday. */
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isLeap(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

export function daysInMonth(y: number, m: number): number {
  if (m === 2) return isLeap(y) ? 29 : 28;
  return m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31;
}

function parse(iso: IsoDate): [number, number, number] {
  const m = ISO_RE.exec(iso);
  if (!m) throw new RangeError(`Invalid ISO date: ${iso}`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo)) throw new RangeError(`Invalid ISO date: ${iso}`);
  return [y, mo, d];
}

export function isValidIsoDate(iso: string): boolean {
  try {
    parse(iso);
    return true;
  } catch {
    return false;
  }
}

/** Build an ISO date from parts (month 1–12). Throws on impossible dates. */
export function isoDate(y: number, m: number, d: number): IsoDate {
  const s = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  parse(s);
  return s;
}

/** Days since 1970-01-01. */
export function toDayNumber(iso: IsoDate): number {
  const [y0, m, d] = parse(iso);
  const y = m <= 2 ? y0 - 1 : y0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

export function fromDayNumber(n: number): IsoDate {
  const z = n + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  const y = yoe + era * 400 + (m <= 2 ? 1 : 0);
  return isoDate(y, m, d);
}

export function addDays(iso: IsoDate, n: number): IsoDate {
  return fromDayNumber(toDayNumber(iso) + n);
}

/** `to - from` in days. */
export function diffDays(from: IsoDate, to: IsoDate): number {
  return toDayNumber(to) - toDayNumber(from);
}

export function dayOfWeek(iso: IsoDate): Weekday {
  // 1970-01-01 was a Thursday (4).
  return ((((toDayNumber(iso) + 4) % 7) + 7) % 7) as Weekday;
}

/** First date ≥ `iso` that falls on `weekday`. */
export function weekdayOnOrAfter(iso: IsoDate, weekday: Weekday): IsoDate {
  const delta = (weekday - dayOfWeek(iso) + 7) % 7;
  return addDays(iso, delta);
}

/** The `n`-th (1-based) `weekday` of a month. */
export function nthWeekdayOfMonth(y: number, m: number, weekday: Weekday, n: number): IsoDate {
  return addDays(weekdayOnOrAfter(isoDate(y, m, 1), weekday), 7 * (n - 1));
}

export function minDate(a: IsoDate, b: IsoDate): IsoDate {
  return a <= b ? a : b;
}

export function maxDate(a: IsoDate, b: IsoDate): IsoDate {
  return a >= b ? a : b;
}
