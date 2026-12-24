import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { deriveLeagueFinancials, LEAGUE_FINANCIALS_2026 } from './financials.js';
import {
  projectedRookieScaleFor, projectedRookieScaleFromSecondary2026For, ROOKIE_QO_INCREASE_TENTHS, ROOKIE_SCALE_2026_SECONDARY_PROVENANCE,
  ROOKIE_SCALE_2026_SECONDARY_SHA256, ROOKIE_Y4_INCREASE_TENTHS, rookieScaleFor, secondaryRookieScaleFor, validSecondaryRookieScaleRows,
} from './rookieScale.js';

/** The user-approved table exactly as supplied in the 2026-11-06 coordinator brief (independent of the fixture). */
const SUPPLIED = [[1,12290000,12904800,13519200,0.261,0.400,14748000,15485760,16223040,20457253,66914053],[2,10996100,11546100,12096100,0.262,0.405,13195320,13855320,14515320,18318334,59884294],[3,9874800,10368200,10862400,0.264,0.412,11849760,12441840,13034880,16476088,53802568],[4,8903100,9348300,9793600,0.265,0.419,10683720,11217960,11752320,14866685,48520685],[5,8062300,8465200,8868300,0.267,0.426,9674760,10158240,10641960,13483363,43958323],[6,7322500,7688700,8055000,0.268,0.434,8787000,9226440,9666000,12256488,39935928],[7,6684700,7019100,7353000,0.270,0.441,8021640,8422920,8823600,11205972,36474132],[8,6123900,6430100,6736400,0.272,0.448,7348680,7716120,8083680,10282441,33430921],[9,5629000,5910900,6192200,0.274,0.455,6754800,7093080,7430640,9466635,30745155],[10,5347800,5615000,5882100,0.275,0.462,6417360,6738000,7058520,8999613,29213493],[11,5080200,5334400,5588500,0.327,0.469,6096240,6401280,6706200,8899127,28102847],[12,4826400,5067900,5309300,0.378,0.476,5791680,6081480,6371160,8779458,27023778],[13,4585000,4814400,5043500,0.429,0.483,5502000,5777280,6052200,8648594,25980074],[14,4356000,4573800,4791800,0.481,0.491,5227200,5488560,5750160,8515987,24981907],[15,4137900,4344800,4551600,0.533,0.498,4965480,5213760,5461920,8373123,24014283],[16,3931100,4127700,4324500,0.534,0.505,4717320,4953240,5189400,7960540,22820500],[17,3734400,3921200,4107800,0.536,0.512,4481280,4705440,4929360,7571497,21687577],[18,3547900,3725000,3902600,0.538,0.519,4257480,4470000,4683120,7202639,20613239],[19,3388100,3557400,3727200,0.540,0.526,4065720,4268880,4472640,6887866,19695106],[20,3252300,3414900,3577400,0.542,0.533,3902760,4097880,4292880,6619621,18913141],[21,3122300,3278600,3434800,0.593,0.541,3746760,3934320,4121760,6565964,18368804],[22,2997600,3147300,3297300,0.645,0.548,3597120,3776760,3956760,6508870,17839510],[23,2877800,3021800,3165300,0.697,0.555,3453360,3626160,3798360,6445817,17323697],[24,2762800,2900900,3039000,0.749,0.562,3315360,3481080,3646800,6378253,16821493],[25,2651900,2784400,2917400,0.801,0.569,3182280,3341280,3500880,6305085,16329525],[26,2564100,2692100,2820400,0.803,0.576,3076920,3230520,3384480,6102217,15794137],[27,2490100,2614700,2739500,0.804,0.583,2988120,3137640,3287400,5930470,15343630],[28,2474600,2598800,2722400,0.805,0.590,2969520,3118560,3266880,5896718,15251678],[29,2456900,2579700,2702600,0.805,0.600,2948280,3095640,3243120,5853832,15140872],[30,2439000,2560900,2683200,0.805,0.600,2926800,3073080,3219840,5811811,15031531]];
/** CBA anchor percentages, transcribed in the source audit (Exhibit B / NBA2024 CBA 101 Exhibit A), as percent strings. */
const ANCHOR_Y4 = '26.1 26.2 26.4 26.5 26.7 26.8 27.0 27.2 27.4 27.5 32.7 37.8 42.9 48.1 53.3 53.4 53.6 53.8 54.0 54.2 59.3 64.5 69.7 74.9 80.1 80.3 80.4 80.5 80.5 80.5'.split(' ');
const ANCHOR_QO = '40.0 40.5 41.2 41.9 42.6 43.4 44.1 44.8 45.5 46.2 46.9 47.6 48.3 49.1 49.8 50.5 51.2 51.9 52.6 53.3 54.1 54.8 55.5 56.2 56.9 57.6 58.3 59.0 60.0 60.0'.split(' ');
const SCALE_2024_Y1_Y3 = rookieScaleFor(2024, deriveLeagueFinancials(2024, 140_588_000))!.map((r) => r.slice(0, 3));

const FILE = new URL('./rookieScale2026.secondary.json', import.meta.url);
const bytes = readFileSync(FILE);
const stored = JSON.parse(bytes.toString('utf8')) as number[][];
const LF = LEAGUE_FINANCIALS_2026;

describe('2026-27 secondary-sourced, user-approved rookie scale fixture', () => {
  it('is the canonical serialization with the recorded SHA-256', () => {
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(ROOKIE_SCALE_2026_SECONDARY_SHA256);
    expect(bytes.toString('utf8')).toBe(`${JSON.stringify(stored)}\n`);
    expect(ROOKIE_SCALE_2026_SECONDARY_PROVENANCE.fixtureSha256).toBe(ROOKIE_SCALE_2026_SECONDARY_SHA256);
  });

  it.each(SUPPLIED.map((row, i) => [i + 1, row] as const))('pick %i: every stored cell matches the supplied table', (pick, row) => {
    expect(stored[pick - 1]).toEqual(row);
  });

  it.each(SUPPLIED.map((row, i) => [i + 1, row] as const))('pick %i: CBA percentages, 120%% columns, Y4 derivation and totals', (pick, row) => {
    const [p, y1, y2, y3, y4Pct, qoPct, a1, a2, a3, a4, total] = stored[pick - 1]!;
    expect(p).toBe(pick);
    expect(y4Pct!.toFixed(3)).toBe((Number(ANCHOR_Y4[pick - 1]) / 100).toFixed(3));
    expect(qoPct!.toFixed(3)).toBe((Number(ANCHOR_QO[pick - 1]) / 100).toFixed(3));
    expect(ROOKIE_Y4_INCREASE_TENTHS[pick - 1]).toBe(Math.round(Number(ANCHOR_Y4[pick - 1]) * 10));
    expect(ROOKIE_QO_INCREASE_TENTHS[pick - 1]).toBe(Math.round(Number(ANCHOR_QO[pick - 1]) * 10));
    for (const n of [y1!, y2!, y3!]) expect(n % 100).toBe(0);
    expect([a1, a2, a3]).toEqual([y1! * 1.2, y2! * 1.2, y3! * 1.2].map(Math.round));
    expect(a4).toBe(Math.round(a3! * (1 + y4Pct!)));
    expect(total).toBe(a1! + a2! + a3! + a4!);
    // Within +/-$100 of the NBA2024 anchor scaled by the official cap ratio (consistent with $100 rounding; not authority).
    SCALE_2024_Y1_Y3[pick - 1]!.forEach((anchor, j) => expect(Math.abs(stored[pick - 1]![j + 1]! - anchor * 164_961_000 / 140_588_000)).toBeLessThanOrEqual(100));
    if (pick > 1) for (const j of [1, 2, 3]) expect(stored[pick - 1]![j]!).toBeLessThan(stored[pick - 2]![j]!);
    expect(row).toEqual(stored[pick - 1]);
  });

  it('serves the existing 4-column 100% shape only for 2026 at the official cap with published financials', () => {
    const result = secondaryRookieScaleFor(2026, LF)!;
    expect(result.kind).toBe('SECONDARY_USER_APPROVED');
    expect(result.provenance).toMatchObject({ kind: 'SECONDARY_USER_APPROVED', official: false, label: 'secondary-sourced, user-approved',
      issuer: 'Hoops Rumors calculation (secondary)', publishedOn: '2026-07-02', retrievedOn: '2026-11-06', approvedOn: '2026-11-06' });
    expect(result.provenance.sources.map((s) => s.verification.split(':')[0])).toEqual(['VERIFIED', 'CITED_NOT_VERIFIED', 'OFFICIAL_CAP', 'All 30 Y4 and 30 QO percentages match the signed CBA / NBA2024 CBA 101']);
    expect(JSON.stringify(result.provenance)).not.toMatch(/"OFFICIAL"|PROJECTED_GAME_SCALE/);
    const scale = rookieScaleFor(2026, LF)!;
    expect(scale).toEqual(result.scale);
    expect(scale).toHaveLength(30);
    scale.forEach((row, i) => {
      const s = SUPPLIED[i]!;
      expect(row.slice(0, 3)).toEqual([s[1], s[2], s[3]]);
      expect(row[3]).toBe(s[3]! * (1000 + ROOKIE_Y4_INCREASE_TENTHS[i]!) / 1000);
      // The consumer convention (apply percentage, round once) reproduces every published 120% cell and total.
      const at120 = row.map((a) => Math.round(a * 120 / 100));
      expect(at120).toEqual([s[6], s[7], s[8], s[9]]);
      expect(at120.reduce((a, b) => a + b)).toBe(s[10]);
      expect(row.slice(0, 3).map((a) => Math.round(a * 100 / 100))).toEqual([s[1], s[2], s[3]]);
    });
    expect(scale[0]).toEqual([12_290_000, 12_904_800, 13_519_200, 17_047_711.2]);
  });

  it('fails closed for the wrong season, cap, projected financials or a malformed fixture', () => {
    expect(secondaryRookieScaleFor(2025, LF)).toBeNull();
    expect(secondaryRookieScaleFor(2027, LF)).toBeNull();
    expect(rookieScaleFor(2027, deriveLeagueFinancials(2027, 176_000_000))).toBeNull();
    expect(rookieScaleFor(2025, deriveLeagueFinancials(2025, 154_647_000, { isProjection: false }))).toBeNull();
    expect(rookieScaleFor(2026, { ...LF, season: 2027 })).toBeNull();
    expect(rookieScaleFor(2026, { ...LF, cap: 164_961_100 })).toBeNull();
    expect(rookieScaleFor(2026, deriveLeagueFinancials(2026, 164_961_000, { isProjection: true }))).toBeNull();
    expect(secondaryRookieScaleFor(2026, { ...LF, isProjection: true })).toBeNull();
    const mutations: ((rows: number[][]) => unknown)[] = [
      (r) => r.slice(1), (r) => [...r, r[29]], (r) => { r[4]![1]! += 100; }, (r) => { r[4]![6]! += 1; }, (r) => { r[4]![9]! += 1; },
      (r) => { r[4]![10]! += 1; }, (r) => { r[4]![4] = 0.268; }, (r) => { r[4]![5] = 0.4; }, (r) => { r[4]![0] = 6; },
      (r) => { r[4]![1] = 8_062_350; }, (r) => { r[4]!.push(1); }, (r) => { (r[4] as unknown[])[1] = '8062300'; },
      (r) => { [r[3], r[4]] = [r[4]!, r[3]!]; }, () => null, () => ({}),
    ];
    for (const mutate of mutations) {
      const rows = structuredClone(stored);
      const out = mutate(rows);
      const input = out === undefined ? rows : out;
      expect(validSecondaryRookieScaleRows(input)).toBe(false);
      expect(secondaryRookieScaleFor(2026, LF, input)).toBeNull();
      expect(projectedRookieScaleFromSecondary2026For(2027, deriveLeagueFinancials(2027, 176_000_000), { franchiseStartSeason: 2026,
        capChain: [{ season: 2026, cap: 164_961_000 }, { season: 2027, cap: 176_000_000 }] }, input)).toBeNull();
    }
    expect(validSecondaryRookieScaleRows(stored)).toBe(true);
  });

  it('returns independent arrays so callers cannot corrupt later contracts', () => {
    const first = rookieScaleFor(2026, LF)!;
    first[0]![0] = 1; first.pop();
    expect(rookieScaleFor(2026, LF)![0]![0]).toBe(12_290_000);
    expect(rookieScaleFor(2026, LF)).toHaveLength(30);
  });

  it('leaves the 2024 official path and the NBA2024 GAME projection unchanged', () => {
    expect(rookieScaleFor(2024, deriveLeagueFinancials(2024, 140_588_000))![0]).toEqual([10_474_200, 10_998_100, 11_521_700, 14_528_863.7]);
    const chain = [{ season: 2024, cap: 140_588_000 }, { season: 2025, cap: 154_647_000 }, { season: 2026, cap: 164_961_000 }, { season: 2027, cap: 176_000_000 }];
    const v1 = projectedRookieScaleFor(2027, deriveLeagueFinancials(2027, 176_000_000), { franchiseStartSeason: 2026, capChain: chain })!;
    expect(v1.provenance.algorithm).toBe('NBA2024_ANNUAL_CENTS_V1');
  });
});

describe('GAME projection re-anchored on the secondary 2026 table (SECONDARY2026_ANNUAL_CENTS_V1)', () => {
  const lf27 = deriveLeagueFinancials(2027, 176_000_000);
  const chain = [{ season: 2026, cap: 164_961_000 }, { season: 2027, cap: 176_000_000 }];
  const opts = { franchiseStartSeason: 2026, capChain: chain };

  it('labels the result a GAME projection that cites the secondary anchor and its hash', () => {
    const r = projectedRookieScaleFromSecondary2026For(2027, lf27, opts)!;
    expect(r).toMatchObject({ kind: 'PROJECTED_GAME_SCALE', season: 2027, cap: 176_000_000, provenance: {
      algorithm: 'SECONDARY2026_ANNUAL_CENTS_V1', anchorSeason: 2026, anchorCap: 164_961_000, capChain: chain,
      anchor: { kind: 'SECONDARY_USER_APPROVED', official: false, fixtureSha256: ROOKIE_SCALE_2026_SECONDARY_SHA256, issuer: 'Hoops Rumors calculation (secondary)' },
      rounding: expect.stringContaining('half-up to integer cents') } });
    expect(rookieScaleFor(2027, lf27)).toBeNull();
  });

  it('rounds half-up to integer cents each annual step and on the fourth-year increase', () => {
    const r = projectedRookieScaleFromSecondary2026For(2027, lf27, opts)!;
    SUPPLIED.forEach((s, i) => {
      const cents = [s[1]!, s[2]!, s[3]!].map((d) => { const n = BigInt(d) * 100n * 176_000_000n, q = 164_961_000n; return (n * 2n + q) / (q * 2n); });
      const y4 = (cents[2]! * BigInt(1000 + ROOKIE_Y4_INCREASE_TENTHS[i]!) * 2n + 1000n) / 2000n;
      expect(r.scale[i]).toEqual([...cents, y4].map((c) => Number(c) / 100));
      r.scale[i]!.forEach((amount) => expect(Number.isInteger(Math.round(amount * 100) )).toBe(true));
    });
    // Pick 1: 1,229,000,000 cents x 176,000,000 / 164,961,000 = 1,311,243,263.559... -> 1,311,243,264 cents.
    expect(r.scale[0]![0]).toBe(13_112_432.64);
    // Two annual steps differ from one direct ratio only through intermediate cent rounding; the chain is explicit.
    const two = projectedRookieScaleFromSecondary2026For(2028, deriveLeagueFinancials(2028, 185_000_000),
      { franchiseStartSeason: 2026, capChain: [...chain, { season: 2028, cap: 185_000_000 }] })!;
    const stepped = (BigInt(Math.round(r.scale[0]![0]! * 100)) * 185_000_000n * 2n + 176_000_000n) / (176_000_000n * 2n);
    expect(two.scale[0]![0]).toBe(Number(stepped) / 100);
  });

  it('fails closed on actual/import seasons, incomplete or non-secondary chains and unlabelled financials', () => {
    expect(projectedRookieScaleFromSecondary2026For(2026, LF, { franchiseStartSeason: 2025, capChain: [chain[0]!] })).toBeNull();
    expect(projectedRookieScaleFromSecondary2026For(2027, lf27, { franchiseStartSeason: 2027, capChain: chain })).toBeNull();
    expect(projectedRookieScaleFromSecondary2026For(2027, { ...lf27, isProjection: false }, opts)).toBeNull();
    for (const capChain of [chain.slice(1), [{ season: 2026, cap: 164_961_100 }, chain[1]!], [{ season: 2024, cap: 140_588_000 }, ...chain],
      [chain[0]!, { season: 2028, cap: 176_000_000 }], [chain[0]!, { season: 2027, cap: 176_000_001 }]]) {
      expect(projectedRookieScaleFromSecondary2026For(2027, lf27, { franchiseStartSeason: 2026, capChain })).toBeNull();
    }
  });

  it('is deterministic and never shares arrays with its inputs', () => {
    const before = structuredClone(chain);
    const a = projectedRookieScaleFromSecondary2026For(2027, lf27, opts)!, b = projectedRookieScaleFromSecondary2026For(2027, lf27, opts)!;
    expect(a).toEqual(b);
    a.scale[0]![0] = 1; a.provenance.capChain[0]!.cap = 1;
    expect(chain).toEqual(before);
    expect(b.scale[0]![0]).toBe(13_112_432.64);
  });
});
