import { deriveSeed, Rng } from '@nba/core';
import { coach, inboxMessage, person, saveMeta, staff, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { readNamespace, writeNamespace } from '../save/namespaceStore.js';
import { readAdjustments } from './adjustments/state.js';
import { REAL_COACH_BIRTH_YEAR } from './realCoachRatings.js';

/**
 * Coach development: once per offseason (at rollover, before the new season starts) every coach's four base ratings
 * move toward his hidden potential (coaching ecosystem profile). Young coaches grow fastest (≤40), then 41–50 and 51–56 slower;
 * 57–59 hold; 60+ slowly decline (10-offseason check: head-coach mean 82.9→83.9, no inflation). Winning, playoff wins and in-season adjustments that held speed growth up;
 * coaches without a team grow at half pace. Deterministic per save, season and coach; one receipt per season.
 * Complements COACH-4 perks (progression.ts), which stay the XP/skill-point layer.
 */
export const COACH_DEVELOPMENT_RULES = {
  maxGainPerRating: 4,
  /** Share of the gap to potential closed per year, by age band. */
  growth: [{ maxAge: 40, rate: 0.1 }, { maxAge: 50, rate: 0.06 }, { maxAge: 56, rate: 0.03 }, { maxAge: 59, rate: 0 }] as const,
  declineAge: 60,
  multiplier: { min: 0.4, max: 1.8, perWinPct: 1.5, perPlayoffWin: 0.03, perKeptAdjustment: 0.05, unemployed: 0.5 },
} as const;

type Key = 'tacticalOffense' | 'tacticalDefense' | 'playerDevelopment' | 'manManagement';
const KEYS: readonly Key[] = ['tacticalOffense', 'tacticalDefense', 'playerDevelopment', 'manManagement'];
const LABEL: Readonly<Record<Key, string>> = { tacticalOffense: 'Offense', tacticalDefense: 'Defense', playerDevelopment: 'Development', manManagement: 'Management' };

export interface CoachDevelopmentEntry { staffId: string; teamId: string | null; age: number; before: Record<Key, number>; after: Record<Key, number>; multiplier: number }
export interface CoachDevelopmentDoc { version: 1; birthYears: Record<string, number>; seasons: Record<string, CoachDevelopmentEntry[]> }

export function readCoachDevelopment(save: SaveHandle): CoachDevelopmentDoc {
  const raw = readNamespace(save, 'coachDevelopment') as CoachDevelopmentDoc | undefined;
  return raw?.version === 1 ? raw : { version: 1, birthYears: {}, seasons: {} };
}

/** Real coaches use their known birth year; anyone else gets a stable generated one (ages 34–62 in 2026). */
function birthYear(doc: CoachDevelopmentDoc, staffId: string, fullName: string, saveSeed: number): number {
  return doc.birthYears[staffId] ?? REAL_COACH_BIRTH_YEAR[fullName] ?? 2026 - new Rng(deriveSeed(saveSeed, 'coach-age-v1', staffId)).nextInt(34, 62);
}

function potentials(save: SaveHandle): Record<string, number> {
  const eco = save.db.select({ s: saveMeta.settings }).from(saveMeta).get()?.s.coachingEcosystem as { profiles?: Record<string, { potential?: number }> } | undefined;
  return Object.fromEntries(Object.entries(eco?.profiles ?? {}).map(([id, p]) => [id, p.potential ?? 0]));
}

function teamRecords(save: SaveHandle, season: number): Map<string, { winPct: number; playoffWins: number }> {
  const rows = save.sqlite.prepare("SELECT team_id AS t, season_type AS k, w, l FROM team_season_stats WHERE season = ?").all(season) as { t: string; k: string; w: number; l: number }[];
  const out = new Map<string, { winPct: number; playoffWins: number }>();
  for (const r of rows) {
    const cur = out.get(r.t) ?? { winPct: 0.5, playoffWins: 0 };
    if (r.k === 'REGULAR_SEASON' && r.w + r.l > 0) cur.winPct = r.w / (r.w + r.l);
    if (r.k === 'PLAYOFFS') cur.playoffWins = r.w;
    out.set(r.t, cur);
  }
  return out;
}

const growthRate = (age: number) => COACH_DEVELOPMENT_RULES.growth.find(g => age <= g.maxAge)?.rate ?? 0;

/** Develop every coach for the season that just ended. Idempotent: a season already recorded is a no-op. */
export function developCoaches(save: SaveHandle, finishedSeason: number): CoachDevelopmentEntry[] {
  const doc = readCoachDevelopment(save);
  if (doc.seasons[String(finishedSeason)]) return [];
  const meta = save.db.select({ seed: saveMeta.saveSeed, user: saveMeta.userTeamId, date: saveMeta.currentDate }).from(saveMeta).get()!;
  const R = COACH_DEVELOPMENT_RULES, M = R.multiplier;
  const pot = potentials(save), records = teamRecords(save, finishedSeason);
  const log = readAdjustments(save, finishedSeason).log;
  const kept = new Map<string, number>();
  for (const e of log) if (e.kind === 'APPLY' || e.kind === 'FLIP') kept.set(e.teamId, (kept.get(e.teamId) ?? 0) + 1);
  for (const e of log) if (e.kind === 'REVERT' && e.trigger === 'NOT_WORKING') kept.set(e.teamId, (kept.get(e.teamId) ?? 0) - 1);

  const rows = save.db.select({ c: coach, teamId: staff.teamId, f: person.firstName, l: person.lastName }).from(coach)
    .innerJoin(staff, eq(staff.id, coach.staffId)).innerJoin(person, eq(person.id, staff.personId)).all()
    .sort((a, b) => a.c.staffId.localeCompare(b.c.staffId));
  const birthYears = { ...doc.birthYears }, entries: CoachDevelopmentEntry[] = [];
  for (const row of rows) {
    const id = row.c.staffId;
    birthYears[id] = birthYear(doc, id, `${row.f} ${row.l}`, meta.seed);
    const age = finishedSeason - birthYears[id]!;
    const rec = row.teamId ? records.get(row.teamId) : undefined;
    const multiplier = !row.teamId ? M.unemployed : Math.max(M.min, Math.min(M.max,
      1 + ((rec?.winPct ?? 0.5) - 0.5) * M.perWinPct + (rec?.playoffWins ?? 0) * M.perPlayoffWin + Math.max(0, kept.get(row.teamId) ?? 0) * M.perKeptAdjustment));
    const rng = new Rng(deriveSeed(meta.seed, 'coach-development-v1', finishedSeason, id));
    const before = Object.fromEntries(KEYS.map(k => [k, row.c[k]])) as Record<Key, number>;
    const after = { ...before };
    const ceiling = Math.max(pot[id] ?? 0, ...KEYS.map(k => before[k]));
    for (const k of KEYS) {
      if (age >= R.declineAge) {
        after[k] = Math.max(40, before[k] - rng.nextInt(0, k === 'manManagement' ? 1 : 2));
      } else {
        const noise = (rng.nextInt(0, 10) - 5) / 10, rate = growthRate(age);
        const gain = rate > 0 ? (ceiling - before[k]) * rate * multiplier + noise : 0;
        after[k] = Math.min(ceiling, before[k] + Math.max(0, Math.min(R.maxGainPerRating, Math.round(gain))));
      }
    }
    if (KEYS.some(k => after[k] !== before[k])) save.db.update(coach).set(after).where(eq(coach.staffId, id)).run();
    entries.push({ staffId: id, teamId: row.teamId, age, before, after, multiplier: Math.round(multiplier * 100) / 100 });
  }
  writeNamespace(save, 'coachDevelopment', { version: 1, birthYears, seasons: { ...doc.seasons, [String(finishedSeason)]: entries } } satisfies CoachDevelopmentDoc);

  const mine = entries.find(e => e.teamId && e.teamId === meta.user && rows.find(r => r.c.staffId === e.staffId));
  if (mine) {
    const changes = KEYS.filter(k => mine.after[k] !== mine.before[k]).map(k => `${LABEL[k]} ${mine.before[k]} → ${mine.after[k]}`);
    const id = `coach-development:${finishedSeason}:${mine.staffId}`;
    if (!save.db.select({ id: inboxMessage.id }).from(inboxMessage).where(eq(inboxMessage.id, id)).get())
      save.db.insert(inboxMessage).values({ id, date: meta.date, category: 'STAFF', from: 'Head Coach', fromPersonId: null,
        subject: changes.length ? 'Your head coach developed this offseason' : 'Your head coach held steady this offseason',
        body: changes.length ? `${changes.join(', ')}. Age ${mine.age}.` : `No rating changes this offseason (age ${mine.age}).`, actions: [], read: false, resolved: true }).run();
  }
  return entries;
}
