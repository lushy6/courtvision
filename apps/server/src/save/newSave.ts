import { randomUUID } from 'node:crypto';
import { persistSeasonStartAuthority } from '../season/nextSeasonAuthority.js';
import { initialGmCareer } from '../franchise/gmCareer.js';
import { seedOfficialAwardHistoryInTransaction } from '../awards/officialAwardHistory.js';
import { seedConferenceFinalsHistory } from '../history/conferenceFinalsHistory.js';
import { seedLeagueHistoryBaseline } from '../history/leagueHistoryBaseline.js';
import { ensureExtensionWindowsInTransaction } from '../contracts/extensionWindows.js';
import { ensureAllStarEvent } from '../allStar/event.js';
import { seedImportBaselineForLeagueInTransaction } from '../contracts/extensionHistoryProducer.js';
import { commitPendingRookieExtensionSplits, preparePendingRookieExtensionSplits } from './importedRookieExtensions.js';
import { LEAGUE_FINANCIALS_2026, buildLeagueCalendar, capHit, phaseAt, type LeagueFinancials } from '@nba/cba';
import { classifyArchetype, overallRating, type Attributes } from '@nba/engine';
import type { LeagueFile } from '@nba/league-import';
import {
  ATTRIBUTE_KEYS,
  SCHEMA_VERSION,
  contract,
  contractYear,
  deadMoney,
  draftPick,
  leagueCalendar,
  pickProtection,
  leagueFinancials,
  openSaveDb,
  person,
  player,
  playerAttributes,
  playerPhysical,
  playerTendencies,
  rosterSlot,
  saveMeta,
  season,
  team,
  type PhaseRange,
  type SaveHandle,
} from '@nba/schema';
import { alpha3 } from './countries.js';
import { fullPickSet, pickToRows } from './picks.js';
import { capturePickSource } from './pickSource.js';
import { capturePublicStats } from './publicStats.js';
import { ensureCoachingProfiles } from '../coaching/coachService.js';
import { ensureCoachingEcosystem } from '../coaching/ecosystem.js';
import { ensureCoachProgression } from '../coaching/progression.js';
import { ensureFranchiseOwners } from '../franchise/ownerService.js';
import { ensureOwnerProfiles } from '../franchise/ownerProfiles.js';
import { ensureFranchiseFacilities } from '../franchise/facilityService.js';
import { SaveReader } from './readModel.js';
import { writeNamespace } from './namespaceStore.js';
import { collegeForExternalId } from './playerCollege.js';

/** Seven future drafts are tradable (CBA Art. VII §8: picks up to 7 years out). */
export const PICK_WINDOW_YEARS = 7;

/**
 * Creates a new save from the real-league seed (MASTER_SPEC §9.1): one SQLite file per save.
 * Everything is inserted in a single transaction, so a failed import leaves no partial save.
 */

export const ENGINE_VERSION = '0.1.0-m1';

export interface NewSaveOptions {
  name: string;
  saveSeed: number;
  /** In-game start date (defaults to the league file's `asOf`). */
  startDate?: string;
  userTeamId?: string;
}

function splitName(full: string): { firstName: string; lastName: string } {
  const i = full.indexOf(' ');
  return i < 0 ? { firstName: full, lastName: '' } : { firstName: full.slice(0, i), lastName: full.slice(i + 1) };
}

function financialsRow(lf: LeagueFinancials) {
  return {
    season: lf.season,
    cap: lf.cap,
    floor: lf.floor,
    tax: lf.tax,
    apron1: lf.apron1,
    apron2: lf.apron2,
    ntMle: lf.ntMLE,
    tpMle: lf.tpMLE,
    roomMle: lf.roomMLE,
    bae: lf.bae,
    taxBracketSize: lf.taxBracketSize,
    taxRates: { standard: [...lf.taxRatesStandard], repeater: [...lf.taxRatesRepeater] },
    tradeBufferLow: lf.tradeBufferLow,
    tradeBreakHigh: lf.tradeBreakHigh,
    tradeCushion: lf.tradeCushion,
    roomCushion: lf.roomCushion,
    cashLimit: lf.cashLimit,
    stretchCapPct: 0.15,
    maxPct: { '25': 0.25, '30': 0.3, '35': 0.35 },
    minSalaryByYos: [...lf.minSalaryByYOS],
    rookieScale: [],
    twoWaySalary: lf.twoWaySalary,
    isProjection: lf.isProjection,
  };
}

export function seedSave(h: SaveHandle, league: LeagueFile, opts: NewSaveOptions): void {
  const { db } = h;
  const s = league.meta.season;
  const startDate = opts.startDate ?? league.meta.asOf;
  const cal = buildLeagueCalendar(s);
  const lf = LEAGUE_FINANCIALS_2026;
  if (lf.season !== s) throw new Error(`No financials for season ${s}`);

  const injuryByPlayer = new Map(league.injuries.map((i) => [i.bbrefId, i]));
  const contractByPlayer = new Map(league.contracts.map((c) => [c.contract.playerId, c]));

  h.sqlite.transaction(() => {
    for (const t of league.teams) {
      db.insert(team)
        .values({ id: t.id, abbrev: t.id, city: t.city, name: t.name, conference: t.conference, division: t.division, baeUsedSeasons: [], designatedPlayerSlotsUsed: 0 })
        .run();
    }
    db.insert(saveMeta)
      .values({
        id: 'save',
        name: opts.name,
        saveSeed: opts.saveSeed,
        engineVersion: ENGINE_VERSION,
        schemaVersion: SCHEMA_VERSION,
        userTeamId: opts.userTeamId ?? null,
        currentDate: startDate,
        dayIndex: 0,
        settings: {
          mode: 'GM_COACH',
          gmCareer: initialGmCareer(opts.userTeamId, startDate),
          executiveIdentity: { version: 1, lineageId: `${opts.saveSeed}:${Date.now()}:${randomUUID()}` },
          draftEvidence: { version: 1, undrafted: league.players.filter(p => p.draft?.status === 'UNDRAFTED').map(p => p.id),
            checkedYears: Object.fromEntries(league.players.flatMap(p => p.draft?.status === 'UNDRAFTED' ? [[p.id, p.draft.checkedYears]] : [])),
            source: Object.fromEntries(league.players.flatMap(p => p.draft?.status === 'UNDRAFTED' ? [[p.id, p.draft.source]] : [])) },
          source: league.meta.sources.length ? 'basketball-reference' : 'none',
          ratingsSource: league.meta.nba2k27 ?? (league.meta.ratings ? { provider: 'BOX_SCORE_LAB', ...league.meta.ratings } : { provider: 'BBREF_STATS_DERIVED' }),
          pickSource: capturePickSource(league),
        },
        createdAt: startDate,
      })
      .run();
    writeNamespace(h, 'publicStatsSource', capturePublicStats(league));
    db.insert(season).values({ season: s, phase: phaseAt(cal, startDate) }).run();
    db.insert(leagueFinancials).values(financialsRow(lf)).run();
    const phaseRanges: PhaseRange[] = [...cal.phaseRanges, ...cal.subEvents].map((r) => ({ phase: r.phase, start: r.start, end: r.end }));
    db.insert(leagueCalendar).values({ season: s, phaseRanges, keyDates: { ...cal.keyDates } }).run();

    for (const p of league.players) {
      const { firstName, lastName } = splitName(p.name);
      const nat = p.country ? alpha3(p.country) : undefined;
      db.insert(person)
        .values({
          id: p.id,
          firstName,
          lastName,
          birthDate: p.birthDate ?? null,
          nationality: nat ? [nat] : [],
          kind: 'PLAYER',
          externalId: p.id,
          college: collegeForExternalId(p.id),
          dataQuality: p.quality,
        })
        .run();
      const attrs = p.attributes
        ? (Object.fromEntries(ATTRIBUTE_KEYS.map((k) => [k, p.attributes![k].current])) as Attributes)
        : undefined;
      const overallOffset = p.sourceOverall !== undefined && attrs ? p.sourceOverall - overallRating(attrs) : null;
      const arch = attrs ? classifyArchetype(attrs, p.heightIn) : undefined;
      const inj = injuryByPlayer.get(p.id);
      const drafted = p.draft?.status === 'DRAFTED' ? p.draft : undefined;
      db.insert(player)
        .values({
          personId: p.id,
          positions: p.positions,
          archetypePrimary: arch?.primary ?? null,
          archetypeSecondary: arch?.secondary ?? null,
          jerseyNumber: p.jersey && /^\d+$/.test(p.jersey) ? Number(p.jersey) : null,
          yos: p.yos,
          // P10-6: sourced BBRef draft facts; a historical franchise outside the league stays null.
          draftYear: drafted?.year ?? null,
          draftRound: drafted?.round ?? null,
          draftPick: drafted?.pick ?? null,
          draftTeamId: drafted?.teamId && league.teams.some((t) => t.id === drafted.teamId) ? drafted.teamId : null,
          sourceOverall: p.sourceOverall ?? null,
          overallOffset,
          noTradeClause: false,
          injuryStatus: inj ? `${inj.status}${inj.reason ? ` (${inj.reason})` : ''}` : 'HEALTHY',
          dataQuality: p.quality,
        })
        .run();
      db.insert(playerPhysical)
        .values({
          playerId: p.id,
          heightIn: p.heightIn ?? 78,
          weightLb: p.weightLb ?? 215,
          lateGrowthFlag: false,
          dataQuality: { heightIn: p.heightIn ? 'REAL' : 'GENERATED', weightLb: p.weightLb ? 'REAL' : 'GENERATED', wingspanIn: 'GENERATED' },
        })
        .run();
      if (p.attributes) {
        for (const k of ATTRIBUTE_KEYS) {
          const a = p.attributes[k];
          db.insert(playerAttributes)
            .values({ playerId: p.id, attrKey: k, current: a.current, potential: a.potential, lastDelta: 0, updatedAt: startDate, dataQuality: a.quality })
            .run();
        }
      }
      if (p.tendencies) {
        db.insert(playerTendencies).values({ playerId: p.id, ...p.tendencies, preferredSide: 'NONE', hotSpots: 0 }).run();
      }
      const c = contractByPlayer.get(p.id);
      if (c && p.teamId) {
        const slotType = c.contract.type === 'TWO_WAY' ? 'TWO_WAY' : c.contract.type === 'TEN_DAY' ? 'TEN_DAY' : 'STANDARD';
        db.insert(rosterSlot)
          .values({ id: `slot-${p.id}`, teamId: p.teamId, playerId: p.id, slotType, since: c.signedDate ?? startDate, twoWayActiveGames: 0, isInactive: false })
          .run();
      }
    }

    for (const { contract: c, quality, signedDate } of league.contracts) {
      db.insert(contract)
        .values({
          id: c.id,
          playerId: c.playerId,
          teamId: c.teamId,
          type: c.type,
          mechanism: c.mechanism,
          signedDate: signedDate ?? `${c.years[0]?.season ?? s}-07-01`,
          startSeason: c.years[0]?.season ?? s,
          tradeKickerPct: c.tradeKickerPct ?? null,
          tradeKickerWaived: false,
          isDesignated: false,
          conditionalMaxClause: false,
          poisonPillActive: false,
          over38Adjust: false,
          signedViaSignAndTrade: false,
          offerSheetArenasAveraging: false,
          dataQuality: quality,
        })
        .run();
      for (const y of c.years) {
        const hit = capHit(c, y.season);
        db.insert(contractYear)
          .values({
            id: `${c.id}-${y.season}`,
            contractId: c.id,
            teamId: c.teamId,
            season: y.season,
            baseSalary: y.baseSalary,
            capHit: hit,
            taxHit: hit,
            guaranteeType: y.guarantee.type,
            guaranteeAmount: y.guarantee.amount,
            optionType: y.option,
            likelyBonus: y.likelyBonus,
            unlikelyBonus: y.unlikelyBonus,
            isReimbursedMin: y.reimbursedCapHit !== undefined,
            leagueReimbursement: y.reimbursedCapHit !== undefined ? y.baseSalary - y.reimbursedCapHit : null,
          })
          .run();
      }
    }

    // Draft picks: every pick in the window, curated records overriding the self-owned default.
    if (league.picks) {
      const teamIds = league.teams.map((t) => t.id);
      for (const p of fullPickSet(league.picks.records, teamIds, s + 1, s + PICK_WINDOW_YEARS)) {
        const rows = pickToRows(p);
        db.insert(draftPick).values(rows.pick).run();
        for (const pr of rows.protections) db.insert(pickProtection).values(pr).run();
      }
    }

    // Dead money references the waived player; players only on other teams' books need a person row.
    const known = new Set(league.players.map((p) => p.id));
    league.deadMoney.forEach((d, i) => {
      const pid = d.playerId ?? `unknown-${i}`;
      if (!known.has(pid)) {
        db.insert(person).values({ id: pid, firstName: pid, lastName: '', nationality: [], kind: 'PLAYER', externalId: pid, dataQuality: { name: 'DERIVED' } }).run();
        db.insert(player).values({ personId: pid, positions: [], yos: 0, noTradeClause: false, injuryStatus: 'HEALTHY', dataQuality: { all: 'DERIVED' } }).run();
        known.add(pid);
      }
      db.insert(deadMoney)
        .values({ id: `dm-${d.teamId}-${pid}-${d.season}-${i}`, teamId: d.teamId, playerId: pid, season: d.season, amount: d.amount, isStretched: d.stretched ?? false, source: 'WAIVE', setOffApplied: 0 })
        .run();
    });
    seedOfficialAwardHistoryInTransaction(h,league,startDate);
    seedConferenceFinalsHistory(h,league,startDate);
    seedLeagueHistoryBaseline(h,league,startDate);
    ensureExtensionWindowsInTransaction(h,s,startDate);
    ensureAllStarEvent(h, s, startDate as Parameters<typeof ensureAllStarEvent>[2]);
    // 1C5b1 U5/U12 labelled import baseline (verified League profile only), after every contract/roster/player row exists.
    // P12-5: pending imported rookie extensions are split around the baseline (rookie Year 4 first, commitment after).
    const pendingSplits = preparePendingRookieExtensionSplits(h, league);
    seedImportBaselineForLeagueInTransaction(h,league,startDate);
    commitPendingRookieExtensionSplits(h, pendingSplits, startDate);
    ensureCoachingProfiles(h);
    // Imported contracts are historical authority; policy applies to subsequent proposals.
    ensureFranchiseOwners(h);
    ensureOwnerProfiles(h);
    ensureFranchiseFacilities(h);
    ensureCoachingEcosystem(h);
    ensureCoachProgression(h);
    persistSeasonStartAuthority(h);
    new SaveReader(h).captureOpeningRatings(s);
  }).immediate();
}

export function createSaveFromLeague(path: string, league: LeagueFile, opts: NewSaveOptions): SaveHandle {
  const h = openSaveDb(path);
  seedSave(h, league, opts);
  return h;
}
