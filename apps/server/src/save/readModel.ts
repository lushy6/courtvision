import { getCoachProfile } from '../coaching/coachService.js';
import type { Statement } from 'better-sqlite3';
import { recordedJerseyNumber } from '../history/leagueHistoryBaseline.js';
import { normalizeSchool } from './playerCollege.js';
import {
  availableSigningExceptions,
  capHit,
  capSummary,
  luxuryTax,
  teamSalary,
  type Contract,
  type DeadMoneyEntry,
  type DraftPick,
  type LeagueFinancials,
  type PickFallback,
  type PickProtection,
} from '@nba/cba';
import { rowsToPick } from './picks.js';
import { ExtensionCommitmentError, overlayAcceptedExtensionYears } from './extensionCommitments.js';
import {
  bigBoard,
  contract,
  contractYear,
  injury,
  deadMoney,
  draftPick,
  leagueCalendar,
  leagueFinancials,
  person,
  pickProtection,
  player,
  playerAttributes,
  playerPhysical,
  prospect,
  rosterSlot,
  saveMeta,
  season,
  team,
  type SaveHandle,
} from '@nba/schema';
import { asc, desc, eq, inArray, isNull, and, sql } from 'drizzle-orm';

/** Above this many ids `ratings` scans the whole attribute table instead (bound-parameter headroom). */
const RATINGS_NARROW_MAX_IDS = 500;
type Rating = { overall: number; potential: number };
interface RatingsRead {
  attributes: Statement;
  offsets: Statement;
}
const ratingsReads = new WeakMap<SaveHandle['sqlite'], Map<number, RatingsRead>>();
const ratingsMemos = new WeakMap<SaveHandle['sqlite'], { key: string; values: Map<string, Map<string, Rating>> }>();
const ratingsProbes = new WeakMap<SaveHandle['sqlite'], Statement>();
function ratingsKey(save: SaveHandle): string {
  let probe = ratingsProbes.get(save.sqlite);
  if (!probe) {
    probe = save.sqlite.prepare("SELECT total_changes() || ':' || data_version FROM pragma_data_version()").pluck();
    ratingsProbes.set(save.sqlite, probe);
  }
  return probe.get() as string;
}
function ratingsRead(save: SaveHandle, count: number): RatingsRead {
  let reads = ratingsReads.get(save.sqlite);
  if (!reads) { reads = new Map(); ratingsReads.set(save.sqlite, reads); }
  let read = reads.get(count);
  if (!read) {
    const placeholders = Array(count).fill('?').join(',');
    read = {
      attributes: save.sqlite.prepare(`SELECT player_id AS playerId,attr_key AS attrKey,current,potential FROM player_attributes${count ? ` WHERE player_id IN (${placeholders}) ORDER BY rowid` : ''}`),
      offsets: save.sqlite.prepare(`SELECT person_id AS id,overall_offset AS offset FROM player${count ? ` WHERE person_id IN (${placeholders})` : ''}`),
    };
    reads.set(count, read);
  }
  return read;
}
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';
import { CATEGORY_KEYS, categoryRating, overallRating, type Attributes } from '@nba/engine';
import { projectCareer, type AttrValues } from '@nba/dev';
import { recentGames, seasonStats } from '../season/views.js';
import { seasonFinancials } from './financials.js';
import { worldService } from '../world/service.js';
import { nextSeasonEvent } from '../season/nextEvent.js';
import { readNamespace, writeNamespace } from './namespaceStore.js';
import { savedMetaRowIfAny } from './settingsMemo.js';

function prepareBooks(save: SaveHandle) {
  // Only the scalar fields consumed below; historical JSON/provenance is not part of cap math.
  const columns = {
    c: { id: contract.id, playerId: contract.playerId, teamId: contract.teamId, type: contract.type,
      mechanism: contract.mechanism, tradeKickerPct: contract.tradeKickerPct,
      terminatedDate: contract.terminatedDate, offerSheetArenasAveraging: contract.offerSheetArenasAveraging },
    y: { contractId: contractYear.contractId, season: contractYear.season, baseSalary: contractYear.baseSalary,
      guaranteeType: contractYear.guaranteeType, guaranteeAmount: contractYear.guaranteeAmount,
      optionType: contractYear.optionType, optionExercised: contractYear.optionExercised,
      likelyBonus: contractYear.likelyBonus, unlikelyBonus: contractYear.unlikelyBonus,
      isReimbursedMin: contractYear.isReimbursedMin, capHit: contractYear.capHit },
  };
  const query = () => save.db.select(columns).from(contract)
    .innerJoin(contractYear, eq(contractYear.contractId, contract.id));
  return {
    team: query().where(eq(contract.teamId, sql.placeholder('teamId')))
      .orderBy(asc(contract.id), asc(contractYear.season)).prepare(),
    all: query().orderBy(asc(contract.id), asc(contractYear.season)).prepare(),
    dead: save.db.select({ season: deadMoney.season, amount: deadMoney.amount, stretched: deadMoney.isStretched,
      playerId: deadMoney.playerId, firstName: person.firstName, lastName: person.lastName })
      .from(deadMoney).innerJoin(person, eq(person.id, deadMoney.playerId))
      .where(eq(deadMoney.teamId, sql.placeholder('teamId'))).orderBy(asc(deadMoney.season)).prepare(),
    season: save.db.select().from(season).orderBy(desc(season.season)).limit(1).prepare(),
  };
}
const bookReads = new WeakMap<SaveHandle['sqlite'], ReturnType<typeof prepareBooks>>();
function books(save: SaveHandle) {
  let read = bookReads.get(save.sqlite);
  if (!read) { read = prepareBooks(save); bookReads.set(save.sqlite, read); }
  return read;
}
type BookRow = ReturnType<ReturnType<typeof prepareBooks>['all']['all']>[number];

/** Default rotation minutes by OVR rank on the team (0 = best player). */
const ROTATION_MPG = [34, 33, 31, 30, 28, 24, 21, 18, 14, 10, 6, 4, 3];
const clampOverall = (value: number) => Math.max(0, Math.min(99, Math.round(value)));
import type {
  CapSheetDto,
  DevelopmentDto,
  ContractYearDto,
  LeagueDto,
  PlayerDto,
  RosterPlayerDto,
  TeamPicksDto,
  TeamRosterDto,
  TeamSummaryDto,
} from '../api/types.js';

/**
 * Read model over a save: rebuilds `@nba/cba` objects from the tables so every cap figure comes
 * from the same rules engine the simulation uses (nothing derived is stored twice).
 */

const round1000 = (n: number) => Math.round(n / 1000) * 1000;
/** Cap year (season start year) a date falls in: July 1 opens the next cap year. */
const capYearOf = (date: string) => { const y = Number(date.slice(0, 4)); return date >= `${y}-07-01` ? y : y - 1; };
type FinRow = typeof leagueFinancials.$inferSelect;

/** Inverse of the seeder's financials mapping; stretch cap and max salaries follow deriveLeagueFinancials. */
export function financialsFromRow(r: FinRow): LeagueFinancials {
  const rates = (a: number[]) => [a[0]!, a[1]!, a[2]!, a[3]!] as const;
  const pct = (k: string, d: number) => r.maxPct[k] ?? d;
  return {
    season: r.season,
    cap: r.cap,
    floor: r.floor,
    tax: r.tax,
    apron1: r.apron1,
    apron2: r.apron2,
    ntMLE: r.ntMle,
    tpMLE: r.tpMle,
    roomMLE: r.roomMle,
    bae: r.bae,
    taxBracketSize: r.taxBracketSize,
    taxRatesStandard: rates(r.taxRates.standard),
    taxRatesRepeater: rates(r.taxRates.repeater),
    tradeBufferLow: r.tradeBufferLow,
    tradeBreakHigh: r.tradeBreakHigh,
    tradeCushion: r.tradeCushion,
    roomCushion: r.roomCushion,
    cashLimit: r.cashLimit,
    stretchCap: round1000(r.stretchCapPct * r.cap),
    maxSalary: {
      yos0to6: Math.round(pct('25', 0.25) * r.cap),
      yos7to9: Math.round(pct('30', 0.3) * r.cap),
      yos10plus: Math.round(pct('35', 0.35) * r.cap),
    },
    minSalaryByYOS: r.minSalaryByYos,
    twoWaySalary: r.twoWaySalary,
    isProjection: r.isProjection,
  };
}

/** Whole years between two ISO dates (birthday-exact, no Date objects). */
export function ageOn(birthDate: string | null, on: string): number | null {
  if (!birthDate) return null;
  const [by, bm, bd] = birthDate.split('-').map(Number) as [number, number, number];
  const [y, m, d] = on.split('-').map(Number) as [number, number, number];
  return y - by - (m < bm || (m === bm && d < bd) ? 1 : 0);
}

/**
 * A1 GAME fallback (coordinator ruling 2026-11-08; not a CBA or data rule). Rating progression needs an age.
 * For a player whose birth date is unknown it uses the median age, on `on`, of the save's players with the same
 * years of service and a known birth date (the lower median, a whole number). If no one shares his YOS it uses
 * the nearest YOS that has data (the lower one on a tie), and with no data at all `20 + YOS`. Deterministic for
 * a given save state. Every other consumer of age keeps treating an unknown age as unknown.
 */
export function progressionAgeFallback(rows: readonly { yos: number; birthDate: string | null }[], on: string): (yos: number) => number {
  const byYos = new Map<number, number[]>();
  for (const r of rows) {
    const age = ageOn(r.birthDate, on);
    if (age !== null) (byYos.get(r.yos) ?? byYos.set(r.yos, []).get(r.yos)!).push(age);
  }
  const medians = new Map([...byYos].map(([yos, ages]) => [yos, [...ages].sort((a, b) => a - b)[Math.floor((ages.length - 1) / 2)]!]));
  const known = [...medians.keys()].sort((a, b) => a - b);
  return (yos: number) => {
    if (medians.has(yos)) return medians.get(yos)!;
    if (!known.length) return 20 + yos;
    const nearest = known.reduce((best, k) => (Math.abs(k - yos) < Math.abs(best - yos) ? k : best), known[0]!);
    return medians.get(nearest)!;
  };
}

function protectionText(p: PickProtection): string {
  switch (p.kind) {
    case 'TOP_N':
      return `top-${p.n}`;
    case 'LOTTERY':
      return 'lottery';
    case 'RANGE':
      return `${p.min}–${p.max}`;
  }
}

function fallbackText(fb: PickFallback | undefined, year: number): string {
  if (!fb || fb.kind === 'EXTINGUISH') return 'otherwise extinguished';
  if (fb.kind === 'CONVERT_TO_SECONDS') return `otherwise ${fb.draftYears.join(' & ')} 2nd${fb.draftYears.length > 1 ? 's' : ''}`;
  if (!fb.protection) return `otherwise ${year + 1} unprotected`;
  return `otherwise ${year + 1} (${protectionText(fb.protection)} protected), ${fallbackText(fb.then, year + 1)}`;
}

/** "Top-8 protected; otherwise 2028 (top-8 protected), otherwise 2029 & 2030 2nds". */
export function describeProtection(p: DraftPick): string | null {
  if (!p.protection) return null;
  const head = protectionText(p.protection);
  return `${head[0]!.toUpperCase()}${head.slice(1)} protected; ${fallbackText(p.ifProtected, p.draftYear)}`;
}

const fullName = (p: { firstName: string; lastName: string }) => (p.lastName ? `${p.firstName} ${p.lastName}` : p.firstName);

type OpeningRatings = { season: number; overall: Record<string, number> };

export class SaveReader {
  constructor(private readonly h: SaveHandle) {}

  private get db() {
    return this.h.db;
  }

  meta() {
    const m = savedMetaRowIfAny(this.h);
    if (!m) throw new Error('Save has no save_meta row');
    const s = books(this.h).season.get()!;
    return { ...m, season: s.season, phase: s.phase };
  }

  financials(s: number): LeagueFinancials {
    const fin = seasonFinancials(this.h, s);
    if (!fin.ok) throw new Error(`${fin.reason} persisted financial authority for ${s}`);
    return fin.lf;
  }

  league(): LeagueDto {
    const m = this.meta();
    const lf = this.financials(m.season);
    const cal = this.db.select().from(leagueCalendar).where(eq(leagueCalendar.season, m.season)).get();
    const keyDates: Record<string, string> = {};
    for (const [k, v] of Object.entries(cal?.keyDates ?? {})) keyDates[k] = Array.isArray(v) ? v.join(',') : v;
    return {
      saveName: m.name,
      currentDate: m.currentDate,
      season: m.season,
      phase: m.phase,
      userTeamId: m.userTeamId,
      financials: {
        cap: lf.cap,
        floor: lf.floor,
        tax: lf.tax,
        apron1: lf.apron1,
        apron2: lf.apron2,
        ntMle: lf.ntMLE,
        tpMle: lf.tpMLE,
        roomMle: lf.roomMLE,
        bae: lf.bae,
        minSalaryByYos: [...lf.minSalaryByYOS],
        twoWaySalary: lf.twoWaySalary,
      },
      keyDates,
      nextEvent: nextSeasonEvent(m.season, m.currentDate),
    };
  }

  /** All contracts on a team's books, rebuilt as cba Contracts. A declined option year is kept in the save but is no longer part of the deal. */
  teamContracts(teamId: string): Contract[] {
    return this.contractsFromRows(teamId, books(this.h).team.all({ teamId }));
  }

  private contractsFromRows(teamId: string, rows: BookRow[]): Contract[] {
    const ended = new Map<string, number>();
    for (const { y } of rows) if (y.optionExercised === false) ended.set(y.contractId, Math.min(ended.get(y.contractId) ?? Infinity, y.season));
    // A terminated (waived) deal is carried by its dead money from the cap year of termination on
    // (same rule as the captured season books); earlier seasons stay on the books as history.
    for (const { c } of rows) if (c.terminatedDate) ended.set(c.id, Math.min(ended.get(c.id) ?? Infinity, capYearOf(c.terminatedDate)));
    const byId = new Map<string, Contract & { years: Contract['years'][number][] }>();
    for (const { c, y } of rows) {
      if (y.season >= (ended.get(c.id) ?? Infinity)) continue;
      let k = byId.get(c.id);
      if (!k) {
        k = { id: c.id, playerId: c.playerId, teamId: c.teamId, type: c.type, mechanism: c.mechanism, years: [] };
        if (c.tradeKickerPct !== null) k.tradeKickerPct = c.tradeKickerPct;
        byId.set(c.id, k);
      }
      const year: Contract['years'][number] = {
        season: y.season,
        baseSalary: y.baseSalary,
        guarantee: { type: y.guaranteeType, amount: y.guaranteeAmount },
        option: y.optionType,
        likelyBonus: y.likelyBonus,
        unlikelyBonus: y.unlikelyBonus,
      };
      // Reimbursed minimums and Arenas-averaged offer sheets (Art. XI 5(d)) book the persisted cap hit.
      if (y.isReimbursedMin || c.offerSheetArenasAveraging) year.reimbursedCapHit = y.capHit;
      k.years.push(year);
    }
    const overlay = overlayAcceptedExtensionYears(this.h, [...byId.values()], { mode: 'FORECAST', teamId });
    if (overlay.blockers.length) throw new ExtensionCommitmentError(overlay.blockers);
    return overlay.contracts;
  }

  /** Readiness metadata is separate from the provisional numeric forecast books. */
  extensionCommitmentStatus(teamId: string) {
    // Status remains available when a numeric reader fails closed on invalid authority.
    const overlay = overlayAcceptedExtensionYears(this.h, [], { mode: 'FORECAST', teamId });
    return { pending: overlay.pending, blockers: overlay.blockers.filter(b => b.code !== 'EXTENSION_BASE_CONTRACT_REQUIRED') };
  }

  teamDeadMoney(teamId: string): (DeadMoneyEntry & { playerId: string; name: string })[] {
    return books(this.h).dead.all({ teamId })
      .map(d => ({ season: d.season, amount: d.amount, stretched: d.stretched, playerId: d.playerId, name: fullName(d) }));
  }

  teamSalaryFor(teamId: string, s: number, lf: LeagueFinancials): number {
    return teamSalary({ contracts: this.teamContracts(teamId), capHolds: [], deadMoney: this.teamDeadMoney(teamId) }, s, lf, {
      offseason: false,
    });
  }

  teams(): TeamSummaryDto[] {
    const { season: s } = this.meta();
    const lf = this.financials(s);
    const slots = this.db.select().from(rosterSlot).all();
    const contracts = new Map<string, BookRow[]>();
    for (const row of books(this.h).all.all()) {
      const rows = contracts.get(row.c.teamId) ?? [];
      rows.push(row);
      contracts.set(row.c.teamId, rows);
    }
    return this.db
      .select()
      .from(team)
      .orderBy(asc(team.city))
      .all()
      .map((t) => {
        const mine = slots.filter((r) => r.teamId === t.id);
        const payroll = teamSalary({ contracts: this.contractsFromRows(t.id, contracts.get(t.id) ?? []),
          capHolds: [], deadMoney: this.teamDeadMoney(t.id) }, s, lf, { offseason: false });
        return {
          id: t.id,
          city: t.city,
          name: t.name,
          conference: t.conference,
          division: t.division,
          payroll,
          capStatus: capSummary(payroll, lf).status,
          rosterCount: mine.filter((r) => r.slotType === 'STANDARD').length,
          twoWayCount: mine.filter((r) => r.slotType === 'TWO_WAY').length,
        };
      });
  }

  team(teamId: string): TeamSummaryDto | undefined {
    const summary = this.teams().find((t) => t.id === teamId);
    return summary ? { ...summary, headCoach: getCoachProfile(this.h, teamId) } : undefined;
  }

  roster(teamId: string): TeamRosterDto | undefined {
    const summary = this.team(teamId);
    if (!summary) return undefined;
    const { season: s, currentDate } = this.meta();
    const contracts = new Map(this.teamContracts(teamId).map((c) => [c.playerId, c]));
    const rows = this.db
      .select({ slot: rosterSlot, pl: player, pe: person, ph: playerPhysical })
      .from(rosterSlot)
      .innerJoin(player, eq(player.personId, rosterSlot.playerId))
      .innerJoin(person, eq(person.id, rosterSlot.playerId))
      .innerJoin(playerPhysical, eq(playerPhysical.playerId, rosterSlot.playerId))
      .where(eq(rosterSlot.teamId, teamId))
      .all();
    const ratings = this.displayRatings(rows.map((r) => r.pl.personId));
    const savedOpening = readNamespace(this.h, 'seasonOpeningRatings') as OpeningRatings | undefined;
    const opening = savedOpening?.season === s ? savedOpening.overall : undefined;
    const useImport = !opening && this.db.select({ year: season.season }).from(season).orderBy(asc(season.season)).get()?.year === s;
    const stats = seasonStats(this.h, rows.map((r) => r.pl.personId));
    const injuries = this.openInjuries(rows.map((r) => r.pl.personId));
    const players: RosterPlayerDto[] = rows.map(({ slot, pl, pe, ph }) => {
      const c = contracts.get(pl.personId);
      const rating = ratings.get(pl.personId);
      const overall = rating?.overall ?? null;
      const startingOverall = opening?.[pl.personId] ?? (useImport && pl.sourceOverall !== null ? clampOverall(pl.sourceOverall) : null);
      return {
        id: pl.personId,
        name: fullName(pe),
        positions: pl.positions,
        age: ageOn(pe.birthDate, currentDate),
        heightIn: ph.heightIn,
        weightLb: ph.weightLb,
        yos: pl.yos,
        jersey: pl.jerseyNumber,
        jerseyDisplay: recordedJerseyNumber(this.h, teamId, pl.personId),
        archetype: pl.archetypePrimary,
        archetypeSecondary: pl.archetypeSecondary,
        injuryStatus: pl.injuryStatus,
        injuryReturn: injuries.get(pl.personId)?.expectedReturn ?? null,
        slotType: slot.slotType,
        overall,
        overallChange: typeof rating?.potential === 'number' && overall !== null && typeof startingOverall === 'number' ? overall - startingOverall : null,
        potential: rating?.potential ?? null,
        capHit: c ? capHit(c, s) : 0,
        yearsLeft: c ? c.years.filter((y) => y.season >= s).length : 0,
        contractType: c?.type ?? null,
        contractMechanism: c?.mechanism ?? null,
        stats: stats.get(pl.personId) ?? null,
      };
    });
    players.sort((a, b) => (b.capHit - a.capHit) || a.name.localeCompare(b.name));
    return { team: summary, players };
  }

  /** Called inside save creation and rollover, after opening ratings are finalized. */
  captureOpeningRatings(year: number): void {
    const hidden = new Set(this.db.select({ id: prospect.personId }).from(prospect).all().map((p) => p.id));
    const overall = Object.fromEntries([...this.ratings()].filter(([id]) => !hidden.has(id)).map(([id, rating]) => [id, rating.overall]));
    writeNamespace(this.h, 'seasonOpeningRatings', { season: year, overall } satisfies OpeningRatings);
  }

  /** OVR (0–99) from current and potential attributes; players without ratings are absent. */
  ratings(ids?: readonly string[]): Map<string, { overall: number; potential: number }> {
    const want = ids ? new Set(ids) : undefined;
    if(want?.size===0)return new Map();
    // Never publish transaction-local results: rollback does not advance total_changes().
    const key = ratingsKey(this.h);
    let memo = ratingsMemos.get(this.h.sqlite);
    if (memo?.key !== key) { memo = { key, values: new Map() }; ratingsMemos.set(this.h.sqlite, memo); }
    const selection = JSON.stringify(want ? [...want].sort() : null);
    const hit = !this.h.sqlite.inTransaction && memo.values.get(selection);
    if (hit) return new Map([...hit].map(([id, rating]) => [id, { ...rating }]));
    const cur = new Map<string, Record<string, number>>();
    const pot = new Map<string, Record<string, number>>();
    // A short id list reads only its own rows (Item 10 perf: per-player callers in the offseason loops
    // used to scan the whole attribute table each call). `rowid` order keeps the full scan's row order,
    // so the returned map iterates exactly as before.
    const narrow = want !== undefined && want.size <= RATINGS_NARROW_MAX_IDS;
    // Hot demand/acceptance reads need four scalars, not provenance, quality and timestamps.
    // SQLite aliases retain the exact reducer inputs and row order without ORM row decoding.
    const selected=narrow?[...want!]:[];
    const read = ratingsRead(this.h, selected.length);
    const attrRows = read.attributes.all(...selected) as {playerId:string;attrKey:string;current:number;potential:number}[];
    for (const a of attrRows) {
      if (want && !want.has(a.playerId)) continue;
      (cur.get(a.playerId) ?? cur.set(a.playerId, {}).get(a.playerId)!)[a.attrKey] = a.current;
      (pot.get(a.playerId) ?? pot.set(a.playerId, {}).get(a.playerId)!)[a.attrKey] = a.potential;
    }
    const overallOffsets = new Map(
      (read.offsets.all(...selected) as {id:string;offset:number|null}[])
        .map((p) => [p.id, p.offset ?? 0] as const),
    );
    const full = (m: Record<string, number>): Attributes => {
      // Preserve schema key order and defaults without allocating a pair for every attribute.
      const attributes = {} as { -readonly [K in keyof Attributes]: Attributes[K] };
      for (const k of ATTRIBUTE_KEYS) attributes[k] = m[k] ?? 50;
      return attributes;
    };
    const out = new Map<string, { overall: number; potential: number }>();
    for (const [id, c] of cur) {
      const offset = overallOffsets.get(id) ?? 0;
      const overall = clampOverall(overallRating(full(c)) + offset);
      out.set(id, { overall, potential: Math.max(overall, clampOverall(overallRating(full(pot.get(id)!)) + offset)) });
    }
    if (!this.h.sqlite.inTransaction && ratingsKey(this.h) === key) memo.values.set(selection, new Map([...out].map(([id, rating]) => [id, { ...rating }])));
    return out;
  }

  /** Public ratings only (what any front office may see): drafted prospects show their media-board overall and no potential. */
  publicRatings(ids: readonly string[]): Map<string, { overall: number | null; potential: number | null }> {
    return this.displayRatings(ids);
  }

  /** Selection promotes hidden truth into engine attributes, not into public scouting knowledge. */
  private displayRatings(ids: readonly string[]): Map<string, { overall: number | null; potential: number | null }> {
    if (ids.length === 0) return new Map();
    const prospects = this.db.select({ id: prospect.personId, year: prospect.draftYearEligible }).from(prospect)
      .where(inArray(prospect.personId, [...ids])).all();
    const privateIds = new Set(prospects.map(p => p.id));
    const out = new Map<string, { overall: number | null; potential: number | null }>(this.ratings(ids.filter(id => !privateIds.has(id))));
    for (const year of new Set(prospects.map(p => p.year))) {
      const board = this.db.select().from(bigBoard).where(and(eq(bigBoard.draftYear, year), isNull(bigBoard.teamId)))
        .orderBy(desc(bigBoard.date), desc(bigBoard.id)).get();
      const media = new Map(board?.entries.map(e => [e.prospectId, e.score]) ?? []);
      for (const p of prospects.filter(p => p.year === year)) {
        const score = media.get(p.id);
        out.set(p.id, { overall: score !== undefined && Number.isFinite(score) && score >= 0 && score <= 99 ? Math.round(score) : null,
          potential: null });
      }
    }
    return out;
  }

  /**
   * Expected development path. Minutes come from the player's OVR rank on his team (a coach's
   * default rotation) until persisted games give real minutes.
   */
  development(id: string, age: number | null): DevelopmentDto | null {
    if (age === null) return null;
    const attrs = this.db.select().from(playerAttributes).where(eq(playerAttributes.playerId, id)).all();
    if (attrs.length === 0) return null;
    const cur = Object.fromEntries(ATTRIBUTE_KEYS.map((k) => [k, 50])) as AttrValues;
    const pot = { ...cur };
    for (const a of attrs) {
      cur[a.attrKey] = a.current;
      pot[a.attrKey] = a.potential;
    }
    const slot = this.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, id)).get();
    let mpg = 12;
    if (slot) {
      const mates = this.db.select({ id: rosterSlot.playerId }).from(rosterSlot).where(eq(rosterSlot.teamId, slot.teamId)).all();
      const ratings = this.ratings(mates.map((m) => m.id));
      const mine = ratings.get(id)?.overall ?? 0;
      const rank = [...ratings.values()].filter((r) => r.overall > mine).length;
      mpg = ROTATION_MPG[rank] ?? 2;
    }
    const { season: s } = this.meta();
    const row = this.db.select({ offset: player.overallOffset, dq: player.dataQuality }).from(player).where(eq(player.personId, id)).get();
    const overallOffset = row?.offset ?? 0;
    // Ruling C5: imported potentials project through the same calibrated ceiling the season loop uses
    // (a function of age and public OVR only, so the projection reveals no hidden value).
    const drafted = typeof row?.dq === 'object' && row.dq !== null && 'draft' in row.dq;
    const projection = projectCareer(cur, pot, { age, season: s, years: 5, mpg, ...(row && !drafted ? { importedOffset: overallOffset } : {}) })
      .map((p) => ({ ...p, overall: clampOverall(p.overall + overallOffset) }));
    const peak = projection.reduce((best, p) => (p.overall > best.overall ? p : best), projection[0]!);
    const now = projection[0]!.overall;
    const next = projection[1]!.overall;
    const stage = next > now ? 'RISING' : peak.overall - now <= 1 && next >= now - 1 ? 'PRIME' : 'DECLINING';
    return { stage, projection, peakOverall: peak.overall, peakAge: peak.age, assumedMpg: mpg };
  }

  /** Open (unhealed) injuries by player; the latest-returning one wins. */
  openInjuries(ids: readonly string[]) {
    const out = new Map<string, typeof injury.$inferSelect>();
    if (ids.length === 0) return out;
    for (const i of this.db.select().from(injury).where(and(isNull(injury.actualReturn), inArray(injury.playerId, [...ids]))).all()) {
      const prev = out.get(i.playerId);
      if (!prev || (i.expectedReturn ?? '') > (prev.expectedReturn ?? '')) out.set(i.playerId, i);
    }
    return out;
  }

  /** 2K-style category ratings from current and potential attributes. */
  categories(id: string): PlayerDto['categories'] {
    const attrs = this.db.select().from(playerAttributes).where(eq(playerAttributes.playerId, id)).all();
    if (attrs.length === 0) return null;
    const cur = Object.fromEntries(ATTRIBUTE_KEYS.map((k) => [k, 50])) as AttrValues;
    const pot = { ...cur };
    for (const a of attrs) {
      cur[a.attrKey] = a.current;
      pot[a.attrKey] = Math.max(a.current, a.potential);
    }
    return CATEGORY_KEYS.map((key) => ({ key, current: categoryRating(cur, key), potential: categoryRating(pot, key) }));
  }

  player(id: string): PlayerDto | undefined {
    const row = this.db
      .select({ pl: player, pe: person, ph: playerPhysical })
      .from(player)
      .innerJoin(person, eq(person.id, player.personId))
      .leftJoin(playerPhysical, eq(playerPhysical.playerId, player.personId))
      .where(eq(player.personId, id))
      .get();
    if (!row) return undefined;
    const { pl, pe, ph } = row;
    const { currentDate, settings } = this.meta();
    const draftEvidence = settings.draftEvidence as { version?: number; undrafted?: unknown } | undefined;
    const slot = this.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, id)).get();
    const c = this.db.select().from(contract).where(eq(contract.playerId, id)).get();
    const years: ContractYearDto[] = c
      ? this.db
          .select()
          .from(contractYear)
          .where(eq(contractYear.contractId, c.id))
          .orderBy(asc(contractYear.season))
          .all()
          .map((y) => ({
            season: y.season,
            baseSalary: y.baseSalary,
            capHit: y.capHit,
            guaranteeType: y.guaranteeType,
            guaranteeAmount: y.guaranteeAmount,
            option: y.optionType,
          }))
      : [];
    const prospectRow = this.db.select({ school: prospect.schoolOrClubName }).from(prospect).where(eq(prospect.personId, id)).get();
    const privateProspect = !!prospectRow;
    const attributes = privateProspect ? [] : this.db
      .select()
      .from(playerAttributes)
      .where(eq(playerAttributes.playerId, id))
      .all()
      .map((a) => ({ key: a.attrKey, current: a.current, potential: a.potential, quality: a.dataQuality }));
    const r = this.displayRatings([id]).get(id);
    const age = ageOn(pe.birthDate, currentDate);
    const openInj = this.openInjuries([id]).get(id);
    return {
      overall: r?.overall ?? null,
      potential: r?.potential ?? null,
      development: privateProspect ? null : this.development(id, age),
      categories: privateProspect ? null : this.categories(id),
      stats: seasonStats(this.h, [id]).get(id) ?? null,
      morale: privateProspect ? null : worldService.readPlayerMorale(this.h, id),
      recentGames: recentGames(this.h, id),
      id,
      name: fullName(pe),
      teamId: slot?.teamId ?? null,
      positions: pl.positions,
      birthDate: pe.birthDate,
      age: ageOn(pe.birthDate, currentDate),
      nationality: pe.nationality,
      heightIn: ph?.heightIn ?? null,
      weightLb: ph?.weightLb ?? null,
      college: pe.college ?? normalizeSchool(prospectRow?.school ?? null),
      draftYear: pl.draftYear,
      draftRound: pl.draftRound,
      draftPick: pl.draftPick,
      draftTeamId: pl.draftTeamId,
      undrafted: draftEvidence?.version === 1 && Array.isArray(draftEvidence.undrafted) && draftEvidence.undrafted.includes(id),
      yos: pl.yos,
      archetype: pl.archetypePrimary,
      archetypeSecondary: pl.archetypeSecondary,
      injuryStatus: pl.injuryStatus,
      injury: openInj ? { class: openInj.class, bodyPart: openInj.bodyPart, since: openInj.dateOccurred, expectedReturn: openInj.expectedReturn } : null,
      attributes,
      contract: c ? { id: c.id, type: c.type, mechanism: c.mechanism, signedDate: c.signedDate, years } : null,
    };
  }

  /** Every pick in the save, rebuilt as cba DraftPicks. */
  allPicks(): DraftPick[] {
    const prots = new Map<string, (typeof pickProtection.$inferSelect)[]>();
    for (const r of this.db.select().from(pickProtection).all()) {
      const list = prots.get(r.pickId) ?? [];
      list.push(r);
      prots.set(r.pickId, list);
    }
    return this.db
      .select()
      .from(draftPick)
      .where(eq(draftPick.extinguished, false))
      .orderBy(asc(draftPick.draftYear), asc(draftPick.round), asc(draftPick.originalOwnerId))
      .all()
      .map((r) => rowsToPick(r, prots.get(r.id) ?? []));
  }

  picks(teamId: string): TeamPicksDto | undefined {
    if (!this.db.select().from(team).where(eq(team.id, teamId)).get()) return undefined;
    const selected = new Set(this.db.select().from(draftPick).all().filter(p => p.resolvedPlayerId !== null).map(p => p.id));
    const all = this.allPicks().filter(p => !selected.has(p.id)).map((p) => ({
      id: p.id,
      draftYear: p.draftYear,
      round: p.round,
      originalOwnerId: p.originalOwnerId,
      currentOwnerId: p.currentOwnerId,
      protection: describeProtection(p),
      frozen: p.frozen ?? false,
      lockedToEnd: p.penaltyMoveToEnd ?? false,
    }));
    return {
      teamId,
      owned: all.filter((p) => p.currentOwnerId === teamId),
      owedAway: all.filter((p) => p.originalOwnerId === teamId && p.currentOwnerId !== teamId),
    };
  }

  capSheet(teamId: string): (CapSheetDto & { extensionCommitments: ReturnType<SaveReader['extensionCommitmentStatus']> }) | undefined {
    const summary = this.team(teamId);
    if (!summary) return undefined;
    const { season: s } = this.meta();
    const lf = this.financials(s);
    const contracts = this.teamContracts(teamId);
    const dead = this.teamDeadMoney(teamId);
    const names = new Map(
      this.db
        .select()
        .from(person)
        .all()
        .map((p) => [p.id, fullName(p)]),
    );
    const seasons = [s, s + 1, s + 2, s + 3, s + 4];
    const rows = contracts
      .map((c) => {
        const hits: Record<number, number> = {};
        const options: Record<number, string> = {};
        const guarantees: Record<number, string> = {};
        for (const y of c.years) {
          hits[y.season] = capHit(c, y.season);
          if (y.option !== 'NONE') options[y.season] = y.option;
          guarantees[y.season] = y.guarantee.type;
        }
        return { playerId: c.playerId, name: names.get(c.playerId) ?? c.playerId, contractType: c.type, contractMechanism: c.mechanism, hits, options, guarantees };
      })
      .sort((a, b) => (b.hits[s] ?? 0) - (a.hits[s] ?? 0));
    const totals: Record<number, number> = {};
    for (const yr of seasons) totals[yr] = teamSalary({ contracts, capHolds: [], deadMoney: dead }, yr, lf, { offseason: false });
    const salary = totals[s]!;
    const cs = capSummary(salary, lf);
    const t = this.db.select().from(team).where(eq(team.id, teamId)).get()!;
    const exceptions = availableSigningExceptions(salary, lf, {
      usedCapRoom: false,
      baeUsedLastSeason: t.baeUsedSeasons.includes(s - 1),
      hardCap: 'NONE',
    }).map((e) => ({ type: e.type, amount: e.amount, usableAmount: Number.isFinite(e.usableAmount) ? e.usableAmount : e.amount }));
    return {
      team: summary,
      extensionCommitments: this.extensionCommitmentStatus(teamId),
      seasons,
      rows,
      deadMoney: dead.map((d) => ({ playerId: d.playerId, name: d.name, season: d.season, amount: d.amount, stretched: d.stretched ?? false })),
      totals,
      // Repeater status needs tax history (team_season_snapshot), which M1 saves don't have yet.
      summary: { ...cs, luxuryTax: luxuryTax(salary, lf, false) },
      exceptions,
    };
  }
}
