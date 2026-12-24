import { injury, playerSeasonStats, rosterSlot, teamSeasonStats, type SaveHandle } from '@nba/schema';
import { and, eq, inArray, lte } from 'drizzle-orm';
import type { PlayerProfile } from '../offseason/market.js';
import { promiseCredibility, promisedRoleScore, reputationOf, type PromiseTerms } from './contractPromises.js';
import { SaveReader } from '../save/readModel.js';

/**
 * Plan 2 step 1: what a player values in a contract besides money (CourtVision model, not a CBA rule).
 * Three priorities (role, contention, security) are weighted from saved evidence only: age, rating, last
 * full-season minutes and injury history. Each offer is scored on the same three axes from the offering team's
 * evidence (projected role by rating rank on its standard roster, latest season win share) and the term.
 * The appeal multiplies the money value of the offer by at most ±APPEAL_SPAN/2. Free-agency and extension
 * previews and responses call the same function with the same inputs; the weights stay server-side and only
 * the strongest considerations are shown as text.
 */
export const PRIORITY_MODEL = 'COURTVISION_PRIORITIES_V1';
export const APPEAL_SPAN = 0.24;
const MIN_GP = 10;

export type Priority = 'ROLE' | 'CONTENTION' | 'SECURITY';
export interface PriorityEvidence { age: number | null; ovr: number; mpg: number | null; injuriesLastTwoSeasons: number }
export interface OfferEvidence { roleRank: number | null; teamWinPct: number | null; years: number }
export type Weights = Record<Priority, number>;
export type Scores = Record<Priority, number>;

/** Pure: priority weights (sum 1) from the player's own evidence. */
export function priorityWeights(e: PriorityEvidence): Weights {
  const age = e.age ?? 27;
  const role = 1 + (age <= 27 ? 1 : 0) + (e.mpg !== null && e.mpg < 20 && e.ovr >= 60 ? 1 : 0);
  const contention = 1 + (age >= 30 ? 1.5 : 0) + (e.ovr >= 75 ? 0.5 : 0);
  const security = 1 + (age >= 31 ? 1 : 0) + Math.min(1, e.injuriesLastTwoSeasons * 0.5) + (e.ovr < 60 ? 0.5 : 0);
  const sum = role + contention + security;
  return { ROLE: role / sum, CONTENTION: contention / sum, SECURITY: security / sum };
}

/** Pure: how an offer meets each priority, 0..1 (0.5 = neutral when the team evidence is missing). */
export function offerScores(o: OfferEvidence): Scores {
  const role = o.roleRank === null ? 0.5 : o.roleRank <= 5 ? 1 : o.roleRank <= 8 ? 0.7 : o.roleRank <= 10 ? 0.4 : 0.15;
  const contention = o.teamWinPct === null ? 0.5 : Math.min(1, Math.max(0, o.teamWinPct));
  const security = Math.min(1, Math.max(0, (o.years - 1) / 4));
  return { ROLE: role, CONTENTION: contention, SECURITY: security };
}

/** Pure: money multiplier and the strongest considerations (no weights or figures in the text). */
export function appealOf(w: Weights, s: Scores): { multiplier: number; considerations: string[] } {
  const parts = (Object.keys(w) as Priority[]).map((k) => ({ k, effect: w[k] * (s[k] - 0.5), weight: w[k], score: s[k] }));
  const multiplier = 1 + APPEAL_SPAN * parts.reduce((a, p) => a + p.effect, 0);
  const text = (p: (typeof parts)[number]) => {
    const good = p.score >= 0.5;
    if (p.k === 'ROLE') return good ? 'He sees a real role for himself here.' : 'He expects limited playing time here.';
    if (p.k === 'CONTENTION') return good ? 'He wants to win, and this team has been winning.' : 'He wants to win, and this team has not been winning.';
    return good ? 'He values the guaranteed years in this offer.' : 'He wants more guaranteed years than this offer gives.';
  };
  const considerations = parts.filter((p) => p.weight >= 0.3 && Math.abs(p.score - 0.5) >= 0.1)
    .sort((a, b) => Math.abs(b.effect) - Math.abs(a.effect) || a.k.localeCompare(b.k)).slice(0, 2).map(text);
  return { multiplier, considerations };
}

/** Per-call cache: team roster ratings and win shares are read once per decision batch. */
export class PriorityReader {
  private readonly reader: SaveReader;
  private readonly teamOvrs = new Map<string, Map<string, number>>();
  private readonly win = new Map<string, number | null>();
  constructor(private readonly save: SaveHandle, private readonly season: number) { this.reader = new SaveReader(save); }

  evidence(profile: PlayerProfile): PriorityEvidence | null {
    if (profile.ovr === null) return null;
    const rows = this.save.db.select({ s: playerSeasonStats.season, gp: playerSeasonStats.gp, sec: playerSeasonStats.secondsDs }).from(playerSeasonStats)
      .where(and(eq(playerSeasonStats.playerId, profile.playerId), eq(playerSeasonStats.seasonType, 'REGULAR_SEASON'), lte(playerSeasonStats.season, this.season))).all();
    const bySeason = new Map<number, { gp: number; sec: number }>();
    for (const r of rows) { const x = bySeason.get(r.s) ?? { gp: 0, sec: 0 }; x.gp += r.gp; x.sec += r.sec; bySeason.set(r.s, x); }
    const latest = [...bySeason].filter(([, x]) => x.gp >= MIN_GP).sort((a, b) => b[0] - a[0])[0];
    // seconds_ds stores tenths of a second.
    const mpg = latest ? latest[1].sec / 10 / 60 / latest[1].gp : null;
    const injuries = this.save.db.select({ d: injury.dateOccurred }).from(injury).where(eq(injury.playerId, profile.playerId)).all()
      .filter((i) => Number(i.d.slice(0, 4)) >= this.season - 1).length;
    return { age: profile.age, ovr: profile.ovr, mpg, injuriesLastTwoSeasons: injuries };
  }

  offer(playerId: string, playerOvr: number, teamId: string, years: number): OfferEvidence {
    let ovrs = this.teamOvrs.get(teamId);
    if (!ovrs) {
      const ids = this.save.db.select({ id: rosterSlot.playerId }).from(rosterSlot).where(and(eq(rosterSlot.teamId, teamId), inArray(rosterSlot.slotType, ['STANDARD']))).all().map((r) => r.id);
      const r = this.reader.ratings(ids);
      ovrs = new Map(ids.filter((id) => r.has(id)).map((id) => [id, r.get(id)!.overall]));
      this.teamOvrs.set(teamId, ovrs);
    }
    const better = [...ovrs].filter(([id, o]) => id !== playerId && o > playerOvr).length;
    if (!this.win.has(teamId)) {
      const t = this.save.db.select({ s: teamSeasonStats.season, gp: teamSeasonStats.gp, w: teamSeasonStats.w }).from(teamSeasonStats)
        .where(and(eq(teamSeasonStats.teamId, teamId), eq(teamSeasonStats.seasonType, 'REGULAR_SEASON'), lte(teamSeasonStats.season, this.season))).all()
        .filter((x) => x.gp >= MIN_GP).sort((a, b) => b.s - a.s)[0];
      this.win.set(teamId, t ? t.w / t.gp : null);
    }
    return { roleRank: ovrs.size ? better + 1 : null, teamWinPct: this.win.get(teamId)!, years };
  }

  /** The full appeal for one offer, with its inputs for receipts. Null when the player has no rated profile. */
  appeal(profile: PlayerProfile, teamId: string, years: number, promise?: PromiseTerms | null) {
    const e = this.evidence(profile);
    if (!e) return null;
    const o = this.offer(profile.playerId, e.ovr, teamId, years);
    const w = priorityWeights(e), s = offerScores(o);
    // A minutes promise lifts the role he expects (plan 2 step 2), discounted by this team's broken-promise record in this save.
    const promised = promisedRoleScore(promise);
    if (promised !== null && promised > s.ROLE) s.ROLE = s.ROLE + (promised - s.ROLE) * promiseCredibility(reputationOf(this.save, teamId));
    return { model: PRIORITY_MODEL, evidence: e, offer: o, scores: s, ...appealOf(w, s), weights: w };
  }
}
