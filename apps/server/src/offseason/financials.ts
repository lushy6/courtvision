import { deriveLeagueFinancials, nextSeasonCap, type LeagueFinancials } from '@nba/cba';
import { deriveSeed, Rng } from '@nba/core';
import { contract, contractYear, inboxMessage, saveMeta, type SaveHandle } from '@nba/schema';
import { and, eq, isNull, ne } from 'drizzle-orm';
import { seasonFinancials, type CapProjection } from '../save/financials.js';
import { seasonLabel, type OffseasonContext } from './options.js';
import { writeOffseasonSettings } from './store.js';

/**
 * Next-season league financials. A published `league_financials` row wins; otherwise the save
 * carries one seeded projection (coordinator decision, 2026-11-02): BRI growth g ~ N(7%, 2.5%)
 * clamped to the CBA's 0–10% smoothing band, drawn once with deriveSeed(saveSeed, 'cap-growth',
 * season) and persisted, so replays and reopened saves never redraw it. D3 copies it at rollover.
 */
export type { CapProjection } from '../save/financials.js';
export interface NextSeasonFinancials {
  lf: LeagueFinancials;
  source: 'LEAGUE' | 'PROJECTED';
  projection: CapProjection | null;
}

export const CAP_GROWTH = { mean: 0.07, sd: 0.025, min: 0, max: 0.1 } as const;

export function savedCapProjection(save: SaveHandle, season: number): CapProjection | null {
  const fin = seasonFinancials(save, season);
  return fin.ok ? fin.projection : null;
}

export function nextSeasonFinancials(save: SaveHandle, season: number): NextSeasonFinancials | null {
  const fin = seasonFinancials(save, season);
  return fin.ok ? { lf: fin.lf, source: fin.projected ? 'PROJECTED' : 'LEAGUE', projection: fin.projection } : null;
}

/**
 * Draws and persists the seeded next-season projection if neither a league row nor a projection exists; writes
 * no announcement. The draw depends only on (saveSeed, next season) and the saved current-season cap, so
 * persisting it at season start yields exactly the figures the season-close path would draw. Call inside a
 * transaction. Returns the projection only when it was created by this call.
 */
export function persistCapProjection(save: SaveHandle, ctx: OffseasonContext): CapProjection | null {
  const next = ctx.nextSeason;
  if (nextSeasonFinancials(save, next)) return null;
  const existing = seasonFinancials(save, next);
  if (!existing.ok && existing.reason === 'MALFORMED') throw new Error(`Malformed ${next} financial projection; restore a verified save.`);
  // Project only from the canonical current-season authority; malformed figures are never a growth base.
  const base = seasonFinancials(save, ctx.season);
  if (!base.ok) throw new Error(`${base.reason === 'MISSING' ? 'No' : 'Malformed'} ${ctx.season} league financials to project from; restore a verified save.`);
  const meta = save.db.select().from(saveMeta).get()!;
  const drawn = new Rng(deriveSeed(meta.saveSeed, 'cap-growth', next)).nextNormal(CAP_GROWTH.mean, CAP_GROWTH.sd);
  const growth = Math.min(CAP_GROWTH.max, Math.max(CAP_GROWTH.min, drawn));
  const cap = nextSeasonCap(base.lf.cap, growth);
  const projection: CapProjection = {
    version: 1, season: next, growth, priorCap: base.lf.cap, date: ctx.date,
    lf: deriveLeagueFinancials(next, cap, { isProjection: true }),
  };
  writeOffseasonSettings(save, (off) => ({ ...off, financials: { ...off.financials, [next]: projection } }));
  return projection;
}

/**
 * Announces the saved next-season projection once (inbox `cap-projection-<next>`), at the caller's timing (season
 * close / offseason calendar). Returns the projection only when this call announced it; a published league row,
 * a missing projection or an earlier announcement return null.
 */
export function announceCapProjection(save: SaveHandle, ctx: OffseasonContext): CapProjection | null {
  const next = ctx.nextSeason;
  const fin = seasonFinancials(save, next);
  if (!fin.ok || fin.source !== 'OFFSEASON_PROJECTION' || !fin.projection) return null;
  if (save.db.select({ id: inboxMessage.id }).from(inboxMessage).where(eq(inboxMessage.id, `cap-projection-${next}`)).get()) return null;
  const projection = fin.projection, growth = projection.growth, cap = projection.lf.cap, current = { cap: projection.priorCap };
  const pct = (growth * 100).toFixed(1);
  save.db.insert(inboxMessage).values({
    id: `cap-projection-${next}`, date: ctx.date, category: 'LEAGUE', from: 'League office',
    subject: `${seasonLabel(next)} salary cap projected at $${(cap / 1e6).toFixed(1)}M`,
    body: `Projected, not published: league revenue growth of ${pct}% puts the ${seasonLabel(next)} salary cap at $${cap.toLocaleString('en-US')} (from $${current.cap.toLocaleString('en-US')}). Tax, aprons, exceptions and minimum salaries follow the CBA ratios. Cap holds and free-agent signings use these projected figures.`,
    actions: [], read: false, resolved: false,
  }).run();
  return projection;
}

/** Persist (if missing) and announce (once): the season-close and offseason-calendar entry point. */
export function ensureCapProjection(save: SaveHandle, ctx: OffseasonContext): CapProjection | null {
  persistCapProjection(save, ctx);
  return announceCapProjection(save, ctx);
}

/** Prior-season league average salary, computed from actual payroll (standard contracts). */
const averageSalaryReads = new WeakMap<SaveHandle['sqlite'], ReturnType<SaveHandle['sqlite']['prepare']>>();
export function averageSalary(save: SaveHandle, season: number): number {
  // O3: integer salaries, so SQLite's SUM equals the former row-by-row JS sum exactly.
  let read = averageSalaryReads.get(save.sqlite);
  if (!read) {
    read = save.sqlite.prepare(`SELECT COALESCE(SUM(cy.base_salary), 0) AS s, COUNT(*) AS n FROM contract_year cy
      JOIN contract c ON c.id = cy.contract_id WHERE cy.season = ? AND c.terminated_date IS NULL AND c.type <> 'TWO_WAY'`);
    averageSalaryReads.set(save.sqlite, read);
  }
  const { s, n } = read.get(season) as { s: number; n: number };
  return n ? Math.round(s / n) : 0;
}
