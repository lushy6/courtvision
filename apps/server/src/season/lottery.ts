import { savedMetaRow } from '../save/settingsMemo.js';
import { buildLeagueCalendar, nonLotteryOrder, runDraftLottery } from '@nba/cba';
import { deriveSeed, Rng } from '@nba/core';
import { draftPick, game, inboxMessage, lotteryResult, playoffSeries, saveMeta, season, team, type SaveHandle } from '@nba/schema';
import { and, asc, eq } from 'drizzle-orm';
import type { DraftLotteryDto } from '../api/types.js';
import { describeProtection, SaveReader } from '../save/readModel.js';
import { standings } from './views.js';
import { savedPickRights } from './pickRights.js';

function context(save: SaveHandle) {
  const s = save.db.select().from(season).orderBy(asc(season.season)).all().at(-1)!.season;
  const meta = savedMetaRow(save);
  const date = buildLeagueCalendar(s).keyDates.draftLottery;
  const result = save.db.select().from(lotteryResult).where(eq(lotteryResult.season, s)).get();
  return { s, meta, date, result };
}

/** The field comes from actual first-round participants, including the play-in winners. */
function playoffField(save: SaveHandle, s: number): Set<string> | null {
  const regular = save.db.select({ status: game.status }).from(game)
    .where(and(eq(game.season, s), eq(game.seasonType, 'REGULAR_SEASON'))).all();
  if (!regular.length || regular.some((g) => g.status !== 'FINAL')) return null;
  const firstRound = save.db.select().from(playoffSeries)
    .where(and(eq(playoffSeries.season, s), eq(playoffSeries.round, 'R1'))).all();
  const ids = new Set(firstRound.flatMap((p) => [p.highSeedTeamId, p.lowSeedTeamId]));
  return firstRound.length === 8 && ids.size === 16 ? ids : null;
}

/** `resolvedAt` keeps the history once corrected save data lets the lottery be drawn. */
export interface LotteryBlock { version: 1; season: number; date: string; reason: string; resolvedAt?: string }

/** A persisted, still-active reason the lottery cannot be drawn for this season. */
export function savedLotteryBlock(save: SaveHandle, s: number): LotteryBlock | null {
  const block = lotteryBlockRecord(save, s);
  return block && !block.resolvedAt ? block : null;
}

/** The block record including resolved history. */
export function lotteryBlockRecord(save: SaveHandle, s: number): LotteryBlock | null {
  const blocks = save.db.select().from(saveMeta).get()!.settings.draftLotteryBlocked as Record<string, LotteryBlock> | undefined;
  return blocks?.[s]?.version === 1 ? blocks[s]! : null;
}

function orderProblem(s: number, order: readonly string[], picks: { id: string; originalOwnerId: string }[]): string | null {
  if (order.length !== 30) return `The lottery produced ${order.length} first-round positions instead of 30.`;
  const counts = order.map((id) => [id, picks.filter((p) => p.originalOwnerId === id)] as const);
  const missing = counts.filter(([, rows]) => rows.length === 0).map(([id]) => id);
  const duplicate = counts.filter(([, rows]) => rows.length > 1).map(([id, rows]) => `${id} (${rows.map((r) => r.id).join(', ')})`);
  const extra = picks.filter((p) => !order.includes(p.originalOwnerId)).map((p) => p.id);
  if (!missing.length && !duplicate.length && !extra.length && picks.length === 30) return null;
  return [`The ${s + 1} first-round order cannot be assigned from this save's pick records.`,
    missing.length ? `No active first-round record for: ${missing.join(', ')}.` : '',
    duplicate.length ? `More than one active record for: ${duplicate.join('; ')}.` : '',
    extra.length ? `Records for teams outside the order: ${extra.join(', ')}.` : ''].filter(Boolean).join(' ');
}

/** One atomic write: the reason (other settings preserved) and a stable, once-only announcement. */
function blockLottery(save: SaveHandle, s: number, date: string, reason: string): void {
  save.sqlite.transaction(() => {
    const meta = save.db.select().from(saveMeta).get()!;
    const blocks = (meta.settings.draftLotteryBlocked ?? {}) as Record<string, LotteryBlock>;
    save.db.update(saveMeta).set({ settings: { ...meta.settings, draftLotteryBlocked: { ...blocks, [s]: { version: 1, season: s, date, reason } } } }).run();
    save.db.insert(inboxMessage).values({ id: `lottery-blocked-${s}`, date, category: 'LEAGUE', from: 'League office', subject: `${s + 1} draft lottery could not be held`,
      body: `${reason}\n\nNo lottery was drawn and no draft position was assigned. The ${s + 1} draft stays unresolved until the save data is corrected.`, actions: [], read: false, resolved: false })
      .onConflictDoNothing().run();
  })();
}

/** Calendar event; existing saves catch up on initialization. Reading the view never draws. */
export function progressDraftLottery(save: SaveHandle, date: string): boolean {
  // Take the write lock before reading the expected state (no result, no block, complete records).
  return save.sqlite.transaction(() => drawDraftLottery(save, date)).immediate();
}

function drawDraftLottery(save: SaveHandle, date: string): boolean {
  const c = context(save);
  if (c.result || date < c.date) return false;
  // A block is re-evaluated on every progression/open; corrected records let the same seeded draw happen.
  const block = savedLotteryBlock(save, c.s);
  const field = playoffField(save, c.s);
  if (!field) return false;
  const entries = standings(save).conferences.flatMap((conf) => conf.rows);
  const lottery = runDraftLottery(entries.filter((t) => !field.has(t.teamId)), new Rng(deriveSeed(c.meta.saveSeed, 'draft-lottery', c.s)));
  const order = [...lottery.order, ...nonLotteryOrder(entries.filter((t) => field.has(t.teamId)), new Rng(deriveSeed(c.meta.saveSeed, 'draft-playoff-order', c.s)))];
  const picks = save.db.select().from(draftPick)
    .where(and(eq(draftPick.draftYear, c.s + 1), eq(draftPick.round, 1), eq(draftPick.extinguished, false))).all();
  // Imported rights that cannot support a complete order block the draw instead of failing the save.
  const problem = orderProblem(c.s, order, picks);
  if (problem) {
    if (!block) blockLottery(save, c.s, date, problem);
    return false;
  }
  const names = new Map(save.db.select().from(team).all().map((t) => [t.id, `${t.city} ${t.name}`]));
  const ties: { teamIds: string[]; winnerId: string; method: string }[] = [];
  const used = new Set<string>();
  for (const seed of lottery.seeds) {
    if (!seed.tiebreakDrawn || used.has(seed.teamId)) continue;
    const record = entries.find((r) => r.teamId === seed.teamId)!;
    const tied = lottery.seeds.filter((t) => {
      const r = entries.find((e) => e.teamId === t.teamId)!;
      return r.wins * (record.wins + record.losses) === record.wins * (r.wins + r.losses);
    }).map((t) => t.teamId);
    tied.forEach((id) => used.add(id));
    ties.push({ teamIds: tied, winnerId: tied[0]!, method: 'Seeded drawing; tied teams split combinations' });
  }
  save.sqlite.transaction(() => {
    save.db.insert(lotteryResult).values({ season: c.s, seeds: lottery.seeds.map((t) => t.teamId), combos: lottery.seeds.map((t) => t.combos), draws: lottery.draws.map((d) => d.balls), finalOrder: lottery.order, tieBreaks: ties }).run();
    order.forEach((id, index) => save.db.update(draftPick).set({ resolvedPickNumber: index + 1 })
      .where(eq(draftPick.id, picks.find((p) => p.originalOwnerId === id)!.id)).run());
    save.db.insert(inboxMessage).values({
      id: `lottery-${c.s}`, date, category: 'LEAGUE', from: 'League office', subject: `${c.s + 1} draft lottery: the order is set`,
      body: `The first four draft positions belong to:\n${order.slice(0, 4).map((id, i) => `${i + 1}. ${names.get(id)}`).join('\n')}\n\nThese are original-team positions. Traded-pick protections and swap rights still need to be resolved. See Draft lottery for the full first-round order.`,
      actions: [], read: false, resolved: false,
    }).run();
    if (block) {
      const meta = save.db.select().from(saveMeta).get()!;
      const blocks = (meta.settings.draftLotteryBlocked ?? {}) as Record<string, LotteryBlock>;
      save.db.update(saveMeta).set({ settings: { ...meta.settings, draftLotteryBlocked: { ...blocks, [c.s]: { ...block, resolvedAt: date } } } }).run();
      save.db.insert(inboxMessage).values({ id: `lottery-unblocked-${c.s}`, date, category: 'LEAGUE', from: 'League office', subject: `${c.s + 1} draft lottery unblocked`,
        body: `The pick records that blocked the ${c.s + 1} draft lottery are now complete (previously: ${block.reason}) The lottery has been held with its original seed.`,
        actions: [], read: false, resolved: false }).run();
    }
  })();
  return true;
}

export function draftLotteryView(save: SaveHandle): DraftLotteryDto {
  const { s, meta, date, result } = context(save);
  const records = standings(save).conferences.flatMap((c) => c.rows);
  const teams = new Map(save.db.select().from(team).all().map((t) => [t.id, `${t.city} ${t.name}`]));
  const picks = new SaveReader(save).allPicks().filter((p) => p.draftYear === s + 1 && p.round === 1);
  const positions = save.db.select().from(draftPick).where(and(eq(draftPick.draftYear, s + 1), eq(draftPick.round, 1))).all();
  const rights = savedPickRights(save, s);
  const resolved = rights?.entries.filter((e) => e.status !== 'PENDING').length ?? 0;
  const block = result ? null : savedLotteryBlock(save, s);
  return {
    season: s, draftYear: s + 1, lotteryDate: date, userTeamId: meta.userTeamId,
    status: result ? 'COMPLETE' : playoffField(save, s) ? 'SCHEDULED' : 'WAITING_FOR_FIELD',
    ...(block ? { blockedReason: block.reason } : {}),
    rights: { status: !result ? 'WAITING_FOR_LOTTERY' : !rights ? 'MISSING_SOURCE' : resolved === 30 ? 'COMPLETE' : 'PARTIAL', resolved, pending: result ? 30 - resolved : 0,
      ...(rights?.blocked ? { blockedReason: rights.blocked } : {}) },
    seeds: result ? result.seeds.map((id, i) => ({ teamId: id, name: teams.get(id)!, seed: i + 1, combinations: result.combos[i]!, wins: records.find((r) => r.teamId === id)!.wins, losses: records.find((r) => r.teamId === id)!.losses, pickNumber: result.finalOrder.indexOf(id) + 1 })) : [],
    firstRound: result ? positions.filter((p) => !p.extinguished && p.resolvedPickNumber !== null).sort((a, b) => a.resolvedPickNumber! - b.resolvedPickNumber!).map((p) => ({
      pickNumber: p.resolvedPickNumber!, originalOwnerId: p.originalOwnerId, originalTeamName: teams.get(p.originalOwnerId)!,
      currentOwnerId: p.currentOwnerId, currentTeamName: teams.get(p.currentOwnerId)!, protection: describeProtection(picks.find((x) => x.id === p.id)!),
      rightsStatus: rights?.entries.find((e) => e.pickId === p.id)?.status ?? 'PENDING',
      rightsReason: rights?.entries.find((e) => e.pickId === p.id)?.reason ?? 'Pick-source evidence is missing or incompatible. Ownership cannot be resolved safely.',
    })) : [],
  };
}
