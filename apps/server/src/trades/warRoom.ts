import { and, desc, eq } from 'drizzle-orm';
import { buildLeagueCalendar, type Trade } from '@nba/cba';
import { draftPick, saveMeta, season, type SaveHandle } from '@nba/schema';
import { standings } from '../season/views.js';
import { inspect, TradeError } from '../transactions/tradeService.js';
import { searchOffers, type FinderAsset } from './finder.js';
import { tradeMarketView } from './market.js';

/**
 * P11-2 Trade Deadline War Room. On deadline day the afternoon runs in 15-minute ticks (12:00–3:00 PM).
 * Contenders (win pct ≥ .550) bid on the user's ON_THE_BLOCK assets through the same bounded finder search
 * and legality/acceptance checks as a manual proposal. From 2:15 PM, when two or more contenders hold bids on
 * one asset, each adds its earliest committable second-round pick as a sweetener. Interest is seeded from
 * the save seed, so a replayed deadline produces the same bids. Pick protections are never loosened: the
 * finder only proposes picks as saved. Bids are ordinary proposals; the user accepts one through the normal
 * trade commit path, which re-validates against the saved state.
 */

export const WAR_ROOM_TICKS = 12;
export const CONTENDER_PCT = 0.55;
export const ESCALATION_TICK = 9;

export interface WarRoomBid { tick: number; teamId: string; asset: FinderAsset; proposal: Trade; sweetened: boolean }
export interface WarRoomState { version: 1; season: number; date: string; tick: number; bids: WarRoomBid[] }
export interface WarRoomDto {
  open: boolean;
  deadline: string;
  date: string;
  tick: number;
  clock: string;
  closed: boolean;
  contenders: string[];
  block: FinderAsset[];
  bids: WarRoomBid[];
  note: string;
}

const key = (a: FinderAsset) => `${a.kind}:${a.assetId}`;
export const warRoomClock = (tick: number) => {
  const m = 12 * 60 + tick * 15;
  const h = Math.floor(m / 60);
  return `${h > 12 ? h - 12 : h}:${String(m % 60).padStart(2, '0')} PM`;
};

/** FNV-1a: stable per (seed, season, tick, team). */
function interest(seed: number, s: number, tick: number, teamId: string): number {
  let h = 2166136261;
  for (const c of `${seed}:${s}:${tick}:${teamId}`) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
  return (h >>> 0) % 4;
}

function context(save: SaveHandle) {
  const meta = save.db.select().from(saveMeta).get()!;
  const s = save.db.select().from(season).orderBy(desc(season.season)).get()!.season;
  const deadline = buildLeagueCalendar(s).keyDates.tradeDeadline;
  const raw = (meta.settings as { warRoom?: WarRoomState }).warRoom;
  const state: WarRoomState = raw?.version === 1 && raw.season === s && raw.date === deadline
    ? raw : { version: 1, season: s, date: deadline, tick: 0, bids: [] };
  return { meta, s, deadline, state, open: meta.currentDate === deadline && !!meta.userTeamId };
}

function contenders(save: SaveHandle, user: string): string[] {
  return standings(save).conferences.flatMap((c) => c.rows)
    .filter((r) => r.teamId !== user && r.wins + r.losses > 0 && r.pct >= CONTENDER_PCT)
    .map((r) => r.teamId).sort();
}

function blockAssets(save: SaveHandle, user: string): FinderAsset[] {
  return tradeMarketView(save).tags.filter((t) => t.teamId === user && t.status === 'ON_THE_BLOCK')
    .map((t) => ({ kind: t.kind, assetId: t.assetId }));
}

export function warRoomView(save: SaveHandle): WarRoomDto {
  const { meta, deadline, state, open } = context(save);
  const user = meta.userTeamId ?? '';
  return {
    open, deadline, date: meta.currentDate, tick: state.tick, clock: warRoomClock(state.tick),
    closed: state.tick >= WAR_ROOM_TICKS,
    contenders: open ? contenders(save, user) : [],
    block: open ? blockAssets(save, user) : [],
    bids: state.bids,
    note: 'Contenders (.550 or better) bid on assets you mark On the Block. Every bid passes the same legality and acceptance checks as a manual trade; accepting one re-validates it. From 2:15 PM competing contenders add second-round picks. Pick protections are never changed.',
  };
}

/** Earliest committable sweetener: the bidder's own second-round pick added to its offer. */
function sweeten(save: SaveHandle, bid: WarRoomBid, user: string): WarRoomBid | undefined {
  const picks = save.db.select().from(draftPick)
    .where(and(eq(draftPick.currentOwnerId, bid.teamId), eq(draftPick.round, 2))).all()
    .filter((p) => !p.extinguished && !p.frozenPermanent && !p.penaltyMoveToEnd
      && !bid.proposal.assets.some((a) => a.kind === 'PICK' && a.pickId === p.id))
    .sort((a, b) => a.draftYear - b.draftYear || a.id.localeCompare(b.id));
  for (const p of picks.slice(0, 3)) {
    const proposal: Trade = { ...bid.proposal, assets: [...bid.proposal.assets, { kind: 'PICK', pickId: p.id, from: bid.teamId, to: user }] };
    if (inspect(save, proposal, { version: false }).preview.committable) return { ...bid, proposal, sweetened: true };
  }
  return undefined;
}

export function warRoomTick(save: SaveHandle): WarRoomDto {
  return save.sqlite.transaction(() => {
    const { meta, s, state, open } = context(save);
    const user = meta.userTeamId;
    if (!open || !user) throw new TradeError(409, 'WAR_ROOM_CLOSED', 'The war room opens on trade deadline day.');
    if (state.tick >= WAR_ROOM_TICKS) throw new TradeError(409, 'WAR_ROOM_CLOSED', 'The 3:00 PM deadline has passed.');
    const tick = state.tick + 1;
    const owned = new Set(blockAssets(save, user).map(key));
    // Drop bids whose asset left the block or whose proposal no longer passes.
    let bids = state.bids.filter((b) => owned.has(key(b.asset)) && inspect(save, b.proposal, { version: false }).preview.committable);
    for (const team of contenders(save, user)) {
      if (interest(meta.saveSeed, s, tick, team) !== 0) continue;
      for (const asset of blockAssets(save, user).slice(0, 3)) {
        if (bids.some((b) => b.teamId === team && key(b.asset) === key(asset))) continue;
        const offer = searchOffers(save, { mode: 'SHOP', assets: [asset] }, [team]).offers[0];
        if (offer) bids.push({ tick, teamId: team, asset, proposal: offer.proposal, sweetened: false });
      }
    }
    if (tick >= ESCALATION_TICK) {
      bids = bids.map((b) => {
        const rivals = new Set(bids.filter((x) => key(x.asset) === key(b.asset)).map((x) => x.teamId));
        return !b.sweetened && rivals.size >= 2 ? sweeten(save, { ...b, tick }, user) ?? b : b;
      });
    }
    bids.sort((a, b) => key(a.asset).localeCompare(key(b.asset)) || a.tick - b.tick || a.teamId.localeCompare(b.teamId));
    const next: WarRoomState = { ...state, tick, bids };
    save.db.update(saveMeta).set({ settings: { ...meta.settings, warRoom: next } }).where(eq(saveMeta.id, meta.id)).run();
    return warRoomView(save);
  }).immediate();
}
