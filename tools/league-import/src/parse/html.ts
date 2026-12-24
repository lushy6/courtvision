import { parse, type HTMLElement } from 'node-html-parser';

/**
 * Basketball-Reference ships many secondary tables inside HTML comments (rendered client-side).
 * This returns the document with comment wrappers removed so those tables are queryable.
 */
export function parseBbref(html: string): HTMLElement {
  return parse(html.replace(/<!--([\s\S]*?)-->/g, (_, inner: string) => (inner.includes('<table') ? inner : '')));
}

/** `$1,234,567` → 1234567; empty → undefined. */
export function parseMoney(text: string): number | undefined {
  const digits = text.replace(/[^0-9-]/g, '');
  return digits === '' ? undefined : Number(digits);
}

/** "2026-27" → 2026. */
export function parseSeasonLabel(text: string): number | undefined {
  const m = /^(\d{4})-\d{2}$/.exec(text.trim());
  return m ? Number(m[1]) : undefined;
}

/** `/players/t/tatumja01.html` → `tatumja01`. */
export function bbrefIdFromHref(href: string | undefined): string | undefined {
  const m = href ? /\/players\/[a-z]\/([a-z0-9]+)\.html/.exec(href) : null;
  return m?.[1];
}

export function cell(row: HTMLElement, stat: string): HTMLElement | null {
  return row.querySelector(`[data-stat="${stat}"]`);
}
