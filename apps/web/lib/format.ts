export const money = (value: number): string => {
  const abs = Math.abs(value);
  const sign = value < 0 ? '−' : '';
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}K`;
  return `${sign}$${abs.toLocaleString('en-US')}`;
};

export const dollars = (value: number) => value.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
export const rating = (value: number) => Math.max(1, Math.min(20, Math.round(value / 5)));
export const season = (year: number) => `${year}–${String(year + 1).slice(-2)}`;
export const height = (inches: number) => `${Math.floor(inches / 12)}′ ${inches % 12}″`;
export const label = (value: string) => value.replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('_', ' ').toLowerCase().replace(/\b\w/g, (v) => v.toUpperCase()).replace(/\bPnr\b/g, 'PnR').replace(/\b(Nba|Cba|Gm|Mvp|Ovr|Pot)\b/g, v => v.toUpperCase());

const statuses: Record<string, { text: string; tone: string }> = {
  UNDER_CAP: { text: 'Under cap', tone: 'positive' },
  OVER_CAP_BELOW_TAX: { text: 'Over cap / below tax', tone: 'neutral' },
  TAXPAYER_BELOW_APRON1: { text: 'Taxpayer / below apron 1', tone: 'warning' },
  BETWEEN_APRONS: { text: 'Between aprons', tone: 'warning' },
  ABOVE_APRON2: { text: 'Above apron 2', tone: 'danger' },
};
export const capStatus = (value: string) => statuses[value] ?? { text: label(value), tone: 'neutral' };

/** Readable enum tokens inside server explanations, without changing the underlying command. */
export const displayText = (value: string) => value.replace(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g, token => token === 'USER_RULING' ? 'Manual pick ruling' : label(token));
