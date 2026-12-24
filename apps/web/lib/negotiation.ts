/**
 * Shared negotiation-editor helpers (free agency + extensions). Pure and display-only: every legality, cap and
 * willingness decision stays on the server preview; these only shape the terms the editor sends.
 */
export const SALARY_STEP = 250_000;
export const RAISE_STEP_BP = 50;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** One ◀ ▶ step of a first-year salary: snaps to the $0.25M grid, then moves one step within [min, max]. */
export function stepSalary(value: number, dir: 1 | -1, min: number, max: number): number {
  // On the grid: move one step. Off the grid (typed exact amount): snap to the next grid point in that direction.
  const onGrid = value % SALARY_STEP === 0;
  const next = onGrid ? value + dir * SALARY_STEP : (dir > 0 ? Math.ceil(value / SALARY_STEP) : Math.floor(value / SALARY_STEP)) * SALARY_STEP;
  return clamp(next, min, max);
}

/** Exact salary typing: "12.5" / "12.5M" means millions, "12,500,000" or "$12500000" means dollars. Null if unreadable. */
export function parseSalaryInput(text: string): number | null {
  const t = text.trim().replace(/[$,\s]/g, '').toUpperCase();
  const m = /^(\d+(?:\.\d+)?)(M)?$/.exec(t);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const dollars = m[2] || n < 1000 ? Math.round(n * 1e6) : Math.round(n);
  return Number.isSafeInteger(dollars) && dollars > 0 ? dollars : null;
}

/** Raises are a percentage of the FIRST-year salary (CBA convention, not compounded), floored to whole dollars. */
export function raiseSchedule(first: number, years: number, raiseBp: number): number[] {
  return Array.from({ length: years }, (_, i) => Math.floor(first + first * raiseBp * i / 10000));
}

/** Arrow keys on a stepper control: left/down = -1, right/up = +1, anything else = 0 (never on the text input). */
export function stepperDirection(key: string): -1 | 0 | 1 {
  return key === 'ArrowLeft' || key === 'ArrowDown' ? -1 : key === 'ArrowRight' || key === 'ArrowUp' ? 1 : 0;
}

/**
 * Request sequencing: each preview takes a generation; a response renders only if no newer request or edit
 * happened since. Edits, refreshes and clock/version changes call invalidate().
 */
export function createSequencer() {
  let generation = 0;
  return { next: () => ++generation, isCurrent: (g: number) => g === generation, invalidate: () => { generation++; } };
}

export type InterestBand = 'NOT_INTERESTED' | 'UNLIKELY' | 'POSSIBLE' | 'LIKELY' | 'VERY_LIKELY';
export const INTEREST_LABEL: Record<InterestBand, string> = {
  NOT_INTERESTED: 'Not interested', UNLIKELY: 'Unlikely', POSSIBLE: 'Possible', LIKELY: 'Likely', VERY_LIKELY: 'Very likely',
};
export const INTEREST_ORDER: InterestBand[] = ['NOT_INTERESTED', 'UNLIKELY', 'POSSIBLE', 'LIKELY', 'VERY_LIKELY'];

export interface FinanceLine { key: string; label: string; amount: number }
/** Threshold lines the payroll crosses going from `before` to `after` (upward or downward). */
export interface LineCrossing { line: FinanceLine; direction: 'OVER' | 'UNDER' }
export function crossedLines(lines: readonly FinanceLine[], before: number, after: number): LineCrossing[] {
  const out: LineCrossing[] = [];
  for (const line of lines) {
    if (before <= line.amount && after > line.amount) out.push({ line, direction: 'OVER' });
    else if (before > line.amount && after <= line.amount) out.push({ line, direction: 'UNDER' });
  }
  return out;
}
