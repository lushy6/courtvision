import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, date, fixture, hasLeague } from '../acceptance/fixtures.js';
import { expireDatedTenDays } from './tenDayExpiry.js';

afterEach(cleanup);

/** One CHI standard player turned into a hardship 10-day holder with a HARDSHIP slot; returns his ids. */
function hardshipHolder(s: ReturnType<typeof fixture>, termEnd: string) {
  const row = s.sqlite.prepare(`select c.id, c.player_id p, c.team_id t from contract c join roster_slot r on r.player_id = c.player_id
    where c.terminated_date is null and c.type = 'STANDARD' and c.team_id = 'CHI' limit 1`).get() as { id: string; p: string; t: string };
  s.sqlite.prepare(`update contract set type = 'HARDSHIP_TEN_DAY', term_end = ? where id = ?`).run(termEnd, row.id);
  s.sqlite.prepare(`update roster_slot set slot_type = 'HARDSHIP' where player_id = ?`).run(row.p);
  return row;
}
const slotOf = (s: ReturnType<typeof fixture>, p: string) => s.sqlite.prepare('select slot_type s from roster_slot where player_id = ?').get(p) as { s: string } | undefined;

describe.skipIf(!hasLeague)('dated 10-day expiry', () => {
  it('frees the slot of an expired hardship 10-day (unchanged behavior)', () => {
    const s = fixture(); date(s, '2026-12-19');
    const h = hardshipHolder(s, '2026-12-15');
    expect(expireDatedTenDays(s, '2026-12-19')).toEqual([h.id]);
    expect(slotOf(s, h.p)).toBeUndefined();
  });
  it('frees an expired hardship slot even while a different player has a running 10-day elsewhere (soak S2028 IND/Cordane slot left behind)', () => {
    const s = fixture(); date(s, '2026-12-19');
    const h = hardshipHolder(s, '2026-12-15');
    const other = s.sqlite.prepare(`select c.id, c.player_id p from contract c join roster_slot r on r.player_id = c.player_id
      where c.terminated_date is null and c.type = 'STANDARD' and c.team_id != 'CHI' limit 1`).get() as { id: string; p: string };
    s.sqlite.prepare(`update contract set type = 'HARDSHIP_TEN_DAY', term_end = '2026-12-26' where id = ?`).run(other.id);
    s.sqlite.prepare(`update roster_slot set slot_type = 'HARDSHIP' where player_id = ?`).run(other.p);
    expect(expireDatedTenDays(s, '2026-12-19')).toEqual([h.id]);
    expect(slotOf(s, h.p)).toBeUndefined();
    expect(slotOf(s, other.p)).toEqual({ s: 'HARDSHIP' });
  });
  it('keeps the slot of a still-running 10-day when an older expired deal for the same player/team is unterminated', () => {
    const s = fixture(); date(s, '2026-12-19');
    const h = hardshipHolder(s, '2026-12-10'); // old, expired deal (row stays unterminated by design)
    const cols = (s.sqlite.prepare('pragma table_info(contract)').all() as { name: string }[]).map(c => c.name);
    const list = cols.join(',');
    const sel = cols.map(c => c === 'id' ? "'new-hardship-deal'" : c === 'term_end' ? "'2026-12-26'" : c === 'signed_date' ? "'2026-12-17'" : c).join(',');
    s.sqlite.prepare(`insert into contract (${list}) select ${sel} from contract where id = ?`).run(h.id);
    expect(expireDatedTenDays(s, '2026-12-19')).toEqual([]);
    expect(slotOf(s, h.p)).toEqual({ s: 'HARDSHIP' });
    // Once the new deal also ends, the slot is freed.
    expect(expireDatedTenDays(s, '2026-12-27').sort()).toEqual([h.id, 'new-hardship-deal'].sort());
    expect(slotOf(s, h.p)).toBeUndefined();
  });
});
