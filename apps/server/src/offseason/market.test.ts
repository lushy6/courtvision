import { describe, expect, it } from 'vitest';
import { askEase, askEaseFloor, askingSalary, buildMarketModel, proveItMaxYears, PROVE_IT, PUBLIC_DEMAND, type PlayerProfile } from './market.js';
import { readFileSync } from 'node:fs';
import { createSaveFromLeague } from '../save/newSave.js';
import { DEFAULT_LEAGUE } from '../paths.js';

const profile = (ovr: number | null): PlayerProfile => ({ playerId: `p${ovr}`, name: 'Test Player', ovr, potential: ovr, age: 27, nextYos: 6 });

it('keeps the imported cap-share market after aging, expirations and discounted renewals', () => {
  const save = createSaveFromLeague(':memory:', JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')), { name: 'market', saveSeed: 41, userTeamId: 'CHI' });
  try {
    const curve = (season: number) => {
      const model = buildMarketModel(save, season);
      return [65, 70, 75, 80, 85, 90, 95].map(o => model.shareFor(o));
    };
    const before = curve(2026);
    expect(before[5]).toBeGreaterThan(before[2]!);
    save.sqlite.exec("update player_attributes set current = 20; update contract set terminated_date = '2030-07-01'; update contract_year set cap_hit = 1000000 where season > 2026");
    expect(curve(2035)).toEqual(before);
  } finally { save.close(); }
});

describe('free-agent asking-price decay (work-queue Item 5)', () => {
  it('eases 1.5% a day from the opening ask down to an OVR-tiered floor', () => {
    expect(askEase(0, 85)).toBe(1);
    expect(askEase(10, 85)).toBeCloseTo(0.85, 9);
    // Floors: 80+ keeps 60%, 75–79 keeps 45%, everyone else (and unknown ratings) 25%.
    for (const [ovr, floor] of [[99, 0.6], [80, 0.6], [79.6, 0.6], [79, 0.45], [75, 0.45], [74, 0.25], [60, 0.25], [null, 0.25]] as const) {
      expect(askEaseFloor(ovr), `OVR ${ovr}`).toBe(floor);
      expect(askEase(120, ovr), `OVR ${ovr}`).toBe(floor);
    }
    // The floors bind only late: before day 27 every tier eases identically (1 − 0.015 × 26 = 0.61).
    for (const d of [0, 5, 20, 26]) expect(askEase(d, 90)).toBe(askEase(d, 60));
    expect(askEase(27, 90)).toBe(0.6);
    expect(askEase(27, 60)).toBeCloseTo(0.595, 9);
    expect(askEase(37, 77)).toBe(0.45);
    expect(askEase(37, 70)).toBeCloseTo(0.445, 9);
    // Without an OVR the curve is the pre-Item 5 public one (base floor).
    expect(askEase(60)).toBe(0.25);
  });

  it('keeps a starter\'s private ask at or above his floor all offseason, and never below his minimum', () => {
    const market = 30_000_000;
    const min = 2_000_000;
    for (const [ovr, floor] of [[84, 0.6], [77, 0.45], [70, 0.25]] as const) {
      const p = profile(ovr);
      const opening = askingSalary(41, 2027, p, market, 0, min);
      const late = askingSalary(41, 2027, p, market, 90, min);
      expect(late, `OVR ${ovr}`).toBeGreaterThanOrEqual(Math.floor(opening * floor) - 1000);
      expect(late, `OVR ${ovr}`).toBeLessThanOrEqual(Math.ceil(opening * floor) + 1000);
      expect(askingSalary(41, 2027, p, market, 90, min)).toBe(late); // seeded: identical on replay
    }
    expect(askingSalary(41, 2027, profile(70), 3_000_000, 90, min)).toBe(min);
  });

  it('1-year prove-it rule: from day 30 a deal at or below 65% of the opening market demand runs one season', () => {
    const market = 20_000_000;
    const opening = market * PUBLIC_DEMAND;
    const cheap = Math.floor(PROVE_IT.maxShare * opening);
    expect(PROVE_IT).toEqual({ minDaysOpen: 30, maxShare: 0.65, years: 1 });
    // Late and cheap: one year at most, whatever length was offered.
    expect(proveItMaxYears([cheap, cheap, cheap, cheap], market, 30)).toBe(1);
    expect(proveItMaxYears([cheap], market, 75)).toBe(1);
    // Average salary is what counts: a back-loaded deal averaging above 65% is not a low-ball.
    expect(proveItMaxYears([cheap - 2_000_000, cheap + 4_000_000], market, 40)).toBeNull();
    expect(proveItMaxYears([cheap - 2_000_000, cheap + 1_000_000], market, 40)).toBe(1);
    // Early in free agency, or above 65%, the rule does not apply.
    expect(proveItMaxYears([cheap, cheap], market, 29)).toBeNull();
    expect(proveItMaxYears([cheap + 1000, cheap + 1000], market, 60)).toBeNull();
    expect(proveItMaxYears([], market, 60)).toBeNull();
  });
});
