import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LeagueFile } from '@nba/league-import';
import { draftPick, inboxMessage, lotteryResult, openSaveDb, pickProtection, saveMeta, season, type SaveHandle } from '@nba/schema';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { resolveFirstRoundRights, savedPickRights } from './pickRights.js';
import { readPickRightsContext } from './pickRightsContext.js';
import { savedPickSource } from '../save/pickSource.js';

/**
 * 2G multi-season materialization acceptance. ARRANGED-TEST-HISTORY: draft orders and lottery results below
 * are arranged (not natural simulation), and the X->Y ladder is a FICTIONAL protection chain written onto an
 * otherwise unencumbered first. Every draft boundary runs the real rights service.
 */
const hasLeague = existsSync(DEFAULT_LEAGUE);
const league = hasLeague ? JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile : undefined as never;
const dir = mkdtempSync(join(tmpdir(), 'nba-2g-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(!hasLeague)('2G pick-rights ladder across repeated draft boundaries', () => {
  const saves: SaveHandle[] = [];
  afterEach(() => { for (const s of saves.splice(0)) s.close(); });
  const pick = (s: SaveHandle, id: string) => s.db.select().from(draftPick).where(eq(draftPick.id, id)).get()!;
  const rows = (s: SaveHandle) => s.db.select().from(draftPick).all();

  /** Free seconds: own, unprotected, and outside every round-2 source note of their draft. */
  function secondsOf(s: SaveHandle, t: string) {
    const prot = new Set(s.db.select().from(pickProtection).all().map(p => p.pickId)), notes = savedPickSource(s)?.conditions ?? [];
    const years = [2029, 2030, 2031, 2032, 2033].filter(y => { const p = pick(s, `${y}-R2-${t}`); return p && p.currentOwnerId === t && !prot.has(p.id); });
    const touched = (y: number) => notes.some(n => n.round === 2 && n.draftYear === y && ((n.kind === 'FALLBACK' || n.kind === 'CONDITION')
      ? n.modelledPickId === `${y}-R2-${t}` || n.originalOwnerId === t : n.originalOwnerId === t || n.involvedTeamIds.includes(t)));
    return { free: years.filter(y => !touched(y)), conditioned: years.filter(touched) };
  }
  /** An original whose 2027-2029 firsts are its own, unprotected, outside every sourced rule/note, with two free seconds. */
  function clean(s: SaveHandle): string {
    const all = rows(s), prot = new Set(s.db.select().from(pickProtection).all().map(p => p.pickId));
    const own = (id: string, t: string) => { const p = all.find(p => p.id === id); return p !== undefined && p.currentOwnerId === t && !prot.has(p.id); };
    const ctx = readPickRightsContext(s, { fromYear: 2027, toYear: 2030 }), notes = savedPickSource(s)?.conditions ?? [];
    const involved = new Set([...ctx.distributions.flatMap(d => [...d.rule.expectedHolders, ...d.rule.awards.flatMap(a => ('toTeamId' in a ? [a.toTeamId] : [])),
      ...d.rule.assets.flatMap(a => ('pickId' in a ? [a.pickId.split('-').at(-1)!] : []))]),
      ...ctx.exchanges.flatMap(e => [e.rule.holderTeamId, ...e.rule.pickIds.map(id => id.split('-').at(-1)!)]),
    ]);
    // Same predicate the rights service uses for a conditioned pick (FALLBACK/CONDITION attach to the named obligation).
    const hit = (t: string, y: number, r: number) => notes.some(n => n.draftYear === y && n.round === r && ((n.kind === 'FALLBACK' || n.kind === 'CONDITION')
      ? n.modelledPickId === `${y}-R${r}-${t}` || n.originalOwnerId === t : n.originalOwnerId === t || n.involvedTeamIds.includes(t)));
    for (const t of new Set(all.map(p => p.originalOwnerId))) if ([2027, 2028].some(y => hit(t, y, 1))) involved.add(t);
    const t = [...new Set(all.map(p => p.originalOwnerId))].sort()
      .find(t => [2027, 2028, 2029].every(y => own(`${y}-R1-${t}`, t)) && !involved.has(t) && secondsOf(s, t).free.length >= 2);
    if (!t) throw new Error('fixture: no unencumbered original team in the seeded league');
    return t;
  }
  /** Arrange draft `year` (season year-1): order with `x` at `slot`, lottery result, phase and date. */
  function arrange(s: SaveHandle, year: number, x: string, slot: number) {
    const sea = year - 1;
    if (!s.db.select().from(season).where(eq(season.season, sea)).get()) s.db.insert(season).values({ season: sea, phase: 'POST_FINALS_PRE_DRAFT' }).run();
    else s.db.update(season).set({ phase: 'POST_FINALS_PRE_DRAFT' }).where(eq(season.season, sea)).run();
    s.db.update(saveMeta).set({ currentDate: `${year}-06-10` }).run();
    const ids = s.db.select().from(draftPick).where(and(eq(draftPick.draftYear, year), eq(draftPick.round, 1), eq(draftPick.extinguished, false))).all()
      .map(p => p.originalOwnerId).filter(t => t !== x).sort();
    const order = [...ids.slice(0, slot - 1), x, ...ids.slice(slot - 1)];
    order.forEach((t, i) => s.db.update(draftPick).set({ resolvedPickNumber: i + 1 }).where(and(eq(draftPick.draftYear, year), eq(draftPick.round, 1), eq(draftPick.originalOwnerId, t))).run());
    s.db.insert(lotteryResult).values({ season: sea, seeds: order.slice(0, 14), combos: [], draws: [], finalOrder: order.slice(0, 14), tieBreaks: [] }).run();
  }
  /** X's 2027 first owed to creditor Y: top-4 protected -> 2028 top-10 -> fallback (two specified seconds or extinction). */
  function world(fallback: 'CONVERT_TO_SECONDS' | 'EXTINGUISH' = 'CONVERT_TO_SECONDS', path = ':memory:', opts: { seconds?: number[] } = {}) {
    const s = createSaveFromLeague(path, league, { name: '2g', saveSeed: 27 }); saves.push(s);
    const x = clean(s), y = [...new Set(rows(s).map(p => p.originalOwnerId))].sort().find(t => t !== x)!;
    const seconds = opts.seconds ?? secondsOf(s, x).free.slice(0, 2);
    s.db.update(draftPick).set({ currentOwnerId: y }).where(eq(draftPick.id, `2027-R1-${x}`)).run();
    s.db.insert(pickProtection).values([
      { id: `2027-R1-${x}#0`, pickId: `2027-R1-${x}`, seq: 0, year: 2027, kind: 'TOP_N', rangeMin: 1, rangeMax: 4, fallback: 'ROLLOVER', fallbackTarget: null },
      { id: `2027-R1-${x}#1`, pickId: `2027-R1-${x}`, seq: 1, year: 2028, kind: 'TOP_N', rangeMin: 1, rangeMax: 10, fallback, fallbackTarget: fallback === 'CONVERT_TO_SECONDS' ? seconds.join(',') : null },
    ] as never).run();
    return { s, x, y, seconds };
  }
  const firsts = (s: SaveHandle, year: number) => s.db.select().from(draftPick).where(and(eq(draftPick.draftYear, year), eq(draftPick.round, 1))).all();

  it('protected twice: 2027 retained -> 2028 top-10 obligation on the existing row -> 2028 retained -> two seconds; idempotent', () => {
    const { s, x, y, seconds } = world();
    arrange(s, 2027, x, 3);
    expect(resolveFirstRoundRights(s)).toBe(true);
    expect(pick(s, `2027-R1-${x}`)).toMatchObject({ currentOwnerId: x, extinguished: false });
    expect(pick(s, `2028-R1-${x}`)).toMatchObject({ currentOwnerId: y, chainParentId: `2027-R1-${x}` });
    expect(firsts(s, 2028)).toHaveLength(30);
    expect(new Set(firsts(s, 2028).map(p => p.originalOwnerId)).size).toBe(30);
    const after2027 = rows(s);
    expect(resolveFirstRoundRights(s)).toBe(false);
    expect(rows(s)).toEqual(after2027);

    arrange(s, 2028, x, 7);
    expect(resolveFirstRoundRights(s)).toBe(true);
    expect(pick(s, `2028-R1-${x}`)).toMatchObject({ currentOwnerId: x });
    expect(seconds.map(yr => pick(s, `${yr}-R2-${x}`).currentOwnerId)).toEqual([y, y]);
    expect(pick(s, `2029-R1-${x}`)).toMatchObject({ currentOwnerId: x });
    expect(rows(s).length).toBe(after2027.length);
    expect(s.db.select().from(inboxMessage).all().filter(m => m.id.startsWith('pick-rights-')).map(m => m.id).sort()).toEqual(['pick-rights-2026', 'pick-rights-2027']);
    const after2028 = rows(s);
    expect(resolveFirstRoundRights(s)).toBe(false);
    expect(rows(s)).toEqual(after2028);
  });

  it('outside the second protection the rolled first conveys; the EXTINGUISH branch ends the obligation', () => {
    const a = world();
    arrange(a.s, 2027, a.x, 2); expect(resolveFirstRoundRights(a.s)).toBe(true);
    arrange(a.s, 2028, a.x, 12);
    expect(resolveFirstRoundRights(a.s)).toBe(true);
    expect(pick(a.s, `2028-R1-${a.x}`)).toMatchObject({ currentOwnerId: a.y, conveyed: true });
    expect(a.seconds.map(yr => pick(a.s, `${yr}-R2-${a.x}`).currentOwnerId)).toEqual([a.x, a.x]);

    const b = world('EXTINGUISH');
    arrange(b.s, 2027, b.x, 1); expect(resolveFirstRoundRights(b.s)).toBe(true);
    arrange(b.s, 2028, b.x, 10);
    expect(resolveFirstRoundRights(b.s)).toBe(true);
    expect(pick(b.s, `2028-R1-${b.x}`)).toMatchObject({ currentOwnerId: b.x });
    expect([pick(b.s, `2029-R2-${b.x}`).currentOwnerId, pick(b.s, `2029-R1-${b.x}`).currentOwnerId]).toEqual([b.x, b.x]);
    expect(savedPickRights(b.s, 2027)!.entries.find(e => e.pickId === `2028-R1-${b.x}`)).toBeTruthy();
  });

  it('survives reopening between boundaries and rolls the second boundary back on a late failure', () => {
    const path = join(dir, 'ladder.sqlite');
    const w = world('CONVERT_TO_SECONDS', path);
    arrange(w.s, 2027, w.x, 4); expect(resolveFirstRoundRights(w.s)).toBe(true);
    w.s.close(); saves.splice(saves.indexOf(w.s), 1);
    const s = openSaveDb(path); saves.push(s);
    expect(pick(s, `2028-R1-${w.x}`)).toMatchObject({ currentOwnerId: w.y, chainParentId: `2027-R1-${w.x}` });
    arrange(s, 2028, w.x, 9);
    const before = rows(s);
    s.sqlite.exec("CREATE TRIGGER fail_2g BEFORE INSERT ON inbox_message WHEN NEW.id='pick-rights-2027' BEGIN SELECT RAISE(ABORT,'injected 2G failure'); END");
    expect(() => resolveFirstRoundRights(s)).toThrow(/injected 2G failure/);
    expect(rows(s)).toEqual(before);
    s.sqlite.exec('DROP TRIGGER fail_2g');
    expect(resolveFirstRoundRights(s)).toBe(true);
    expect(w.seconds.map(yr => pick(s, `${yr}-R2-${w.x}`).currentOwnerId)).toEqual([w.y, w.y]);
  });

  it('negative: a source-conditioned or occupied fallback second keeps the obligation PENDING with no writes', () => {
    const probe = world(); const cond = secondsOf(probe.s, probe.x).conditioned;
    const w = world('CONVERT_TO_SECONDS', ':memory:', { seconds: cond.length ? [cond[0]!, probe.seconds[0]!] : [probe.seconds[0]!, probe.seconds[0]! + 10] });
    if (!cond.length) w.s.db.update(draftPick).set({ currentOwnerId: w.y }).where(eq(draftPick.id, `${w.seconds[0]}-R2-${w.x}`)).run();
    arrange(w.s, 2027, w.x, 2); expect(resolveFirstRoundRights(w.s)).toBe(true);
    arrange(w.s, 2028, w.x, 5);
    const before = rows(w.s).filter(p => p.round === 2);
    resolveFirstRoundRights(w.s);
    expect(savedPickRights(w.s, 2027)!.entries.find(e => e.pickId === `2028-R1-${w.x}`)).toMatchObject({ status: 'PENDING' });
    expect(rows(w.s).filter(p => p.round === 2)).toEqual(before);
  });
});
