import { buildLeagueCalendar, hardCapLine, rosterLimitsOn, teamSalary } from '@nba/cba';
import { addDays, type IsoDate } from '@nba/core';
import type { SaveHandle } from '@nba/schema';
import { createHash } from 'node:crypto';
import { seasonFinancials } from '../save/financials.js';
import { declinedContractsBy } from '../save/liveContractYears.js';
import { SaveReader } from '../save/readModel.js';
import { tenDayEndedBefore } from '../roster/tenDayExpiry.js';
import { teamSigningState } from '../offseason/freeAgency.js';

/**
 * Read-only soak invariants (Lane E slice 3). Every function here only SELECTs from a second,
 * read-only connection to the save; nothing writes, so the checks cannot change the run they audit.
 */

export interface Check { name: string; pass: boolean; detail: string }

export interface BoundaryContext {
  /** Approved dataset SHA-256 and the hash of the dataset file now. */
  datasetApproved: string;
  datasetNow: string;
  /** Completed seasons recorded earlier in this run: their game counts must be retained. */
  history: Map<number, { games: number; champion: string; series: number }>;
  /** Whether this boundary enforces the season-ready lower bound (14 standard contracts). */
  requireSeasonReady: boolean;
  /**
   * Exceptions already present in the save the moment it was created from the imported dataset
   * (recorded at the first boundary, reported verbatim). Later boundaries tolerate exactly these
   * rows and no worse: a team may stay at or below its imported over-limit count until the next
   * season starts (rollover must then make every roster legal), and players imported without a
   * birth date stay excused. Anything new fails.
   */
  baseline?: Baseline;
  /** The season the baseline was captured in; roster baselines expire when it ends. */
  baselineSeason?: number | undefined;
}

export interface Baseline { rosterOver: Record<string, { standard: number; twoWay: number }>; missingBirthDate: string[] }

/** The imported-dataset exceptions present at save creation (see BoundaryContext.baseline). */
export function captureBaseline(h: SaveHandle): Baseline {
  const { date, capSeason } = saveClock(h);
  const limits = rosterLimitsOn(buildLeagueCalendar(capSeason), date);
  const rosterOver: Baseline['rosterOver'] = {};
  for (const [t, c] of rosterCountsAt(h, capSeason)) if (c.standard - c.hardship > limits.standardMax || c.twoWay > limits.twoWayMax || c.standard - c.hardship + c.twoWay > limits.totalMax) rosterOver[t] = { standard: c.standard - c.hardship, twoWay: c.twoWay };
  const missingBirthDate = all(h, 'select p.id from roster_slot r join person p on p.id = r.player_id where p.birth_date is null order by p.id').map(r => r.id as string);
  return { rosterOver, missingBirthDate };
}

type Row = Record<string, unknown>;
const all = (h: SaveHandle, sql: string, ...p: unknown[]) => h.sqlite.prepare(sql).all(...p) as Row[];
const one = (h: SaveHandle, sql: string, ...p: unknown[]) => h.sqlite.prepare(sql).get(...p) as Row | undefined;
const num = (h: SaveHandle, sql: string, ...p: unknown[]) => Number(Object.values(one(h, sql, ...p) ?? { n: 0 })[0] ?? 0);
const sample = (rows: Row[], n = 5) => JSON.stringify(rows.slice(0, n));

export function saveClock(h: SaveHandle) {
  const meta = one(h, 'select "current_date" as d, user_team_id as u, save_seed as seed from save_meta')!;
  const s = one(h, 'select season, phase from season order by season desc limit 1')!;
  const date = meta.d as IsoDate;
  const season = s.season as number;
  // Offseason writes belong to the next cap year from July 1 (same rule as the trade service).
  const capSeason = date >= `${season + 1}-07-01` ? season + 1 : season;
  return { date, season, capSeason, phase: s.phase as string, userTeamId: meta.u as string | null, seed: meta.seed as number };
}

/** Live contracts covering `capSeason` (not terminated, not declined by an option). */
export function liveContracts(h: SaveHandle, capSeason: number) {
  const ended = declinedContractsBy(h, capSeason);
  // A dated 10-day (hardship included) leaves the roster when the first date AFTER its term is processed (daily hook in playDay).
  // saveMeta.currentDate is the next day to be played (unprocessed), so deals ended before the last PROCESSED date (clock - 1) are gone;
  // a deal whose term ended on that date still holds its slot until the clock date is processed. Same predicate as production.
  const processedThrough = addDays(saveClock(h).date, -1);
  return all(h, `select c.id, c.player_id as playerId, c.team_id as teamId, c.type, c.term_end as termEnd, y.team_id as yearTeamId, y.cap_hit as capHit
    from contract_year y join contract c on c.id = y.contract_id where y.season = ? and c.terminated_date is null`, capSeason)
    .filter(r => !ended.has(r.id as string) && !tenDayEndedBefore({ type: r.type as never, termEnd: (r.termEnd as string | null) ?? null, terminatedDate: null }, processedThrough));
}

/** `hardship` is the part of `standard` held by active hardship 10-days, which may exceed the ordinary 15 (hardship audit: CBA Art. XXIX �2(b)(ii)(A)). */
export function rosterCountsAt(h: SaveHandle, capSeason: number) {
  const out = new Map<string, { standard: number; twoWay: number; hardship: number }>();
  for (const t of all(h, 'select id from team order by id')) out.set(t.id as string, { standard: 0, twoWay: 0, hardship: 0 });
  for (const c of liveContracts(h, capSeason)) {
    const e = out.get(c.teamId as string) ?? { standard: 0, twoWay: 0, hardship: 0 };
    if (c.type === 'TWO_WAY') e.twoWay++; else { e.standard++; if (c.type === 'HARDSHIP_TEN_DAY') e.hardship++; }
    out.set(c.teamId as string, e);
  }
  return out;
}

/** Team salary against the recorded hard cap, using the same accounting as rollover readiness. */
export function teamBooks(h: SaveHandle) {
  const { season, capSeason } = saveClock(h);
  const offseason = capSeason > season;
  const fin = seasonFinancials(h, capSeason);
  if (!fin.ok) return { ok: false as const, reason: `financials for ${capSeason} unavailable` };
  const lf = fin.lf;
  const teams = all(h, 'select id from team order by id').map(t => t.id as string);
  const rows = teams.map(teamId => {
    const st = teamSigningState(h, teamId, offseason ? season : capSeason - 1);
    const books = offseason ? st.books : { ...st.books, capHolds: [] };
    const salary = teamSalary(books, capSeason, lf, { offseason });
    return { teamId, salary, hardCap: st.hardCap, line: hardCapLine(st.hardCap, lf) };
  });
  return { ok: true as const, capSeason, offseason, lf, rows };
}

export function checkInvariants(h: SaveHandle, ctx: BoundaryContext): Check[] {
  const checks: Check[] = [];
  const add = (name: string, pass: boolean, detail: string) => checks.push({ name, pass, detail });
  const clock = saveClock(h);
  const { date, season, capSeason } = clock;

  // 1. SQLite integrity and declared foreign keys.
  const integrity = all(h, 'pragma integrity_check').map(r => Object.values(r)[0]).join(';');
  add('sqlite_integrity_check', integrity === 'ok', integrity.slice(0, 300));
  const fk = all(h, 'pragma foreign_key_check');
  add('sqlite_foreign_key_check', fk.length === 0, fk.length ? `${fk.length} violations: ${sample(fk)}` : '0 violations');

  // 2. Dataset identity.
  add('dataset_hash_unchanged', ctx.datasetNow === ctx.datasetApproved, `now ${ctx.datasetNow.slice(0, 16)}…, approved ${ctx.datasetApproved.slice(0, 16)}…`);

  // 3. Roster sizes and standard/two-way limits for the cap season.
  const cal = buildLeagueCalendar(capSeason);
  const limits = rosterLimitsOn(cal, date);
  const counts = rosterCountsAt(h, capSeason);
  const over: string[] = [];
  const excused: string[] = [];
  const under: string[] = [];
  for (const [t, c] of counts) {
    // Active hardship deals are exempt from the 15/total caps; every other contract still counts.
    const regular = c.standard - c.hardship;
    if (regular > limits.standardMax || c.twoWay > limits.twoWayMax || regular + c.twoWay > limits.totalMax) {
      const b = ctx.baseline?.rosterOver[t];
      if (b && capSeason === season && clock.season === ctx.baselineSeason && regular <= b.standard && c.twoWay <= b.twoWay) excused.push(`${t}:${c.standard}+${c.twoWay}`);
      else over.push(`${t}:${c.standard}+${c.twoWay}`);
    }
    if (ctx.requireSeasonReady && c.standard < 14) {
      // Diagnostic: cap position of a short team (why the transition fill stopped).
      const b = teamBooks(h), r = b.ok ? b.rows.find(x => x.teamId === t) : undefined;
      const since = `${capSeason}-07-01`;
      const gone = all(h, `select mechanism, type, terminated_date as d from contract where team_id='${t}' and terminated_date >= '${since}' order by terminated_date`).map(x => `${x.d}:${x.type}`);
      const added = all(h, `select type, signed_date as d from contract where team_id='${t}' and signed_date >= '${since}' order by signed_date`).map(x => `${x.d}:${x.type}`);
      under.push(`${t}:${c.standard}` + (r ? `(salary ${r.salary}, hardCap ${r.hardCap ?? 'none'}, line ${r.line ?? '-'}; ended since ${since}: ${gone.join(',') || 'none'}; signed: ${added.join(',') || 'none'})` : ''));
    }
  }
  const std = [...counts.values()].map(c => c.standard);
  add('roster_limits', over.length === 0 && under.length === 0,
    `${capSeason} limits std≤${limits.standardMax} 2w≤${limits.twoWayMax} total≤${limits.totalMax}${ctx.requireSeasonReady ? ', std≥14' : ''}; standard ${Math.min(...std)}–${Math.max(...std)}`
    + (over.length ? `; over: ${over.join(' ')}` : '') + (under.length ? `; under: ${under.join(' ')}` : '')
    + (excused.length ? `; imported-baseline over-limit (no worse than at creation): ${excused.join(' ')}` : ''));

  // 4. Hard caps and aprons.
  const books = teamBooks(h);
  if (!books.ok) add('hard_caps', false, books.reason);
  else {
    const breaches = books.rows.filter(r => r.salary > r.line).map(r => `${r.teamId} ${r.salary}>${r.line} (${r.hardCap})`);
    const capped = books.rows.filter(r => r.hardCap !== 'NONE').length;
    add('hard_caps', breaches.length === 0, `${capped} hard-capped teams; ${breaches.length ? breaches.join(' ') : 'no breach'}`);
  }

  // 5. Exactly one owner for every contract, roster slot and pick.
  const live = liveContracts(h, capSeason);
  const perPlayer = new Map<string, number>();
  for (const c of live) perPlayer.set(c.playerId as string, (perPlayer.get(c.playerId as string) ?? 0) + 1);
  const dupPlayers = [...perPlayer].filter(([, n]) => n > 1).map(([p]) => p);
  const yearMismatch = live.filter(c => c.yearTeamId !== c.teamId);
  const teamless = num(h, 'select count(*) from contract c left join team t on t.id = c.team_id where t.id is null');
  add('contract_single_owner', dupPlayers.length === 0 && yearMismatch.length === 0 && teamless === 0,
    `${live.length} live ${capSeason} contracts; players with >1 live contract: ${dupPlayers.length} ${dupPlayers.slice(0, 5).join(',')}; year/contract team mismatch: ${yearMismatch.length} ${sample(yearMismatch, 3)}; contracts without a team: ${teamless}`);
  const slotDup = num(h, 'select count(*) from (select player_id from roster_slot group by player_id having count(*) > 1)');
  const liveByPlayer = new Map(live.map(c => [c.playerId as string, c]));
  const slots = all(h, 'select player_id as p, team_id as t, slot_type as s from roster_slot');
  // In season every roster slot must be backed by a live contract with the same team and type (as rollover requires).
  // From the end of the Finals to June 30 a newly signed draft pick's slot is backed by a contract that
  // starts next season, so either cap year may back a slot then.
  const postFinals = capSeason === season && ['POST_FINALS_PRE_DRAFT', 'DRAFT', 'PRE_FREE_AGENCY'].includes(clock.phase);
  const nextByPlayer = postFinals ? new Map(liveContracts(h, capSeason + 1).map(c => [c.playerId as string, c])) : new Map<string, Row>();
  const slotMismatch = capSeason === season ? slots.filter(s => {
    const backs = (c: Row | undefined) => !!c && c.teamId === s.t && (c.type === 'TWO_WAY') === (s.s === 'TWO_WAY');
    return !backs(liveByPlayer.get(s.p as string)) && !(postFinals && backs(nextByPlayer.get(s.p as string)));
  }) : [];
  const contractNoSlot = capSeason === season ? live.filter(c => !slots.some(s => s.p === c.playerId)) : [];
  add('roster_slot_single_owner', slotDup === 0 && slotMismatch.length === 0 && contractNoSlot.length === 0,
    `${slots.length} slots; duplicate players ${slotDup}; slot/contract mismatch ${slotMismatch.length} ${sample(slotMismatch, 3)}; live contracts without slot ${contractNoSlot.length} ${sample(contractNoSlot, 3)}${capSeason === season ? '' : ' (slot/contract agreement is a rollover check; offseason slots still hold ending contracts)'}`);
  const pickBad = num(h, `select count(*) from draft_pick p left join team t on t.id = p.current_owner_id where t.id is null`);
  const pickPlayerBad = num(h, `select count(*) from draft_pick p left join person x on x.id = p.resolved_player_id where p.resolved_player_id is not null and x.id is null`);
  const pickPlayerDup = num(h, `select count(*) from (select resolved_player_id from draft_pick where resolved_player_id is not null group by resolved_player_id having count(*) > 1)`);
  add('pick_single_owner', pickBad === 0 && pickPlayerBad === 0 && pickPlayerDup === 0,
    `${num(h, 'select count(*) from draft_pick')} picks; without valid owner ${pickBad}; resolved to missing person ${pickPlayerBad}; player drafted twice ${pickPlayerDup}`);

  // 6. Orphaned rows.
  const orphanQueries: [string, string][] = [
    ['contract_year→contract', 'select count(*) from contract_year y left join contract c on c.id = y.contract_id where c.id is null'],
    ['contract→player', 'select count(*) from contract c left join player p on p.person_id = c.player_id where p.person_id is null'],
    ['roster_slot→player', 'select count(*) from roster_slot r left join player p on p.person_id = r.player_id where p.person_id is null'],
    ['roster_slot→team', 'select count(*) from roster_slot r left join team t on t.id = r.team_id where t.id is null'],
    ['player_game_log→game', 'select count(*) from player_game_log l left join game g on g.id = l.game_id where g.id is null'],
    ['team_game_log→game', 'select count(*) from team_game_log l left join game g on g.id = l.game_id where g.id is null'],
    ['player_season_stats→player', 'select count(*) from player_season_stats s left join person p on p.id = s.player_id where p.id is null'],
    ['free_agent→player', 'select count(*) from free_agent f left join player p on p.person_id = f.player_id where p.person_id is null'],
    ['free_agent→signed contract', 'select count(*) from free_agent f left join contract c on c.id = f.signed_contract_id where f.signed_contract_id is not null and c.id is null'],
    ['trade_asset→trade', 'select count(*) from trade_asset a left join trade t on t.id = a.trade_id where t.id is null'],
    ['injury→player', 'select count(*) from injury i left join person p on p.id = i.player_id where p.id is null'],
    ['cap_hold→team', 'select count(*) from cap_hold h left join team t on t.id = h.team_id where t.id is null'],
    ['player_attributes→player', 'select count(*) from player_attributes a left join person p on p.id = a.player_id where p.id is null'],
    ['offer_sheet→player', 'select count(*) from offer_sheet o left join player p on p.person_id = o.player_id where p.person_id is null'],
  ];
  const orphans = orphanQueries.map(([k, q]) => [k, num(h, q)] as const).filter(([, n]) => n > 0);
  add('no_orphaned_rows', orphans.length === 0, orphans.length ? orphans.map(([k, n]) => `${k}=${n}`).join(' ') : `${orphanQueries.length} relations clean`);

  // 7. Games, box scores and season stats reconcile.
  const finals = num(h, `select count(*) from game where status = 'FINAL'`);
  const boxBad = all(h, `select g.id from game g where g.status = 'FINAL' and (
      (select count(*) from team_game_log l where l.game_id = g.id) <> 2
      or (select pts from team_game_log l where l.game_id = g.id and l.team_id = g.home_team_id) is not g.home_score
      or (select pts from team_game_log l where l.game_id = g.id and l.team_id = g.away_team_id) is not g.away_score)`);
  const unplayedWithLogs = num(h, `select count(*) from game g where g.status <> 'FINAL' and exists (select 1 from team_game_log l where l.game_id = g.id)`);
  const playerTeamBad = num(h, `select count(*) from (select l.game_id, l.team_id, l.pts from team_game_log l
      left join (select game_id, team_id, sum(pts) as p from player_game_log group by game_id, team_id) p on p.game_id = l.game_id and p.team_id = l.team_id
      where p.p is not l.pts)`);
  const agg = `select l.player_id, l.season, l.team_id, g.season_type, sum(case when l.seconds_played_ds > 0 then 1 else 0 end) as gp, sum(l.pts) as pts, sum(l.seconds_played_ds) as sec, sum(l.ast) as ast
      from player_game_log l join game g on g.id = l.game_id group by l.player_id, l.season, l.team_id, g.season_type`;
  const stats = `select player_id, season, team_id, season_type, gp, pts, seconds_ds, ast from player_season_stats`;
  const statsMissing = num(h, `select count(*) from (${agg} except ${stats})`);
  const statsExtra = num(h, `select count(*) from (${stats} except ${agg})`);
  const teamAgg = `select l.team_id, l.season, g.season_type, count(*) as gp,
      sum(case when (l.is_home and g.home_score > g.away_score) or (not l.is_home and g.away_score > g.home_score) then 1 else 0 end) as w, sum(l.pts) as pts
      from team_game_log l join game g on g.id = l.game_id group by l.team_id, l.season, g.season_type`;
  const teamStats = 'select team_id, season, season_type, gp, w, pts from team_season_stats';
  const teamBad = num(h, `select count(*) from (${teamAgg} except ${teamStats})`) + num(h, `select count(*) from (${teamStats} except ${teamAgg})`);
  add('games_box_stats_reconcile', boxBad.length === 0 && unplayedWithLogs === 0 && playerTeamBad === 0 && statsMissing === 0 && statsExtra === 0 && teamBad === 0,
    `${finals} FINAL games; box/score mismatches ${boxBad.length} ${sample(boxBad, 3)}; unplayed with logs ${unplayedWithLogs}; player→team pts mismatches ${playerTeamBad}; player season rows missing/stale ${statsMissing}, extra ${statsExtra}; team season row mismatches ${teamBad}`);

  // 8. Player ages and attributes in range.
  const attrBad = num(h, 'select count(*) from player_attributes where current < 0 or current > 100 or potential < 0 or potential > 100 or current is null');
  const ages = all(h, `select p.id, p.birth_date as b from roster_slot r join person p on p.id = r.player_id`);
  const ageOf = (b: string) => { const [y, m, d] = b.split('-').map(Number) as [number, number, number]; const [Y, M, D] = date.split('-').map(Number) as [number, number, number]; return Y - y - (M < m || (M === m && D < d) ? 1 : 0); };
  const ageVals = ages.filter(a => a.b).map(a => ageOf(a.b as string));
  const knownMissing = new Set(ctx.baseline?.missingBirthDate ?? []);
  const ageBad = ages.filter(a => a.b ? ageOf(a.b as string) < 17 || ageOf(a.b as string) > 45 : !knownMissing.has(a.id as string));
  const excusedAges = ages.filter(a => !a.b && knownMissing.has(a.id as string)).map(a => a.id as string);
  add('ages_attributes_in_range', attrBad === 0 && ageBad.length === 0,
    `attributes outside 0–100 ${attrBad}; rostered ages ${Math.min(...ageVals)}–${Math.max(...ageVals)}; outside 17–45 or missing ${ageBad.length} ${sample(ageBad, 3)}${excusedAges.length ? `; imported without birth date (baseline): ${excusedAges.join(',')}` : ''}`);

  // 9. Champions and history retained.
  const lost: string[] = [];
  for (const [s, rec] of ctx.history) {
    const games = num(h, 'select count(*) from game where season = ? and status = \'FINAL\'', s);
    const champ = one(h, `select winner_team_id as w from playoff_series where id = ?`, `${s}-FINALS`)?.w;
    const series = num(h, 'select count(*) from playoff_series where season = ?', s);
    const row = num(h, 'select count(*) from season where season = ?', s);
    if (games !== rec.games || champ !== rec.champion || series !== rec.series || row !== 1) lost.push(`${s}: games ${games}/${rec.games} champ ${champ}/${rec.champion} series ${series}/${rec.series} row ${row}`);
  }
  add('champions_history_retained', lost.length === 0, `${ctx.history.size} completed seasons checked${lost.length ? `; lost: ${lost.join('; ')}` : ''}`);
  return checks;
}

/**
 * A digest of game outcomes, rosters, contracts, picks, ratings, injuries and the ledger. Host
 * bookkeeping (playtime, last played) lives in save_meta and is deliberately excluded.
 */
export function outcomesHash(h: SaveHandle): string {
  const hash = createHash('sha256');
  const feed = (label: string, sql: string) => {
    hash.update(`#${label}\n`);
    for (const r of h.sqlite.prepare(sql).raw().iterate() as Iterable<unknown[]>) hash.update(JSON.stringify(r) + '\n');
  };
  feed('date', 'select "current_date", day_index from save_meta');
  feed('season', 'select season, phase from season order by season');
  feed('game', 'select id, status, home_score, away_score, periods from game order by id');
  feed('series', 'select id, high_wins, low_wins, winner_team_id from playoff_series order by id');
  feed('contract', 'select id, player_id, team_id, type, mechanism, start_season, terminated_date from contract order by id');
  feed('contract_year', 'select id, team_id, season, base_salary, cap_hit, option_exercised from contract_year order by id');
  feed('roster', 'select player_id, team_id, slot_type from roster_slot order by player_id');
  feed('pick', 'select id, current_owner_id, resolved_pick_number, resolved_player_id from draft_pick order by id');
  feed('attrs', 'select player_id, attr_key, current, potential from player_attributes order by player_id, attr_key');
  feed('injury', 'select id, player_id, class, date_occurred, expected_return from injury order by id');
  feed('ledger', 'select id, type, team_id, date, player_ids, pick_ids from transaction_ledger order by id');
  feed('free_agent', 'select id, player_id, season, signed_contract_id from free_agent order by id');
  feed('offer_sheet', 'select id, player_id, offering_team_id, status from offer_sheet order by id');
  return hash.digest('hex');
}

/** League metrics read at a boundary. */
export function leagueSnapshot(h: SaveHandle) {
  const clock = saveClock(h);
  const books = teamBooks(h);
  const reader = new SaveReader(h);
  const counts = rosterCountsAt(h, clock.capSeason);
  const ratings = all(h, 'select id from team order by id').map(t => {
    const ids = all(h, `select player_id as p from roster_slot where team_id = ? and slot_type <> 'TWO_WAY'`, t.id).map(r => r.p as string);
    const ovr = [...reader.ratings(ids).values()].map(r => r.overall).sort((a, b) => b - a).slice(0, 8);
    return { teamId: t.id as string, top8: ovr.length ? ovr.reduce((a, b) => a + b, 0) / ovr.length : 0 };
  });
  return {
    ...clock,
    rosters: Object.fromEntries(counts),
    payroll: books.ok ? books.rows.map(r => ({ teamId: r.teamId, salary: r.salary, hardCap: r.hardCap })) : null,
    lines: books.ok ? { cap: books.lf.cap, floor: books.lf.floor, tax: books.lf.tax, apron1: books.lf.apron1, apron2: books.lf.apron2 } : null,
    ratings,
  };
}

export const tableCount = (h: SaveHandle, sql: string, ...p: unknown[]) => num(h, sql, ...p);
export const tableRows = (h: SaveHandle, sql: string, ...p: unknown[]) => all(h, sql, ...p);
