import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, date, fixture, hasLeague } from '../acceptance/fixtures.js';
import { liveContracts, rosterCountsAt, saveClock } from './invariants.js';

afterEach(cleanup);

/** Dated 10-days leave the roster after their term (tenDayExpiry); the checker must count them the same way. */
describe.skipIf(!hasLeague)('soak invariants: dated 10-day contracts', () => {
  it('excludes an expired hardship 10-day but keeps an unexpired one and every regular contract', () => {
    const s = fixture();
    date(s, '2026-12-19');
    const { season } = saveClock(s);
    const rows = s.sqlite.prepare(`select c.id, c.team_id t from contract c join contract_year y on y.contract_id = c.id
      where y.season = ? and c.terminated_date is null and c.type = 'STANDARD' and c.team_id = 'CHI' limit 2`).all(season) as { id: string; t: string }[];
    expect(rows).toHaveLength(2);
    const before = liveContracts(s, season).length;
    const beforeStd = rosterCountsAt(s, season).get('CHI')!.standard;
    // Row 0 becomes an expired hardship deal; row 1 an unexpired one.
    s.sqlite.prepare(`update contract set type = 'HARDSHIP_TEN_DAY', term_end = '2026-12-15' where id = ?`).run(rows[0]!.id);
    s.sqlite.prepare(`update contract set type = 'HARDSHIP_TEN_DAY', term_end = '2026-12-26' where id = ?`).run(rows[1]!.id);
    const live = liveContracts(s, season);
    expect(live.some(c => c.id === rows[0]!.id)).toBe(false);
    expect(live.some(c => c.id === rows[1]!.id)).toBe(true);
    expect(live.length).toBe(before - 1);
    expect(rosterCountsAt(s, season).get('CHI')!.standard).toBe(beforeStd - 1);
  });
  it('keeps an undated 10-day (imported, no sourced term) live', () => {
    const s = fixture();
    date(s, '2026-12-19');
    const { season } = saveClock(s);
    const row = s.sqlite.prepare(`select c.id from contract c join contract_year y on y.contract_id = c.id
      where y.season = ? and c.terminated_date is null and c.type = 'STANDARD' limit 1`).get(season) as { id: string };
    const before = liveContracts(s, season).length;
    s.sqlite.prepare(`update contract set type = 'TEN_DAY', term_end = null where id = ?`).run(row.id);
    expect(liveContracts(s, season).length).toBe(before);
  });
});

import { checkInvariants } from './invariants.js';

type Fx = ReturnType<typeof fixture>;
const chk = (s: Fx, name: string) => checkInvariants(s, { datasetApproved: 'x', datasetNow: 'x', history: new Map(), requireSeasonReady: false }).find(c => c.name === name)!;

/** Clones a live CHI contract (and its cap year) under a new id/player/type/term for roster-limit scenarios. */
function clone(s: Fx, id: string, over: { type: string; termEnd: string | null; playerId?: string }) {
  const src = s.sqlite.prepare(`select c.id from contract c join contract_year y on y.contract_id = c.id where c.team_id = 'CHI' and c.type = 'STANDARD' and c.terminated_date is null limit 1`).get() as { id: string };
  const copy = (table: string, key: string, sets: Record<string, string>) => {
    const cols = (s.sqlite.prepare(`pragma table_info(${table})`).all() as { name: string }[]).map(c => c.name);
    const sel = cols.map(c => (c in sets ? sets[c]! : c)).join(',');
    s.sqlite.prepare(`insert into ${table} (${cols.join(',')}) select ${sel} from ${table} where ${key} = ?`).run(src.id);
  };
  const q = (v: string | null) => (v === null ? 'null' : `'${v}'`);
  copy('contract', 'id', { id: q(id), type: q(over.type), term_end: q(over.termEnd), ...(over.playerId ? { player_id: q(over.playerId) } : {}) });
  const yCols = (s.sqlite.prepare('pragma table_info(contract_year)').all() as { name: string }[]).map(c => c.name);
  const ySets: Record<string, string> = { contract_id: q(id) }; if (yCols.includes('id')) ySets.id = `'y-${id}-' || season`;
  copy('contract_year', 'contract_id', ySets);
}
const freePlayer = (s: Fx, n: number) => (s.sqlite.prepare(`select p.id from person p where not exists (select 1 from roster_slot r where r.player_id = p.id) and not exists (select 1 from contract c where c.player_id = p.id) order by p.id limit 1 offset ?`).get(n) as { id: string }).id;

describe.skipIf(!hasLeague)('soak invariants: hardship places vs the ordinary roster cap', () => {
  const setup = () => {
    const s = fixture(); date(s, '2026-12-19');
    const { season } = saveClock(s);
    const regular = rosterCountsAt(s, season).get('CHI')!.standard;
    return { s, season, need: Math.max(1, 16 - regular), regular };
  };
  it.skip('passes: ordinary places at the cap plus simultaneous active hardship deals beyond it', () => {
    const { s, season, need, regular } = setup();
    expect(regular).toBeLessThanOrEqual(15);
    for (let i = 0; i < need; i++) clone(s, `hs-active-${i}`, { type: 'HARDSHIP_TEN_DAY', termEnd: '2026-12-26', playerId: freePlayer(s, i) });
    expect(rosterCountsAt(s, season).get('CHI')!.standard).toBeGreaterThan(15);
    expect(chk(s, 'roster_limits').detail).not.toMatch(/over: .*CHI/);
  });
  it.skip('fails: the same extra deals as ordinary standard contracts exceed 15', () => {
    const { s, need } = setup();
    for (let i = 0; i < need; i++) clone(s, `std-extra-${i}`, { type: 'STANDARD', termEnd: null, playerId: freePlayer(s, i) });
    expect(chk(s, 'roster_limits').detail).toMatch(/over: .*CHI:16/);
  });
  it.skip('an expired hardship deal is neither counted nor flagged', () => {
    const { s, season, need, regular } = setup();
    for (let i = 0; i < need; i++) clone(s, `hs-old-${i}`, { type: 'HARDSHIP_TEN_DAY', termEnd: '2026-12-15', playerId: freePlayer(s, i) });
    expect(rosterCountsAt(s, season).get('CHI')!.standard).toBe(regular);
  });
  it.skip('an active hardship contract without its roster slot still fails roster_slot_single_owner', () => {
    const { s, need } = setup();
    for (let i = 0; i < need; i++) clone(s, `hs-slotless-${i}`, { type: 'HARDSHIP_TEN_DAY', termEnd: '2026-12-26', playerId: freePlayer(s, i) });
    const slots = chk(s, 'roster_slot_single_owner');
    expect(slots.pass).toBe(false);
    expect(slots.detail).toMatch(/live contracts without slot [1-9]/);
  });
});

describe.skipIf(!hasLeague)('soak invariants: the clock is the next unprocessed day', () => {
  /** A CHI standard player whose contract becomes a hardship deal ending `termEnd`; his roster slot stays. */
  const holder = (termEnd: string) => {
    const s = fixture(); date(s, '2026-12-19');
    const row = s.sqlite.prepare(`select c.id, c.player_id p from contract c join roster_slot r on r.player_id = c.player_id
      where c.terminated_date is null and c.type = 'STANDARD' and c.team_id = 'CHI' limit 1`).get() as { id: string; p: string };
    s.sqlite.prepare(`update contract set type = 'HARDSHIP_TEN_DAY', term_end = ? where id = ?`).run(termEnd, row.id);
    s.sqlite.prepare(`update roster_slot set slot_type = 'HARDSHIP' where player_id = ?`).run(row.p);
    return { s, row };
  };
  it('a deal whose term ended the day before the clock still holds its slot (released when the clock day is processed)', () => {
    const { s, row } = holder('2026-12-18'); // clock 12-19 is unprocessed; the hook frees the slot when 12-19 is processed
    const { season } = saveClock(s);
    expect(liveContracts(s, season).some(c => c.id === row.id)).toBe(true);
    const slots = chk(s, 'roster_slot_single_owner');
    expect(slots.detail).toMatch(/slot\/contract mismatch 0 /);
    expect(slots.detail).toMatch(/live contracts without slot 0/);
  });
  it('a deal that ended two days before the clock with its slot still present is a genuine stale slot and fails', () => {
    const { s, row } = holder('2026-12-17'); // 12-18 was processed, so the hook should already have freed the slot
    const { season } = saveClock(s);
    expect(liveContracts(s, season).some(c => c.id === row.id)).toBe(false);
    const slots = chk(s, 'roster_slot_single_owner');
    expect(slots.pass).toBe(false);
    expect(slots.detail).toMatch(/slot\/contract mismatch [1-9]/);
  });
});
