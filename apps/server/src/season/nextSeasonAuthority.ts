import type { SaveHandle } from '@nba/schema';
import { ensureCapProjection, persistCapProjection } from '../offseason/financials.js';
import { offseasonContext, seasonLabel } from '../offseason/options.js';
import { recordEvents, type OffseasonEvent } from '../offseason/store.js';
import { ensureProjectedRookieScale, rookieScaleLabel, seasonFinancials } from '../save/financials.js';

/**
 * Season-complete boundary: inside the same IMMEDIATE transaction that crowns the champion,
 * persist the next season's cap projection and its labelled GAME rookie scale so the pre-draft
 * window, draft rights and readiness reads see them at once. Uses the same idempotent paths,
 * algorithm selection and event ids as the offseason calendar, which stays a fallback and
 * writes nothing further once these exist. Never called from GET/open.
 */
export function persistNextSeasonAuthority(save: SaveHandle): OffseasonEvent[] {
  if (!save.sqlite.inTransaction) throw new Error('Next-season authority persistence requires an existing write transaction.');
  const ctx = offseasonContext(save);
  if (!ctx.seasonComplete) return [];
  const s = ctx.season, next = ctx.nextSeason, d = ctx.date;
  const events: OffseasonEvent[] = [];
  const projection = ensureCapProjection(save, ctx);
  if (projection) {
    events.push({ id: `${s}:CAP_PROJECTION:${next}`, season: s, date: d, kind: 'CAP_PROJECTION',
      summary: `Projected ${seasonLabel(next)} cap $${projection.lf.cap.toLocaleString('en-US')} (growth ${(projection.growth * 100).toFixed(2)}%).` });
  }
  const scale = ensureProjectedRookieScale(save, next);
  if (scale.created) {
    events.push({ id: `${s}:ROOKIE_SCALE_PROJECTION:${next}`, season: s, date: d, kind: 'ROOKIE_SCALE_PROJECTION',
      summary: `Persisted projected GAME rookie scale for ${seasonLabel(next)}: ${rookieScaleLabel(scale.projection!)}; saved cap sources and rounding provenance.` });
  }
  recordEvents(save, events);
  return events;
}

/**
 * Season-start authority (user ruling 2026-11-18, option A): persist the same seeded next-season GAME cap
 * projection while the season is open, so percentage-of-cap extension previews have a saved anchor. Writes no
 * announcement; the season-close boundary above still announces it at its original timing and reuses this row
 * (no second draw). Idempotent: preserves saved figures and skips completed seasons. Called from save creation and
 * every advance (the first advance after rollover, and live mid-season saves). Not inside rollover itself: its
 * readiness verification would demand a next-year rookie scale that only the season close persists. Never called from GET/open.
 */
export function persistSeasonStartAuthority(save: SaveHandle): boolean {
  if (!save.sqlite.inTransaction) throw new Error('Season-start authority persistence requires an existing write transaction.');
  const ctx = offseasonContext(save);
  if (ctx.seasonComplete) return false;
  // Opportunistic: only write when the authority is explicitly sound. A missing/malformed current season, or a
  // malformed saved next-season entry, is left untouched for the season-close validation (CLOSE_BOOKS, rollback)
  // to report; nothing is repaired here and no exception is swallowed.
  const current = seasonFinancials(save, ctx.season), next = seasonFinancials(save, ctx.nextSeason);
  if (!current.ok || (!next.ok && next.reason === 'MALFORMED')) return false;
  return persistCapProjection(save, ctx) !== null;
}
