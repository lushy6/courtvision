import type { LeagueDto, SeasonTaxDto } from '@nba/server/api';
import { money } from './format';

export type Financials = LeagueDto['financials'];
export type PayrollThresholds = Pick<Financials, 'cap' | 'tax' | 'apron1' | 'apron2'>;
export type Tone = 'sage' | 'steel' | 'ochre' | 'clay' | 'brick';

export const STANDARD_MAX = 15;
export const TWO_WAY_MAX = 3;

/**
 * Full class strings per tone. Tailwind only emits classes it finds verbatim in source,
 * so these must never be assembled from fragments like `bg-${tone}-400`.
 */
export const TONE = {
  sage: { text: 'text-sage', fill: 'bg-sage', pill: 'border-sage/40 text-sage bg-sage/10', svg: '#8fa98f' },
  steel: { text: 'text-steel', fill: 'bg-steel', pill: 'border-steel/35 text-steel bg-steel/10', svg: '#9aa1ab' },
  ochre: { text: 'text-ochre', fill: 'bg-ochre', pill: 'border-ochre/45 text-ochre bg-ochre/10', svg: '#c2a46b' },
  clay: { text: 'text-clay', fill: 'bg-clay', pill: 'border-clay/45 text-clay bg-clay/10', svg: '#c08a63' },
  brick: { text: 'text-brick', fill: 'bg-brick', pill: 'border-brick/50 text-brick bg-brick/10', svg: '#b9776b' },
} as const satisfies Record<Tone, { text: string; fill: string; pill: string; svg: string }>;

const STATUS: Record<string, { text: string; tone: Tone }> = {
  UNDER_CAP: { text: 'Under cap', tone: 'sage' },
  OVER_CAP_BELOW_TAX: { text: 'Over cap / below tax', tone: 'steel' },
  TAXPAYER_BELOW_APRON1: { text: 'Taxpayer / below apron 1', tone: 'ochre' },
  BETWEEN_APRONS: { text: 'Between aprons', tone: 'clay' },
  ABOVE_APRON2: { text: 'Above 2nd apron', tone: 'brick' },
};
export const capStatusInfo = (status: string) => STATUS[status] ?? { text: status, tone: 'steel' as Tone };

const seasonTaxStatuses = {
  NONE: { text: 'Under the tax line', tone: 'sage' },
  TAX: { text: 'Above the tax line', tone: 'ochre' },
  FIRST_APRON: { text: 'Above the First Apron', tone: 'clay' },
  SECOND_APRON: { text: 'Above the Second Apron', tone: 'brick' },
} as const;

export const seasonTaxStatusInfo = (status: SeasonTaxDto['teams'][number]['apronStatus']) =>
  status ? seasonTaxStatuses[status] : { text: 'Not recorded', tone: 'steel' as const };

/** Thermometer fill: sage while under the tax line, then ochre → clay → brick per apron. */
export function payrollTone(payroll: number, f: PayrollThresholds): Tone {
  if (payroll < f.tax) return 'sage';
  if (payroll < f.apron1) return 'ochre';
  if (payroll < f.apron2) return 'clay';
  return 'brick';
}

/** Five-band classification used by the distribution chart and its legend (cap line included). */
export function bandTone(payroll: number, f: Financials): Tone {
  return payroll < f.cap ? 'sage' : payroll < f.tax ? 'steel' : payroll < f.apron1 ? 'ochre' : payroll < f.apron2 ? 'clay' : 'brick';
}

export type Threshold = { key: 'cap' | 'tax' | 'apron1' | 'apron2'; label: string; short: string; value: number; tone: Tone };
export const thresholds = (f: Financials): Threshold[] => [
  { key: 'cap', label: 'Salary Cap', short: 'Cap', value: f.cap, tone: 'sage' },
  { key: 'tax', label: 'Luxury Tax', short: 'Tax', value: f.tax, tone: 'ochre' },
  { key: 'apron1', label: 'First Apron', short: 'A1', value: f.apron1, tone: 'clay' },
  { key: 'apron2', label: 'Second Apron', short: 'A2', value: f.apron2, tone: 'brick' },
];

/** Signed distance to a line, phrased for a GM: "$1.7M below tax" / "+$33.8M over cap". */
export function delta(payroll: number, t: Threshold): { text: string; tone: Tone } {
  const d = payroll - t.value;
  const name = t.key === 'cap' ? 'cap' : t.key === 'tax' ? 'tax' : t.key === 'apron1' ? '1st apron' : '2nd apron';
  if (d <= 0) return { text: `${money(-d)} below ${name}`, tone: 'sage' };
  return { text: `+${money(d)} over ${name}`, tone: t.key === 'cap' ? 'ochre' : 'brick' };
}

/**
 * One shared payroll axis for every thermometer, rail card and the distribution chart,
 * so a bar's length means the same thing everywhere on the screen.
 */
export type CapScale = { lo: number; hi: number; pct: (v: number) => number };
export function capScale(payrolls: number[], f: PayrollThresholds): CapScale {
  const step = 10_000_000;
  const lo = Math.floor(Math.min(f.cap * 0.85, ...payrolls) / step) * step;
  const hi = Math.ceil(Math.max(f.apron2 * 1.04, ...payrolls) / step) * step;
  return { lo, hi, pct: (v) => Math.max(0, Math.min(100, ((v - lo) / (hi - lo)) * 100)) };
}
