// tools/league-import/src/ratings/sources/boxscorelab.test.ts
import { describe, expect, it } from 'vitest';
import { BSL_HEADER, COUNT_BACKED, RATE_ONLY, UNUSED_COLUMNS, rowSignals, type Row } from './boxscorelab.js';

function row(over: Record<string, string | number> = {}): Row {
  const base: Record<string, string | number> = {
    season: '2025-26', player_name: 'Test Player', team: 'BOS', position: 'PG', age: 27,
    games_played: 70, minutes: 2100, points: 1400, rebounds: 300, assists: 400, steals: 70,
    blocks: 35, turnovers: 150, field_goals_made: 500, field_goal_attempts: 1100,
    field_goal_pct: 0.455, three_point_makes: 150, three_point_attempts: 400, three_point_pct: 0.375,
    free_throws_made: 250, free_throw_attempts: 300, free_throw_pct: 0.833, points_pg: 20,
    rebounds_pg: 4.3, assists_pg: 5.7, ts_pct: 0.58, effective_fg_pct: 0.523, usage_rate: 24.5,
    ast_pct: 28, reb_pct: 7.5, tov_pct: 11.8, net_rating: 3.2,
  };
  return new Map(Object.entries({ ...base, ...over }).map(([k, v]) => [k, String(v)]));
}

describe('BoxScore Lab signal families', () => {
  it('declares every signal in exactly one family', () => {
    const counts = Object.keys(COUNT_BACKED);
    const rates = Object.keys(RATE_ONLY);
    expect(counts.filter((c) => rates.includes(c))).toEqual([]);
    expect(new Set([...counts, ...rates]).size).toBe(counts.length + rates.length);
  });

  it('has 11 count-backed and 3 rate-only signals', () => {
    expect(Object.keys(COUNT_BACKED)).toHaveLength(11);
    expect(Object.keys(RATE_ONLY)).toEqual(['usgPct', 'astPct', 'rebPct']);
  });

  it('sources every declared column from the validated header', () => {
    for (const [name, def] of Object.entries(COUNT_BACKED)) {
      for (const c of def.cols) expect(BSL_HEADER, `${name} column ${c}`).toContain(c);
    }
    for (const [name, def] of Object.entries(RATE_ONLY)) {
      for (const c of def.cols) expect(BSL_HEADER, `${name} column ${c}`).toContain(c);
    }
  });

  it('never consumes a deliberately unused column', () => {
    const consumed = new Set([...Object.values(COUNT_BACKED), ...Object.values(RATE_ONLY)].flatMap((d) => [...d.cols]));
    for (const c of UNUSED_COLUMNS) expect(consumed.has(c), `${c} must stay unused`).toBe(false);
  });

  it('lists every header column as either consumed or deliberately unused', () => {
    const consumed = new Set([...Object.values(COUNT_BACKED), ...Object.values(RATE_ONLY)].flatMap((d) => [...d.cols]));
    for (const c of BSL_HEADER) expect(consumed.has(c) || UNUSED_COLUMNS.includes(c), `${c} unaccounted for`).toBe(true);
  });

  it('computes tsPct from counts, not from the ts_pct column', () => {
    const r = row({ ts_pct: 0.99 });
    const { num, den } = { num: COUNT_BACKED.tsPct.num(r), den: COUNT_BACKED.tsPct.den(r) };
    expect(num).toBe(1400);
    expect(den).toBeCloseTo(2464, 6); // 2 * (1100 + 0.44 * 300)
    expect(num / den).toBeCloseTo(0.5682, 4);
  });

  it('computes tovPct with the calibrate denominator', () => {
    const r = row();
    expect(COUNT_BACKED.tovPct.den(r)).toBeCloseTo(1100 + 0.44 * 300 + 150, 6);
  });

  it('exposes per-36 steals and blocks against minutes', () => {
    const r = row();
    expect(COUNT_BACKED.stl36.num(r)).toBeCloseTo(70 * 36, 6);
    expect(COUNT_BACKED.stl36.den(r)).toBe(2100);
  });

  it('gamesShare uses an 82-game denominator', () => {
    expect(COUNT_BACKED.gamesShare.den(row())).toBe(82);
  });

  it('rowSignals returns minutes and omits signals with a zero denominator', () => {
    const out = rowSignals(row({ three_point_attempts: 0 }));
    expect(out.minutes).toBe(2100);
    expect(out.pooled.fg3Pct).toBeUndefined();
    expect(out.pooled.ftPct).toBeDefined();
  });

  it('partitions the header: 32 columns, no duplicates, no typos in UNUSED_COLUMNS', () => {
    expect(BSL_HEADER).toHaveLength(32);
    expect(new Set(BSL_HEADER).size).toBe(BSL_HEADER.length);
    expect(new Set(UNUSED_COLUMNS).size).toBe(UNUSED_COLUMNS.length);
    for (const c of UNUSED_COLUMNS) expect(BSL_HEADER, `${c} not in header`).toContain(c);
  });

  it('each cols list equals the keys its functions actually read', () => {
    class Recorder extends Map<string, string> {
      seen = new Set<string>();
      override get(k: string) { this.seen.add(k); return super.get(k); }
    }
    const rec = () => new Recorder([...row()]);
    for (const [name, def] of Object.entries(COUNT_BACKED)) {
      const a = rec(); def.num(a);
      const b = rec(); def.den(b);
      expect([...new Set([...a.seen, ...b.seen])].sort(), name).toEqual([...def.cols].sort());
    }
    for (const [name, def] of Object.entries(RATE_ONLY)) {
      const a = rec(); def.rate(a);
      expect([...a.seen].sort(), name).toEqual([...def.cols].sort());
    }
  });

  it('emits rate-only signals as { num: rate * minutes, den: minutes }', () => {
    expect(rowSignals(row({ usage_rate: 20, minutes: 1000 })).pooled.usgPct).toEqual({ num: 20000, den: 1000 });
  });

  it('omits rate-only signals when minutes is 0', () => {
    const out = rowSignals(row({ minutes: 0 }));
    expect(out.pooled.usgPct).toBeUndefined();
    expect(out.pooled.astPct).toBeUndefined();
    expect(out.pooled.rebPct).toBeUndefined();
  });

  it('treats a blank or non-numeric rate cell as absent, not zero', () => {
    expect(rowSignals(row({ usage_rate: '' })).pooled.usgPct).toBeUndefined();
    expect(rowSignals(row({ usage_rate: '  ' })).pooled.usgPct).toBeUndefined();
    expect(rowSignals(row({ usage_rate: 'n/a' })).pooled.usgPct).toBeUndefined();
    expect(rowSignals(row({ usage_rate: '' })).pooled.astPct).toBeDefined();
  });

  it('omits a count signal when any consumed cell is blank, even if the others are present', () => {
    const out = rowSignals(row({ points: '' }));
    expect(out.pooled.tsPct).toBeUndefined();
    expect(out.pooled.ftPct).toBeDefined();
    const missing = new Map(row());
    missing.delete('steals');
    expect(rowSignals(missing).pooled.stl36).toBeUndefined();
  });

  it('still emits a literal 0 as real data', () => {
    const out = rowSignals(row({ usage_rate: 0, three_point_makes: 0, points: 0 }));
    expect(out.pooled.usgPct).toEqual({ num: 0, den: 2100 });
    expect(out.pooled.fg3Pct).toEqual({ num: 0, den: 400 });
    expect(out.pooled.tsPct).toEqual({ num: 0, den: 2464 });
  });
});
