import { and, desc, eq, inArray, isNull, lt, or } from 'drizzle-orm';
import {
  agency, agencyRelationEvent, agent, contract, extensionOffer, game, player, promise, prospect, season, trade, tradeAsset, type SaveHandle,
} from '@nba/schema';
import { savedMetaRow } from '../save/settingsMemo.js';

/**
 * P11-1 agency leverage (GAME conventions, labelled):
 * - Five fictional major agencies plus independent agents. Agency names are invented; client assignment is a
 *   seeded hash of (save seed, person), not real-world representation data.
 * - The relationship between an agency and the user's franchise is the clamped (−100..100) sum of receipts
 *   from recorded evidence: a broken promise to a client −20, trading a client signed in the last 180 days to
 *   a rebuilding team (< .400) −25, a client rejecting the franchise's extension offer −15.
 * - Below −30 the agency retaliates (see `agencyLeverage`).
 * CPU franchises get no receipts: their promises/extensions are not user decisions.
 */

export const AGENCIES = [
  { id: 'AGENCY_APEX', name: 'Apex Sports Group', reputation: 92, size: 22, styleBias: 'POWER_BROKER' },
  { id: 'AGENCY_CROWN', name: 'Crown Talent', reputation: 85, size: 18, styleBias: 'LEVERAGE_MAXIMIZER' },
  { id: 'AGENCY_MERIDIAN', name: 'Meridian Athletes', reputation: 78, size: 14, styleBias: 'AGGRESSIVE' },
  { id: 'AGENCY_NORTHSTAR', name: 'Northstar Representation', reputation: 72, size: 11, styleBias: 'LOYAL_RELATIONSHIP' },
  { id: 'AGENCY_SUMMIT', name: 'Summit Partners', reputation: 65, size: 8, styleBias: 'FAMILY_MANAGER' },
] as const;
/** Share of clients with independent agents (the remainder of the size weights, out of 100). */
const INDEPENDENT_AGENTS = 6;
const AGENTS_PER_AGENCY = 3;

export const AGENCY_RULES = {
  BROKEN_PROMISE: -20,
  TRADED_NEW_SIGNING_TO_REBUILDER: -25,
  EXTENSION_REJECTED: -15,
  newSigningDays: 180,
  rebuilderPct: 0.4,
  retaliationBelow: -30,
} as const;

const fnv = (s: string) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
};

/** Deterministic agent for a person: agency by size weight (independent for the rest), then one of its agents. */
export function agentIdFor(saveSeed: number, personId: string): string {
  const roll = fnv(`${saveSeed}:agency:${personId}`) % 100;
  const pick = fnv(`${saveSeed}:agent:${personId}`);
  let acc = 0;
  for (const a of AGENCIES) {
    acc += a.size;
    if (roll < acc) return `${a.id}-${(pick % AGENTS_PER_AGENCY) + 1}`;
  }
  return `AGENT_INDEPENDENT-${(pick % INDEPENDENT_AGENTS) + 1}`;
}

const STYLES = ['AGGRESSIVE', 'LOYAL_RELATIONSHIP', 'LEVERAGE_MAXIMIZER', 'POWER_BROKER', 'PASSIVE', 'FAMILY_MANAGER'] as const;

/** Idempotent: seeds the agencies/agents once and assigns every unrepresented player and prospect. */
export function ensureAgencies(save: SaveHandle): number {
  const seed = savedMetaRow(save).saveSeed;
  if (!save.db.select({ id: agency.id }).from(agency).where(eq(agency.id, AGENCIES[0].id)).get()) {
    for (const a of AGENCIES) {
      save.db.insert(agency).values({ id: a.id, name: a.name, reputation: a.reputation, size: a.size, styleBias: a.styleBias }).onConflictDoNothing().run();
      for (let n = 1; n <= AGENTS_PER_AGENCY; n++) {
        const h = fnv(`${seed}:${a.id}:${n}`);
        save.db.insert(agent).values({ id: `${a.id}-${n}`, agencyId: a.id, name: `${a.name} agent ${n}`, style: n === 1 ? a.styleBias : STYLES[h % STYLES.length]!,
          negotiation: 50 + (h % 45), mediaReach: 40 + ((h >> 8) % 55), patience: 30 + ((h >> 16) % 60) }).onConflictDoNothing().run();
      }
    }
    for (let n = 1; n <= INDEPENDENT_AGENTS; n++) {
      const h = fnv(`${seed}:independent:${n}`);
      save.db.insert(agent).values({ id: `AGENT_INDEPENDENT-${n}`, agencyId: null, name: `Independent agent ${n}`, style: STYLES[h % STYLES.length]!,
        negotiation: 35 + (h % 40), mediaReach: 20 + ((h >> 8) % 40), patience: 30 + ((h >> 16) % 60) }).onConflictDoNothing().run();
    }
  }
  let assigned = 0;
  for (const p of save.db.select({ id: player.personId }).from(player).where(isNull(player.agentId)).all()) {
    save.db.update(player).set({ agentId: agentIdFor(seed, p.id) }).where(eq(player.personId, p.id)).run();
    assigned++;
  }
  for (const p of save.db.select({ id: prospect.personId }).from(prospect).where(isNull(prospect.agentId)).all()) {
    save.db.update(prospect).set({ agentId: agentIdFor(seed, p.id) }).where(eq(prospect.personId, p.id)).run();
    assigned++;
  }
  return assigned;
}

/** Agency of a player or prospect (saved assignment, else the deterministic one), or null when independent. */
export function agencyOf(save: SaveHandle, personId: string): string | null {
  const saved = save.db.select({ a: player.agentId }).from(player).where(eq(player.personId, personId)).get()?.a
    ?? save.db.select({ a: prospect.agentId }).from(prospect).where(eq(prospect.personId, personId)).get()?.a
    ?? agentIdFor(savedMetaRow(save).saveSeed, personId);
  const m = /^(AGENCY_[A-Z]+)-\d+$/.exec(saved);
  return m ? m[1]! : null;
}

function winPctBefore(save: SaveHandle, teamId: string, s: number, date: string): number | null {
  const rows = (yr: number, before?: string) => save.db.select({ h: game.homeTeamId, hs: game.homeScore, as: game.awayScore }).from(game)
    .where(and(eq(game.season, yr), eq(game.status, 'FINAL'), eq(game.seasonType, 'REGULAR_SEASON'),
      or(eq(game.homeTeamId, teamId), eq(game.awayTeamId, teamId)), ...(before ? [lt(game.date, before)] : []))).all();
  const pct = (gs: ReturnType<typeof rows>) => gs.filter((g) => (g.h === teamId) === ((g.hs ?? 0) > (g.as ?? 0))).length / gs.length;
  const now = rows(s, date);
  if (now.length >= 10) return pct(now);
  const prior = rows(s - 1);
  return prior.length >= 41 ? pct(prior) : null;
}

type Receipt = typeof agencyRelationEvent.$inferInsert;

/** Idempotent evidence scan for the user's franchise. Safe to call every day; returns new receipts. */
export function recordAgencyFriction(save: SaveHandle, date: string): number {
  const meta = savedMetaRow(save);
  const user = meta.userTeamId;
  if (!user) return 0;
  ensureAgencies(save);
  const s = save.db.select({ s: season.season }).from(season).orderBy(desc(season.season)).get()?.s ?? Number(date.slice(0, 4));
  const out: Receipt[] = [];
  const push = (personId: string, kind: string, sourceId: string, delta: number, when: string, yr = s) => {
    const a = agencyOf(save, personId);
    if (a) out.push({ id: `${kind}:${sourceId}`, agencyId: a, teamId: user, season: yr, date: when, kind, sourceId, playerId: personId, delta });
  };
  for (const p of save.db.select().from(promise).where(and(eq(promise.teamId, user), eq(promise.status, 'BROKEN'))).all()) {
    push(p.playerId, 'BROKEN_PROMISE', p.id, AGENCY_RULES.BROKEN_PROMISE, p.resolvedDate ?? p.madeDate);
  }
  for (const o of save.db.select({ id: extensionOffer.id, p: extensionOffer.playerId, d: extensionOffer.respondOn }).from(extensionOffer)
    .where(and(eq(extensionOffer.teamId, user), eq(extensionOffer.status, 'REJECTED'))).all()) {
    push(o.p, 'EXTENSION_REJECTED', o.id, AGENCY_RULES.EXTENSION_REJECTED, o.d);
  }
  const trades = save.db.select({ id: trade.id, date: trade.date, season: trade.season }).from(trade).where(eq(trade.status, 'EXECUTED')).all();
  if (trades.length) {
    const legs = save.db.select().from(tradeAsset).where(and(inArray(tradeAsset.tradeId, trades.map((t) => t.id)), eq(tradeAsset.assetType, 'PLAYER'), eq(tradeAsset.fromTeamId, user))).all();
    for (const leg of legs) {
      const t = trades.find((x) => x.id === leg.tradeId)!;
      if (!leg.refId) continue;
      const signed = save.db.select({ d: contract.signedDate, m: contract.mechanism }).from(contract)
        .where(and(eq(contract.playerId, leg.refId), eq(contract.teamId, user))).orderBy(desc(contract.signedDate)).get();
      if (!signed || ['ROOKIE_EXCEPTION', 'SECOND_ROUND_EXCEPTION', 'TWO_WAY_SLOT'].includes(signed.m) || signed.d > t.date) continue;
      const days = (Date.parse(t.date) - Date.parse(signed.d)) / 86_400_000;
      if (days > AGENCY_RULES.newSigningDays) continue;
      const pct = winPctBefore(save, leg.toTeamId, t.season, t.date);
      if (pct === null || pct >= AGENCY_RULES.rebuilderPct) continue;
      push(leg.refId, 'TRADED_NEW_SIGNING_TO_REBUILDER', `${t.id}:${leg.refId}`, AGENCY_RULES.TRADED_NEW_SIGNING_TO_REBUILDER, t.date, t.season);
    }
  }
  let added = 0;
  for (const r of out) added += save.db.insert(agencyRelationEvent).values(r).onConflictDoNothing().run().changes;
  return added;
}

/** Clamped −100..100 relationship between an agency and a franchise from its receipts. */
export function relationshipScore(save: SaveHandle, agencyId: string, teamId: string): number {
  const sum = save.db.select({ d: agencyRelationEvent.delta }).from(agencyRelationEvent)
    .where(and(eq(agencyRelationEvent.agencyId, agencyId), eq(agencyRelationEvent.teamId, teamId))).all().reduce((n, r) => n + r.d, 0);
  return Math.max(-100, Math.min(100, sum));
}

export interface AgencyLeverage {
  agencyId: string | null;
  score: number;
  retaliating: boolean;
  /** Free-agency salary premium demanded from this franchise (0 when not retaliating), seeded 8–12% per client. */
  salaryPremium: number;
  demandsFinalYearPlayerOption: boolean;
  tradeKickerPct: number;
  boycottsMedical: boolean;
}

/** What a client of a soured agency demands from (or refuses) this franchise. */
export function agencyLeverage(save: SaveHandle, personId: string, teamId: string): AgencyLeverage {
  const a = agencyOf(save, personId);
  const score = a ? relationshipScore(save, a, teamId) : 0;
  const retaliating = a !== null && score < AGENCY_RULES.retaliationBelow;
  const seed = savedMetaRow(save).saveSeed;
  return {
    agencyId: a, score, retaliating,
    salaryPremium: retaliating ? 0.08 + (fnv(`${seed}:premium:${personId}:${teamId}`) % 401) / 10_000 : 0,
    demandsFinalYearPlayerOption: retaliating,
    tradeKickerPct: retaliating ? 0.15 : 0,
    boycottsMedical: retaliating,
  };
}

export interface AgencyRelationsDto {
  teamId: string | null;
  note: string;
  agencies: { id: string; name: string; reputation: number; clients: number; score: number; retaliating: boolean;
    receipts: { date: string; kind: string; playerId: string | null; delta: number }[] }[];
}

/** Read-only view of the user's agency relationships (no assignment or receipts are written). */
export function agencyRelationsView(save: SaveHandle): AgencyRelationsDto {
  const { userTeamId: user, saveSeed } = savedMetaRow(save);
  const clients = new Map<string, number>();
  // Unassigned players (before the first weekly/offseason tick) count by their deterministic agent.
  for (const p of save.db.select({ id: player.personId, a: player.agentId }).from(player).where(isNull(player.retiredSeason)).all()) {
    const m = /^(AGENCY_[A-Z]+)-\d+$/.exec(p.a ?? agentIdFor(saveSeed, p.id));
    if (m) clients.set(m[1]!, (clients.get(m[1]!) ?? 0) + 1);
  }
  const receipts = user ? save.db.select().from(agencyRelationEvent).where(eq(agencyRelationEvent.teamId, user)).orderBy(desc(agencyRelationEvent.date)).all() : [];
  return {
    teamId: user,
    note: 'Agencies and their client assignments are generated for each save. The relationship is the sum of recorded receipts (broken promise −20, trading a client signed in the last 180 days to a sub-.400 team −25, a rejected extension offer −15); below −30 that agency\'s clients ask your franchise for an 8–12% salary premium, a final-year player option and a 15% trade kicker, and skip your pre-draft medical exams.',
    agencies: AGENCIES.map((a) => {
      const mine = receipts.filter((r) => r.agencyId === a.id);
      const score = Math.max(-100, Math.min(100, mine.reduce((n, r) => n + r.delta, 0)));
      return { id: a.id, name: a.name, reputation: a.reputation, clients: clients.get(a.id) ?? 0, score, retaliating: score < AGENCY_RULES.retaliationBelow,
        receipts: mine.map((r) => ({ date: r.date, kind: r.kind, playerId: r.playerId, delta: r.delta })) };
    }),
  };
}
