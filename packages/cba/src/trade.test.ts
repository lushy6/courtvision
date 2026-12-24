import { describe, expect, it } from 'vitest';
import { makeContract } from './contracts.js';
import { LEAGUE_FINANCIALS_2026 as LF } from './financials.js';
import { STEPIEN_UNOWNED } from './stepien.js';
import {
  stepienInventory,
  validateTrade,
  type DraftPick,
  type LeagueTradeContext,
  type Trade,
  type TradePlayer,
  type TradeTeamState,
} from './trade.js';
import type { ContractType, HardCapLevel } from './types.js';

// ---------- fixture builders ----------

interface TeamSpec {
  payroll: number;
  /** Tradable players: [playerId, salary, overrides] */
  players?: Array<[string, number, (Partial<TradePlayer> & { type?: ContractType })?]>;
  rosterSize?: number;
  hardCap?: HardCapLevel;
  tpes?: TradeTeamState['tpes'];
  cashSent?: number;
  cashReceived?: number;
}

function buildContext(specs: Record<string, TeamSpec>, overrides: Partial<LeagueTradeContext> = {}): LeagueTradeContext {
  const teams: Record<string, TradeTeamState> = {};
  const players: Record<string, TradePlayer> = {};
  for (const [teamId, spec] of Object.entries(specs)) {
    const named = spec.players ?? [];
    const contracts = named.map(([playerId, salary, o]) => {
      const c = makeContract({
        id: `c-${playerId}`,
        playerId,
        teamId,
        mechanism: o?.type === 'TWO_WAY' ? 'TWO_WAY_SLOT' : 'CAP_ROOM',
        ...(o?.type ? { type: o.type } : {}),
        startSeason: 2026,
        salaries: [salary, salary],
      });
      const { type: _t, ...rest } = o ?? {};
      players[playerId] = { playerId, teamId, contract: c, ...rest };
      return c;
    });
    const countedSalary = named.filter(([, , o]) => o?.type !== 'TWO_WAY').reduce((s, [, sal]) => s + sal, 0);
    const fillerCount = Math.max(1, (spec.rosterSize ?? 13) - named.filter(([, , o]) => o?.type !== 'TWO_WAY').length);
    const remaining = spec.payroll - countedSalary;
    for (let i = 0; i < fillerCount; i++) {
      const share = Math.floor(remaining / fillerCount) + (i === 0 ? remaining % fillerCount : 0);
      contracts.push(
        makeContract({
          id: `fill-${teamId}-${i}`,
          playerId: `fill-${teamId}-${i}`,
          teamId,
          mechanism: 'CAP_ROOM',
          startSeason: 2026,
          salaries: [share],
        }),
      );
    }
    teams[teamId] = {
      teamId,
      books: { contracts, capHolds: [], deadMoney: [] },
      hardCap: spec.hardCap ?? 'NONE',
      tpes: spec.tpes ?? [],
      cashSentThisSeason: spec.cashSent ?? 0,
      cashReceivedThisSeason: spec.cashReceived ?? 0,
    };
  }
  return {
    date: '2026-11-20',
    season: 2026,
    lf: LF,
    tradeWindowOpen: true,
    offseason: false,
    nextDraftYear: 2027,
    teams,
    players,
    picks: {},
    ...overrides,
  };
}

const swap = (a: string, aOut: string[], b: string, bOut: string[]): Trade => ({
  teams: [a, b],
  assets: [
    ...aOut.map((playerId) => ({ kind: 'PLAYER' as const, playerId, from: a, to: b })),
    ...bOut.map((playerId) => ({ kind: 'PLAYER' as const, playerId, from: b, to: a })),
  ],
});

const codes = (r: ReturnType<typeof validateTrade>) => r.violations.map((v) => v.code);

// ---------- tests ----------

describe('validateTrade: windows, ownership and eligibility', () => {
  it('does not treat zero-hold second-round or stashed rights as an offseason roster slot', () => {
    const ctx = buildContext({ A: { payroll: 0, rosterSize: 0 }, B: { payroll: 0, rosterSize: 0 } }, { offseason: true, draftRights: { reserve: { teamId: 'A', capHold: 0 } } });
    const result = validateTrade({ teams: ['A', 'B'], assets: [{ kind: 'DRAFT_RIGHTS', playerId: 'reserve', from: 'A', to: 'B' }] }, ctx);
    expect(result.teams.A!.postSalary).toBe(result.teams.A!.preSalary);
    expect(result.teams.B!.postSalary).toBe(result.teams.B!.preSalary);
  });
  it('moves unsigned rights holds without adding matching salary or a roster player', () => {
    const ctx = buildContext({ A: { payroll: 100e6 }, B: { payroll: 100e6 } }, { offseason: true, draftRights: { rookie: { teamId: 'A', capHold: 8e6 } } });
    ctx.teams.A!.books.capHolds = [{ playerId: 'rookie', amount: 8e6, renounced: false }];
    const result = validateTrade({ teams: ['A', 'B'], assets: [{ kind: 'DRAFT_RIGHTS', playerId: 'rookie', from: 'A', to: 'B' }] }, ctx);
    expect(result.teams.A!.postSalary).toBe(result.teams.A!.preSalary - 8e6);
    expect(result.teams.B!.postSalary).toBe(result.teams.B!.preSalary + 8e6);
    expect(result.teams.A!.outgoing).toBe(0); expect(result.teams.B!.incoming).toBe(0);
    expect(validateTrade({ teams: ['A', 'B'], assets: [{ kind: 'DRAFT_RIGHTS', playerId: 'rookie', from: 'B', to: 'A' }] }, ctx).legal).toBe(false);
  });
  it('accepts a plain over-cap swap within matching', () => {
    const ctx = buildContext({
      A: { payroll: 180e6, players: [['a1', 20e6]] },
      B: { payroll: 180e6, players: [['b1', 22e6]] },
    });
    const r = validateTrade(swap('A', ['a1'], 'B', ['b1']), ctx);
    expect(r.violations).toEqual([]);
    expect(r.legal).toBe(true);
  });

  it('rejects trades while the window is closed', () => {
    const ctx = buildContext({ A: { payroll: 180e6, players: [['a1', 20e6]] }, B: { payroll: 180e6, players: [['b1', 20e6]] } }, { tradeWindowOpen: false });
    expect(codes(validateTrade(swap('A', ['a1'], 'B', ['b1']), ctx))).toContain('TRADE_WINDOW_CLOSED');
  });

  it('rejects assets the sending team does not own', () => {
    const ctx = buildContext({ A: { payroll: 180e6, players: [['a1', 20e6]] }, B: { payroll: 180e6, players: [['b1', 20e6]] } });
    expect(codes(validateTrade(swap('A', ['b1'], 'B', ['a1']), ctx))).toContain('NOT_OWNER');
  });

  it('blocks newly signed players until their trade-eligible date', () => {
    const ctx = buildContext({
      A: { payroll: 180e6, players: [['a1', 20e6, { tradeEligibleDate: '2026-12-15' }]] },
      B: { payroll: 180e6, players: [['b1', 20e6]] },
    });
    expect(codes(validateTrade(swap('A', ['a1'], 'B', ['b1']), ctx))).toContain('NEWLY_SIGNED_RESTRICTION');
    expect(validateTrade(swap('A', ['a1'], 'B', ['b1']), { ...ctx, date: '2026-12-15' }).legal).toBe(true);
  });

  it('never allows trading a player on a 10-day contract', () => {
    const ctx = buildContext({
      A: { payroll: 180e6, players: [['a1', 1e6, { type: 'TEN_DAY' }]] },
      B: { payroll: 180e6, players: [['b1', 1e6]] },
    });
    expect(codes(validateTrade(swap('A', ['a1'], 'B', ['b1']), ctx))).toContain('NOT_TRADABLE_TEN_DAY');
  });

  it('requires consent for no-trade clauses and implicit vetoes', () => {
    const ctx = buildContext({
      A: { payroll: 180e6, players: [['a1', 20e6, { needsConsent: true }]] },
      B: { payroll: 180e6, players: [['b1', 20e6]] },
    });
    expect(codes(validateTrade(swap('A', ['a1'], 'B', ['b1']), ctx))).toContain('PLAYER_CONSENT_REQUIRED');
    expect(validateTrade({ ...swap('A', ['a1'], 'B', ['b1']), consents: ['a1'] }, ctx).legal).toBe(true);
  });
});

describe('validateTrade: salary matching (docs/research/02 §4.4)', () => {
  it('tier 1 (out ≤ $9.096M): up to 200% + $250K', () => {
    const ctx = buildContext({
      A: { payroll: 180e6, players: [['a1', 5e6]] },
      B: { payroll: 180e6, players: [['b1', 10_250_000], ['b2', 10_260_000]] },
    });
    expect(validateTrade(swap('A', ['a1'], 'B', ['b1']), ctx).legal).toBe(true);
    expect(codes(validateTrade(swap('A', ['a1'], 'B', ['b2']), ctx))).toContain('SALARY_MATCH_FAIL');
  });

  it('tier 2 (out ≤ $35.17M): up to out + $9.096M', () => {
    const ctx = buildContext({
      A: { payroll: 170e6, players: [['a1', 10e6]] },
      B: { payroll: 190e6, players: [['b1', 19_096_000], ['b2', 30e6]] },
    });
    expect(validateTrade(swap('A', ['a1'], 'B', ['b1']), ctx).legal).toBe(true);
    expect(codes(validateTrade(swap('A', ['a1'], 'B', ['b2']), ctx))).toContain('SALARY_MATCH_FAIL');
  });

  it('tier 3 (out > $35.17M): up to 125% + $250K', () => {
    const ctx = buildContext({
      A: { payroll: 180e6, players: [['a1', 40e6]] },
      B: { payroll: 200e6, players: [['b1', 50_250_000], ['b2', 50_300_000]] },
    });
    expect(codes(validateTrade(swap('A', ['a1'], 'B', ['b1']), ctx))).not.toContain('SALARY_MATCH_FAIL');
    expect(codes(validateTrade(swap('A', ['a1'], 'B', ['b2']), ctx))).toContain('SALARY_MATCH_FAIL');
  });

  it('teams ending above the 1st apron may take back at most 100% of outgoing salary', () => {
    const ctx = buildContext({
      A: { payroll: 209e6, players: [['a1', 20e6]] }, // +$0.5M back → $209.5M, above the $209.015M apron
      B: { payroll: 180e6, players: [['b1', 20_500_000], ['b2', 19e6]] },
    });
    expect(codes(validateTrade(swap('A', ['a1'], 'B', ['b1']), ctx))).toContain('APRON1_OVER_100_PCT');
    expect(validateTrade(swap('A', ['a1'], 'B', ['b2']), ctx).legal).toBe(true);
  });

  it('teams that end under the cap (+$100K) can absorb salary with no matching', () => {
    const ctx = buildContext({
      A: { payroll: 140e6, players: [] },
      B: { payroll: 190e6, players: [['b1', 25e6], ['b2', 25_200_000]] },
    });
    const absorb = (p: string): Trade => ({ teams: ['A', 'B'], assets: [{ kind: 'PLAYER', playerId: p, from: 'B', to: 'A' }] });
    expect(validateTrade(absorb('b1'), ctx).legal).toBe(true);
    expect(codes(validateTrade(absorb('b2'), ctx))).toContain('SALARY_MATCH_FAIL');
  });
});

describe('validateTrade: aprons, aggregation and hard caps', () => {
  it('2nd-apron teams cannot aggregate salaries', () => {
    const ctx = buildContext({
      A: { payroll: 228e6, players: [['a1', 10e6], ['a2', 10e6]] },
      B: { payroll: 180e6, players: [['b1', 19e6]] },
    });
    expect(codes(validateTrade(swap('A', ['a1', 'a2'], 'B', ['b1']), ctx))).toContain('APRON2_NO_AGGREGATION');
  });

  it('2nd-apron teams can still do one-for-one deals that take back less', () => {
    const ctx = buildContext({
      A: { payroll: 228e6, players: [['a1', 20e6]] },
      B: { payroll: 180e6, players: [['b1', 19e6]] },
    });
    expect(validateTrade(swap('A', ['a1'], 'B', ['b1']), ctx).legal).toBe(true);
  });

  it('aggregating salaries hard-caps the team at the 2nd apron', () => {
    const ctx = buildContext({
      A: { payroll: 212e6, players: [['a1', 8e6], ['a2', 8e6]] },
      B: { payroll: 180e6, players: [['b1', 15e6]] },
    });
    const r = validateTrade(swap('A', ['a1', 'a2'], 'B', ['b1']), ctx);
    expect(r.legal).toBe(true);
    expect(r.teams['A']?.hardCapAfter).toBe('APRON2');
  });

  it('taking back more than 100% hard-caps the team at the 1st apron', () => {
    const ctx = buildContext({
      A: { payroll: 190e6, players: [['a1', 10e6]] },
      B: { payroll: 180e6, players: [['b1', 12e6]] },
    });
    const r = validateTrade(swap('A', ['a1'], 'B', ['b1']), ctx);
    expect(r.legal).toBe(true);
    expect(r.teams['A']?.hardCapAfter).toBe('APRON1');
  });

  it('a team already hard-capped cannot exceed its line', () => {
    const ctx = buildContext({
      A: { payroll: 205e6, players: [['a1', 10e6]], hardCap: 'APRON1' },
      B: { payroll: 180e6, players: [['b1', 13e6], ['b2', 15e6]] },
    });
    expect(validateTrade(swap('A', ['a1'], 'B', ['b1']), ctx).legal).toBe(true);
    expect(codes(validateTrade(swap('A', ['a1'], 'B', ['b2']), ctx))).toContain('HARD_CAP_EXCEEDED');
  });

  it('only counts as aggregation when one outgoing salary cannot match alone', () => {
    // A ends above the 1st apron (100% rule): one $8M player alone covers the $8M coming back,
    // so sending 8 + 8 is not aggregation. B ($8M out) may take back up to $16.25M.
    const ctx = buildContext({
      A: { payroll: 228e6, players: [['a1', 8e6], ['a2', 8e6]] },
      B: { payroll: 180e6, players: [['b1', 8e6]] },
    });
    const r = validateTrade(swap('A', ['a1', 'a2'], 'B', ['b1']), ctx);
    expect(r.teams['A']?.aggregated).toBe(false);
    expect(r.legal).toBe(true);
  });

  it('players acquired by trade cannot be aggregated for 2 months, but can be traded alone', () => {
    const ctx = buildContext({
      A: { payroll: 180e6, players: [['a1', 8e6, { aggregationEligibleDate: '2027-01-05' }], ['a2', 8e6]] },
      B: { payroll: 180e6, players: [['b1', 17e6], ['b2', 8e6]] },
    });
    expect(codes(validateTrade(swap('A', ['a1', 'a2'], 'B', ['b1']), ctx))).toContain('RECENT_TRADE_AGGREGATION');
    expect(validateTrade(swap('A', ['a1'], 'B', ['b2']), ctx).legal).toBe(true);
  });

  it('two-way contracts cannot be aggregated', () => {
    const ctx = buildContext({
      A: { payroll: 180e6, players: [['a1', 8e6], ['tw', 678_882, { type: 'TWO_WAY' }]] },
      B: { payroll: 180e6, players: [['b1', 17e6]] }, // needs 8M + two-way salary combined
    });
    expect(codes(validateTrade(swap('A', ['a1', 'tw'], 'B', ['b1']), ctx))).toContain('TWO_WAY_AGGREGATION');
  });
});

describe('validateTrade: traded player exceptions', () => {
  const tpe = (amount: number, createdSeason = 2026) => [
    { id: 'tpe1', amount, createdSeason, expiresOn: '2027-07-01' },
  ];
  const absorb: Trade = { teams: ['A', 'B'], assets: [{ kind: 'PLAYER', playerId: 'b1', from: 'B', to: 'A' }] };

  it('an over-cap team can absorb one player into a TPE (+$250K)', () => {
    const ctx = buildContext({ A: { payroll: 180e6, tpes: tpe(10e6) }, B: { payroll: 180e6, players: [['b1', 10_250_000]] } });
    const r = validateTrade(absorb, ctx);
    expect(r.legal).toBe(true);
    expect(r.teams['A']?.usedTpeId).toBe('tpe1');
  });

  it('2nd-apron teams cannot use any TPE', () => {
    const ctx = buildContext({ A: { payroll: 215e6, tpes: tpe(10e6) }, B: { payroll: 180e6, players: [['b1', 9e6]] } });
    expect(codes(validateTrade(absorb, ctx))).toContain('APRON2_NO_TPE');
  });

  it('teams above the 1st apron cannot use a TPE from a prior cap year', () => {
    const ctx = buildContext({ A: { payroll: 203e6, tpes: tpe(10e6, 2025) }, B: { payroll: 180e6, players: [['b1', 9e6]] } });
    expect(codes(validateTrade(absorb, ctx))).toContain('APRON1_PRIOR_YEAR_TPE');
  });

  it('creates a TPE when an over-cap team sends out more than it takes back', () => {
    const ctx = buildContext({ A: { payroll: 180e6, players: [['a1', 20e6]] }, B: { payroll: 160e6, players: [['b1', 12e6]] } });
    const r = validateTrade(swap('A', ['a1'], 'B', ['b1']), ctx);
    expect(r.teams['A']?.tpeCreated).toBe(8e6);
  });
});

describe('validateTrade: cash and rosters', () => {
  const cash = (amount: number, base: Trade): Trade => ({
    ...base,
    assets: [...base.assets, { kind: 'CASH', amount, from: 'A', to: 'B' }],
  });

  it('enforces the season cash limit for sending and receiving', () => {
    const ctx = buildContext({
      A: { payroll: 180e6, players: [['a1', 10e6]], cashSent: 5e6 },
      B: { payroll: 180e6, players: [['b1', 10e6]] },
    });
    expect(codes(validateTrade(cash(4e6, swap('A', ['a1'], 'B', ['b1'])), ctx))).toContain('CASH_LIMIT_SEND');
  });

  it('2nd-apron teams cannot send cash', () => {
    const ctx = buildContext({ A: { payroll: 228e6, players: [['a1', 10e6]] }, B: { payroll: 180e6, players: [['b1', 9e6]] } });
    expect(codes(validateTrade(cash(1e6, swap('A', ['a1'], 'B', ['b1'])), ctx))).toContain('APRON2_NO_CASH');
  });

  it('rejects trades that leave a team above 15 standard contracts in season', () => {
    const ctx = buildContext({
      A: { payroll: 180e6, players: [['a1', 20e6]], rosterSize: 15 },
      B: { payroll: 180e6, players: [['b1', 10e6], ['b2', 10e6]], rosterSize: 15 },
    });
    expect(codes(validateTrade(swap('A', ['a1'], 'B', ['b1', 'b2']), ctx))).toContain('ROSTER_OVER_MAX');
    expect(validateTrade(swap('A', ['a1'], 'B', ['b1', 'b2']), { ...ctx, offseason: true }).legal).toBe(true);
  });
});

describe('validateTrade: draft picks and the Stepien rule', () => {
  const ownPicks = (team: string, years: number[]): Record<string, DraftPick> =>
    Object.fromEntries(
      years.map((y) => [
        `${team}-${y}`,
        { id: `${team}-${y}`, draftYear: y, round: 1 as const, originalOwnerId: team, currentOwnerId: team },
      ]),
    );
  const years = [2027, 2028, 2029, 2030, 2031, 2032, 2033];
  const pickTrade = (...ids: string[]): Trade => ({
    teams: ['A', 'B'],
    assets: ids.map((pickId) => ({ kind: 'PICK' as const, pickId, from: 'A', to: 'B' })),
  });
  const ctxWith = (picks: Record<string, DraftPick>) =>
    buildContext({ A: { payroll: 180e6 }, B: { payroll: 180e6 } }, { picks: { ...ownPicks('B', years), ...picks } });

  it('allows trading non-consecutive firsts', () => {
    expect(validateTrade(pickTrade('A-2028', 'A-2030'), ctxWith(ownPicks('A', years))).legal).toBe(true);
  });

  it('rejects leaving a team without firsts in consecutive future drafts', () => {
    expect(codes(validateTrade(pickTrade('A-2028', 'A-2029'), ctxWith(ownPicks('A', years))))).toContain(
      'STEPIEN_VIOLATION',
    );
  });

  it('owning another team’s first in the gap year keeps the trade legal', () => {
    const extra: Record<string, DraftPick> = {
      'C-2029': { id: 'C-2029', draftYear: 2029, round: 1, originalOwnerId: 'C', currentOwnerId: 'A' },
    };
    expect(validateTrade(pickTrade('A-2028', 'A-2029'), ctxWith({ ...ownPicks('A', years), ...extra })).legal).toBe(
      true,
    );
  });

  it('checks every protection branch: a protected pick might still convey', () => {
    const picks = ownPicks('A', years);
    picks['A-2029'] = { ...picks['A-2029']!, protection: { kind: 'TOP_N', n: 10 } };
    expect(codes(validateTrade(pickTrade('A-2028', 'A-2029'), ctxWith(picks)))).toContain('STEPIEN_VIOLATION');
  });

  it('rejects frozen picks and picks beyond the 7-draft horizon', () => {
    const picks = ownPicks('A', [...years, 2034]);
    picks['A-2033'] = { ...picks['A-2033']!, frozen: true };
    expect(codes(validateTrade(pickTrade('A-2033'), ctxWith(picks)))).toContain('FROZEN_PICK');
    expect(codes(validateTrade(pickTrade('A-2034'), ctxWith(picks)))).toContain('PICK_TOO_FAR');
  });

  describe('ruling P4 (PROVISIONAL, needs user review): unresolved firsts count as not owned', () => {
    it('an unresolved first does not count for its holder, so trading the adjacent first becomes a violation', () => {
      const picks = ownPicks('A', years);
      expect(validateTrade(pickTrade('A-2027'), ctxWith(picks)).legal).toBe(true);
      const ctx = { ...ctxWith(picks), stepienUnowned: ['A-2028'] };
      const r = validateTrade(pickTrade('A-2027'), ctx);
      expect(r.violations).toContainEqual(expect.objectContaining({ code: 'STEPIEN_VIOLATION', teamId: 'A', detail: 'A could have no first in 2027 and 2028' }));
    });
    it('a legal first-round trade still passes next to an unresolved first', () => {
      const ctx = { ...ctxWith(ownPicks('A', years)), stepienUnowned: ['A-2028'] };
      expect(validateTrade(pickTrade('A-2030'), ctx).legal).toBe(true);
      expect(validateTrade(pickTrade('A-2032'), ctx).legal).toBe(true);
    });
    it('an unresolved pick is held by nobody, protection and rollover terms dropped, without touching the input', () => {
      const pick: DraftPick = { id: 'A-2028', draftYear: 2028, round: 1, originalOwnerId: 'A', currentOwnerId: 'C', protection: { kind: 'TOP_N', n: 10 }, ifProtected: { kind: 'ROLLOVER' } };
      const other: DraftPick = { id: 'A-2029', draftYear: 2029, round: 1, originalOwnerId: 'A', currentOwnerId: 'A' };
      const [unowned, kept] = stepienInventory([pick, other], ['A-2028']);
      expect(unowned).toEqual({ id: 'A-2028', draftYear: 2028, round: 1, originalOwnerId: 'A', currentOwnerId: STEPIEN_UNOWNED });
      expect(kept).toEqual(other);
      expect(pick.protection).toEqual({ kind: 'TOP_N', n: 10 });
    });
    it('a rollover into an unresolved pick leaves it with nobody instead of failing the whole projection', () => {
      const picks = ownPicks('A', years);
      Object.assign(picks, ownPicks('C', years));
      picks['C-2027'] = { ...picks['C-2027']!, currentOwnerId: 'B', protection: { kind: 'TOP_N', n: 10 }, ifProtected: { kind: 'ROLLOVER' } };
      const ctx = { ...ctxWith(picks), stepienUnowned: ['C-2028'] };
      const r = validateTrade(pickTrade('A-2031'), ctx);
      expect(r.violations.filter(v => v.detail.startsWith('Cannot establish'))).toEqual([]);
      expect(r.legal).toBe(true);
    });
    it('can only add violations: over random inventories, P4 never makes an illegal trade legal', () => {
      let seed = 7;
      const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
      for (let i = 0; i < 200; i++) {
        const picks = ownPicks('A', years);
        for (const y of years) if (rand() < 0.3) picks[`A-${y}`] = { ...picks[`A-${y}`]!, currentOwnerId: 'C' };
        const traded = years.filter(() => rand() < 0.25).map(y => `A-${y}`).filter(id => picks[id]!.currentOwnerId === 'A');
        if (!traded.length) continue;
        const unowned = Object.keys(picks).filter(() => rand() < 0.3);
        const base = validateTrade(pickTrade(...traded), ctxWith(picks)).legal;
        const p4 = validateTrade(pickTrade(...traded), { ...ctxWith(picks), stepienUnowned: unowned }).legal;
        if (!base) expect(p4).toBe(false);
      }
    });
    it('frozen picks stay untradeable under P4', () => {
      const picks = ownPicks('A', years);
      picks['A-2031'] = { ...picks['A-2031']!, frozen: true };
      expect(codes(validateTrade(pickTrade('A-2031'), { ...ctxWith(picks), stepienUnowned: ['A-2028'] }))).toContain('FROZEN_PICK');
    });
  });
});

describe('validateTrade: known gaps (tracked for later slices)', () => {
  it('trade kicker adds allocated bonus only to receiver matching/payroll and reports sender cash', () => {
    const ctx = buildContext({ A: { payroll: 180e6, players: [['a1', 10e6]] }, B: { payroll: 180e6, players: [['b1', 10e6]] } });
    ctx.players = { ...ctx.players, a1: { ...ctx.players['a1']!, contract: { ...ctx.players['a1']!.contract, tradeKickerPct: .15 }, tradeBonus: { remainingBase: 20e6, waivedAmount: 0, earned: false, eligibleSeasons: [2026,2027], currentMaxSalary: 40e6 } } };
    const r = validateTrade(swap('A', ['a1'], 'B', ['b1']), ctx);
    expect(r.legal).toBe(true);
    expect(r.teams['A']?.outgoing).toBe(10e6);
    expect(r.teams['B']?.incoming).toBe(11.5e6);
    expect(r.teams['B']?.postSalary).toBe(181.5e6);
    expect(r.playerSalaries?.['a1']?.bonusPayable).toBe(3e6);
    delete ctx.players['a1']!.tradeBonus;
    expect(validateTrade(swap('A', ['a1'], 'B', ['b1']), ctx).legal).toBe(false);
  });
  it('poison pill changes receiver matching while preserving actual payroll', () => {
    const ctx = buildContext({ A: { payroll: 180e6, players: [['a1', 8e6]] }, B: { payroll: 180e6, players: [['b1', 10e6]] } });
    ctx.players = { ...ctx.players, a1: { ...ctx.players['a1']!, poisonPill: { signedOn: '2026-10-01', originalLastSeason: 2026, extensionSalaries: [{ season: 2027, salary: 30e6 }, { season: 2028, salary: 34e6 }] } } };
    const r = validateTrade(swap('A', ['a1'], 'B', ['b1']), ctx);
    expect(r.teams['A']?.outgoing).toBe(8e6);
    expect(r.teams['B']?.incoming).toBe(24e6);
    expect(r.teams['B']?.postSalary).toBe(178e6);
    const roomCtx = { ...ctx, teams: { ...ctx.teams, B: { ...ctx.teams['B']!, books: buildContext({ B: { payroll: LF.cap - 10e6, players: [['b1', 10e6]] } }).teams['B']!.books } } };
    expect(validateTrade(swap('A', ['a1'], 'B', []), roomCtx).legal).toBe(false);
  });
  it('sign-and-trade hard-caps recipient and uses BYC outgoing separately from full incoming/payroll', () => {
    const c = makeContract({ id: 'c-a1', playerId: 'a1', teamId: 'A', type: 'SIGN_AND_TRADE', mechanism: 'FULL_BIRD', startSeason: 2026, salaries: [20e6,21e6,22e6] });
    const state = { signedAt: '2026-08-01T10:00:00Z', signingOpensAt: '2026-07-06T16:01:00Z', regularSeasonStart: '2026-10-20', finishedPriorSeasonOnRoster: true, priorSalary: 8e6, nonBirdFirstYearLimit: 9.6e6, signingTeamSalaryAfterSigning: 180e6, fifthYearHigherMax: false };
    const ctx = buildContext({ A: { payroll: 180e6, players: [['a1', 20e6, { contract: c, signAndTrade: state }]] }, B: { payroll: 100e6 } }, { date: '2026-08-01', transactionAt: '2026-08-01T11:00:00Z', offseason: true });
    const trade = swap('A', ['a1'], 'B', []);
    const r = validateTrade(trade, ctx);
    expect(r.legal).toBe(true);
    expect(r.teams['A']?.outgoing).toBe(10e6);
    expect(r.teams['A']?.postSalary).toBe(160e6);
    expect(r.teams['B']?.incoming).toBe(20e6);
    expect(r.teams['B']?.hardCapAfter).toBe('APRON1');
    const high = { ...ctx, teams: { ...ctx.teams, B: { ...ctx.teams['B']!, books: buildContext({ B: { payroll: LF.apron1 } }).teams['B']!.books } } };
    expect(codes(validateTrade(trade, high))).toContain('HARD_CAP_EXCEEDED');
    const atLine = {...ctx,teams:{...ctx.teams,B:{...ctx.teams['B']!,books:buildContext({B:{payroll:LF.apron1-20e6}}).teams['B']!.books}}};
    expect(validateTrade(trade,atLine).legal).toBe(false); // no room or matching path, despite fitting apron
    const matchingTrade = swap('A',['a1'],'B',['b1']);
    const matching = buildContext({A:{payroll:180e6,players:[['a1',20e6,{contract:c,signAndTrade:{...state,priorSalary:19e6}}]]},B:{payroll:LF.apron1-1e6,players:[['b1',19e6]]}}, {date:'2026-08-01',transactionAt:'2026-08-01T11:00:00Z',offseason:true});
    expect(validateTrade(matchingTrade,matching).teams['B']?.postSalary).toBe(LF.apron1);
    expect(validateTrade(matchingTrade,matching).legal).toBe(true);
    expect(validateTrade(matchingTrade,matching).teams['B']?.path).toBe('MATCHING');
    const room = buildContext({A:{payroll:180e6,players:[['a1',20e6,{contract:c,signAndTrade:{...state,priorSalary:19e6}}]]},B:{payroll:LF.cap-1e6,players:[['b1',19e6]]}}, {date:'2026-08-01',transactionAt:'2026-08-01T11:00:00Z',offseason:true});
    const atCap = validateTrade(matchingTrade,room);
    expect(atCap.legal).toBe(true);
    expect(atCap.teams['B']).toMatchObject({postSalary:LF.cap,path:'CAP_ROOM',hardCapAfter:'APRON1'});
    const shortRoom = {...room,teams:{...room.teams,B:{...room.teams['B']!,books:{...room.teams['B']!.books,deadMoney:[{playerId:'dead',season:2026,amount:1}]}}}};
    expect(validateTrade(matchingTrade,shortRoom).legal).toBe(true);
    const tpeRecipient = buildContext({A:{payroll:180e6,players:[['a1',20e6,{contract:c,signAndTrade:state}]]},B:{payroll:LF.apron1-20e6,tpes:[{id:'tpe',amount:20e6,createdSeason:2026,expiresOn:'2027-06-30'}]}}, {date:'2026-08-01',transactionAt:'2026-08-01T11:00:00Z',offseason:true});
    expect(validateTrade(trade,tpeRecipient).legal).toBe(true);
    expect(validateTrade(trade,tpeRecipient).teams['B']).toMatchObject({path:'TPE',postSalary:LF.apron1,hardCapAfter:'APRON1'});
    for (const tpe of [
      {id:'short',amount:19_749_999,createdSeason:2026,expiresOn:'2027-06-30'},
      {id:'expired',amount:20e6,createdSeason:2026,expiresOn:'2026-07-31'},
      {id:'malformed',amount:20e6,createdSeason:2026,expiresOn:'2027-02-30'},
      {id:'future',amount:20e6,createdSeason:2027,expiresOn:'2027-06-30'},
    ]) {
      const invalid = {...tpeRecipient,teams:{...tpeRecipient.teams,B:{...tpeRecipient.teams['B']!,tpes:[tpe]}}};
      expect(codes(validateTrade(trade,invalid))).toContain('SALARY_MATCH_FAIL');
    }
    const tpeOver = {...tpeRecipient,teams:{...tpeRecipient.teams,B:{...tpeRecipient.teams['B']!,books:{...tpeRecipient.teams['B']!.books,deadMoney:[{season:2026,amount:1}]}}}};
    expect(codes(validateTrade(trade,tpeOver))).toContain('HARD_CAP_EXCEEDED');
    const over = {...matching,teams:{...matching.teams,B:{...matching.teams['B']!,books:{...matching.teams['B']!.books,deadMoney:[{playerId:'dead',season:2026,amount:1}]}}}};
    expect(codes(validateTrade(matchingTrade,over))).toContain('HARD_CAP_EXCEEDED');
    for (const signAndTrade of [{ ...state, finishedPriorSeasonOnRoster: false }, { ...state, regularSeasonStart: '2026-08-01' }]) {
      expect(validateTrade(trade, { ...ctx, players: { ...ctx.players, a1: { ...ctx.players['a1']!, signAndTrade } } }).legal).toBe(false);
    }
    expect(validateTrade(trade, { ...ctx, transactionAt: '2026-08-03T10:00:01Z' }).legal).toBe(false);
  });
  it('preserves odd-dollar BYC through the fractional expanded matching boundary', () => {
    const c = makeContract({id:'c-a1',playerId:'a1',teamId:'A',type:'SIGN_AND_TRADE',mechanism:'FULL_BIRD',startSeason:2026,salaries:[40_000_005,40_000_005,40_000_005]});
    const state = {signedAt:'2026-08-01T10:00:00Z',signingOpensAt:'2026-07-06T16:01:00Z',regularSeasonStart:'2026-10-20',finishedPriorSeasonOnRoster:true,priorSalary:8e6,nonBirdFirstYearLimit:9.6e6,signingTeamSalaryAfterSigning:180e6,fifthYearHigherMax:false};
    const context = (incoming:number) => buildContext({A:{payroll:180e6,players:[['a1',40_000_005,{contract:c,signAndTrade:state}]]},B:{payroll:180e6,players:[['b1',incoming]],tpes:[{id:'b-tpe',amount:40_000_005,createdSeason:2026,expiresOn:'2027-06-30'}]}}, {
      date:'2026-08-01',transactionAt:'2026-08-01T10:00:00Z',offseason:true,
      // Explicit fixture thresholds select the 125% + $250,000 branch.
      lf:{...LF,tradeBufferLow:1_000_000,tradeBreakHigh:2_000_000},
    });
    const proposal = swap('A',['a1'],'B',['b1']);
    // $20,000,002.50 * 125% + $250,000 = $25,250,003.125.
    const atBoundary = validateTrade(proposal,context(25_250_003));
    expect(atBoundary.legal).toBe(true);
    expect(atBoundary.teams['A']?.outgoing).toBe(20_000_002.5);
    const aboveBoundary = validateTrade(proposal,context(25_250_004));
    expect(aboveBoundary.violations).toContainEqual(expect.objectContaining({code:'SALARY_MATCH_FAIL',teamId:'A'}));
  });
  it('checks swaps and conditional protection rollovers in the post-trade inventory', () => {
    const picks: Record<string,DraftPick> = {};
    for (const t of ['A','B']) for (let y=2027;y<=2033;y++) {const id=t+'-'+y;picks[id]={id,draftYear:y,round:1,originalOwnerId:t,currentOwnerId:t};}
    picks['A-2027']={...picks['A-2027']!,currentOwnerId:'B',protection:{kind:'TOP_N',n:10},ifProtected:{kind:'ROLLOVER'}};
    const ctx=buildContext({A:{payroll:180e6},B:{payroll:180e6}}, {picks,stepienSwaps:[{id:'swap',holderTeamId:'A',pickIds:['A-2031','B-2031'],preference:'MOST_FAVORABLE',priority:1}]});
    const trade:Trade={teams:['A','B'],assets:[{kind:'PICK',pickId:'A-2029',from:'A',to:'B'}]};
    expect(codes(validateTrade(trade,ctx))).toContain('STEPIEN_VIOLATION');
    const substitute={id:'C-2028',draftYear:2028,round:1 as const,originalOwnerId:'C',currentOwnerId:'A'};
    expect(validateTrade(trade,{...ctx,picks:{...picks,[substitute.id]:substitute}}).legal).toBe(true);
  });
  it('refuses frozen swap-pool picks only for pools the trade touches', () => {
    const picks: Record<string,DraftPick> = {};
    for (const t of ['A','B','C']) for (let y=2027;y<=2033;y++) {const id=t+'-'+y;picks[id]={id,draftYear:y,round:2,originalOwnerId:t,currentOwnerId:t};}
    picks['C-2030']={...picks['C-2030']!,frozen:true};
    const ctx=buildContext({A:{payroll:180e6},B:{payroll:180e6}}, {picks,stepienSwaps:[{id:'c-b',holderTeamId:'C',pickIds:['C-2030','B-2030'],preference:'MOST_FAVORABLE',priority:1}]});
    // Unrelated pool: a frozen pick in C/B's exchange does not affect an A/B trade of other picks.
    const unrelated:Trade={teams:['A','B'],assets:[{kind:'PICK',pickId:'A-2029',from:'A',to:'B'}]};
    expect(validateTrade(unrelated,ctx).legal).toBe(true);
    // Touched pool: moving B-2030 would carry an exchange that includes the frozen C-2030.
    const touched:Trade={teams:['A','B'],assets:[{kind:'PICK',pickId:'B-2030',from:'B',to:'A'}]};
    expect(validateTrade(touched,ctx).violations).toContainEqual(expect.objectContaining({code:'FROZEN_PICK',assetId:'C-2030'}));
  });
});
