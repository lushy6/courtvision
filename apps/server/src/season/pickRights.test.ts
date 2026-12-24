import { existsSync, readFileSync, mkdtempSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveLeagueFinancials } from '@nba/cba';
import type { LeagueFile } from '@nba/league-import';
import { draftPick, game, inboxMessage, lotteryResult, pickProtection, saveMeta, season, swapRight, teamApronHistory, openSaveDb, type SaveHandle } from '@nba/schema';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeagueTemplate } from '../save/saveTemplate.js';
import { draftOrder } from '../draft/order.js';
import { evaluateSeasonFrozenPicks } from '../offseason/frozenPicks.js';
import { hydratePickSource, pickSourceReadiness } from '../save/pickSource.js';
import { SaveReader } from '../save/readModel.js';
import { validateTradeProposal } from '../transactions/tradeService.js';
import { draftLotteryView } from './lottery.js';
import { resolveFirstRoundRights, savedPickRights, settlePendingPickRightsInTransaction } from './pickRights.js';

const hasLeague = existsSync(DEFAULT_LEAGUE);
const league = hasLeague ? JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile : undefined as never;
describe.skipIf(!hasLeague)('saved first-round rights', () => {
  const saves: SaveHandle[] = [];
  afterEach(() => { for (const s of saves.splice(0)) s.close(); });
  function fixture(top: string[] = ['DAL', 'LAL', 'SAS', 'MIA', 'PHI']) {
    const save = createSaveFromLeagueTemplate(':memory:', league, { name: 'rights', saveSeed: 27 }); // seeded once per file (QO drift fix)
    saves.push(save);
    save.db.update(saveMeta).set({ currentDate: '2027-06-10' }).run();
    save.db.update(season).set({ phase: 'POST_FINALS_PRE_DRAFT' }).run();
    const ids = save.db.select().from(draftPick).where(and(eq(draftPick.draftYear, 2027), eq(draftPick.round, 1))).all().map((p) => p.originalOwnerId).sort();
    const order = [...top, ...ids.filter((id) => !top.includes(id))];
    order.forEach((id, i) => save.db.update(draftPick).set({ resolvedPickNumber: i + 1 }).where(eq(draftPick.id, `2027-R1-${id}`)).run());
    save.db.insert(lotteryResult).values({ season: 2026, seeds: order.slice(0, 14), combos: [], draws: [], finalOrder: order.slice(0, 14), tieBreaks: [] }).run();
    return save;
  }
  const pick = (s: SaveHandle, id: string) => s.db.select().from(draftPick).where(eq(draftPick.id, id)).get()!;
  function place(save: SaveHandle, id: string, slot: number) {
    const other = save.db.select().from(draftPick).where(and(eq(draftPick.draftYear, 2027), eq(draftPick.round, 1), eq(draftPick.resolvedPickNumber, slot))).get()!;
    const old = pick(save, `2027-R1-${id}`).resolvedPickNumber!;
    save.db.update(draftPick).set({ resolvedPickNumber: old }).where(eq(draftPick.id, other.id)).run();
    save.db.update(draftPick).set({ resolvedPickNumber: slot }).where(eq(draftPick.id, `2027-R1-${id}`)).run();
  }

  it.skip('settles saved draft claims without a user ruling and honors Denver’s top-five protection', () => {
    const save = fixture(['DEN', 'LAL', 'SAS', 'MIA', 'PHI']);
    completeSeason(save);
    expect(resolveFirstRoundRights(save)).toBe(true);
    expect(savedPickRights(save, 2026)!.entries.find(p => p.pickId === '2027-R1-DEN')?.status).toBe('PENDING');
    expect(savedPickRights(save, 2026)!.secondRound!.entries.some(p => p.status === 'PENDING')).toBe(true);
    const future = save.db.select().from(draftPick).all().filter(p => p.draftYear > 2027);
    const settle = save.sqlite.transaction(() => settlePendingPickRightsInTransaction(save, 2026));
    settle.immediate();
    settle.immediate();
    expect(draftOrder(save, 2027)[0]).toMatchObject({ status: 'OPEN', teamId: 'DEN', number: 1 });
    expect(savedPickRights(save, 2026)!.entries.find(p => p.pickId === '2027-R1-DEN'))
      .toMatchObject({ ownerId: 'DEN', status: 'RETAINED', resolutionSource: 'LEAGUE_OFFICE' });
    expect(savedPickRights(save, 2026)!.entries.every(p => p.status !== 'PENDING')).toBe(true);
    expect(savedPickRights(save, 2026)!.secondRound!.entries.every(p => p.status !== 'PENDING')).toBe(true);
    expect(save.db.select().from(draftPick).all().filter(p => p.draftYear > 2027)).toEqual(future);
    expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, 'league-pick-settlement-2026')).all()).toHaveLength(1);
  });

  it.skip('retains protected Miami, rolls its obligation into the existing 2028 placeholder and is idempotent', () => {
    const save = fixture();
    expect(resolveFirstRoundRights(save)).toBe(true);
    expect(pick(save, '2027-R1-MIA')).toMatchObject({ currentOwnerId: 'MIA', conveyed: false, resolvedPickNumber: 4, extinguished: false });
    expect(pick(save, '2028-R1-MIA')).toMatchObject({ currentOwnerId: 'CHA', chainParentId: '2027-R1-MIA' });
    const all = save.db.select().from(draftPick).all();
    expect(all).toHaveLength(420);
    expect(resolveFirstRoundRights(save)).toBe(false);
    expect(save.db.select().from(draftPick).all()).toEqual(all);
    expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, 'pick-rights-2026')).all()).toHaveLength(1);
  });

  it.skip.each([['MIL', 'NOP'], ['NOP', 'MIL']])('leaves a protected MIL/NOP pool award pending (%s first) without inventing a fallback', (better, worse) => {
    const save = fixture([better, 'BOS', 'CHI', worse]);
    const before = save.db.select().from(draftPick).all();
    expect(resolveFirstRoundRights(save)).toBe(true);
    const report = savedPickRights(save, 2026)!;
    expect(pick(save, `2027-R1-${worse}`)).toMatchObject({ currentOwnerId: 'NOP', conveyed: null });
    expect(report.entries.find((p) => p.pickId === `2027-R1-${worse}`)).toMatchObject({ status: 'PENDING', reason: expect.stringMatching(/top.four.*fallback/i) });
    expect(pick(save, `2027-R1-${better}`)).toMatchObject({ currentOwnerId: 'NOP', conveyed: better !== 'NOP' });
    expect(save.db.select().from(draftPick).all().filter((p) => p.draftYear > 2027))
      .toEqual(before.filter((p) => p.draftYear > 2027));
    const after = save.db.select().from(draftPick).all();
    expect(resolveFirstRoundRights(save)).toBe(false);
    expect(save.db.select().from(draftPick).all()).toEqual(after);
  });

  it.skip('conveys clear traded picks, applies sourced pools/swaps and keeps ambiguous conditions pending', () => {
    const save = fixture();
    resolveFirstRoundRights(save);
    expect(pick(save, '2027-R1-ATL')).toMatchObject({ currentOwnerId: 'SAS', conveyed: true });
    const report = savedPickRights(save, 2026)!;
    expect(report.entries.find((p) => p.pickId === '2027-R1-ATL')?.status).toBe('CONVEYED');
    // DAL, LAL and SAS sit inside their protections (slots 1-3), where the sources leave the fallback unclear.
    for (const id of ['DAL', 'LAL', 'SAS', 'DEN', 'LAC', 'OKC', 'TOR']) {
      expect(report.entries.find((p) => p.pickId === `2027-R1-${id}`)?.status, id).toBe('PENDING');
      expect(pick(save, `2027-R1-${id}`).conveyed).toBeNull();
    }
    expect(report.entries.filter((p) => p.status === 'PENDING').map((p) => p.pickId).sort()).toEqual(['DAL', 'DEN', 'LAC', 'LAL', 'OKC', 'SAS', 'TOR'].map((id) => `2027-R1-${id}`));
    expect(report.entries.filter((p) => p.status === 'PENDING').every((p) => p.reason.length > 0)).toBe(true);
    // Slots: BKN 7, CLE 11, HOU 15, MIL 19, MIN 20, NOP 21, UTA 29 (fixture order).
    const owners = Object.fromEntries(['BKN', 'HOU', 'MIL', 'NOP', 'CLE', 'MIN', 'UTA'].map((id) => [id, pick(save, `2027-R1-${id}`).currentOwnerId]));
    expect(owners).toEqual({ BKN: 'HOU', HOU: 'BKN', MIL: 'NOP', NOP: 'ATL', CLE: 'MEM', MIN: 'UTA', UTA: 'PHX' });
    expect(pick(save, '2027-R1-MIN').conveyed).toBe(true);
    expect(pick(save, '2027-R1-BOS')).toMatchObject({ currentOwnerId: 'BOS', conveyed: false });
    expect(report.distributions?.map((d) => d.ruleId).sort()).toEqual(['2027-R1-pool-CLE-MIN-UTA', '2027-R1-pool-MIL-NOP', '2027-R1-swap-HOU-BKN']);
    expect(report.distributions?.find((d) => d.ruleId === '2027-R1-pool-MIL-NOP')?.citations)
      .toContain('https://www.nba.com/hawks/news/hawks-acquire-dyson-daniels-e-j-liddell-larry-nance-jr-cody-zeller-and-2-future-first-round-draft-picks');
    expect(report.secondRound).toMatchObject({ status: 'UNAVAILABLE', reason: expect.stringMatching(/regular season is not complete/) });
    expect(save.db.select().from(draftPick).where(and(eq(draftPick.draftYear, 2027), eq(draftPick.round, 1))).all()).toHaveLength(30);
  });

  it.skip('allows an unprotected branch to convey without pretending its fallback has been implemented', () => {
    const save = fixture(['MIA', 'PHI']);
    // Force the three conditional firsts outside all their protection ranges.
    for (const [id, slot] of [['DAL', 28], ['LAL', 29], ['SAS', 30]] as const) place(save, id, slot);
    resolveFirstRoundRights(save);
    for (const id of ['DAL', 'LAL', 'SAS']) expect(pick(save, `2027-R1-${id}`).conveyed).toBe(true);
  });

  it.skip('applies both sides of the lottery and top-eight protection boundaries', () => {
    for (const retained of [true, false]) {
      const save = fixture();
      place(save, 'MIA', retained ? 14 : 15);
      place(save, 'PHI', retained ? 8 : 9);
      resolveFirstRoundRights(save);
      expect(pick(save, '2027-R1-MIA').currentOwnerId).toBe(retained ? 'MIA' : 'CHA');
      expect(pick(save, '2027-R1-PHI').currentOwnerId).toBe(retained ? 'PHI' : 'BKN');
      expect(pick(save, '2028-R1-MIA').currentOwnerId).toBe(retained ? 'CHA' : 'MIA');
      expect(pick(save, '2028-R1-PHI').currentOwnerId).toBe(retained ? 'BKN' : 'PHI');
      if (retained) expect(save.db.select().from(pickProtection).where(eq(pickProtection.pickId, '2028-R1-PHI')).get()).toMatchObject({ kind: 'TOP_N', rangeMax: 8, fallback: 'CONVERT_TO_SECONDS' });
    }
  });

  it.skip('blocks a rollover collision without overwriting an existing future obligation', () => {
    const save = fixture();
    save.db.update(draftPick).set({ currentOwnerId: 'BOS' }).where(eq(draftPick.id, '2028-R1-MIA')).run();
    resolveFirstRoundRights(save);
    expect(pick(save, '2028-R1-MIA').currentOwnerId).toBe('BOS');
    expect(pick(save, '2027-R1-MIA')).toMatchObject({ currentOwnerId: 'CHA', conveyed: null });
    expect(savedPickRights(save, 2026)!.entries.find((p) => p.pickId === '2027-R1-MIA')?.status).toBe('PENDING');
  });

  it('rolls back every write if the inbox announcement fails', () => {
    const save = fixture();
    const before = save.db.select().from(draftPick).all();
    const protections = save.db.select().from(pickProtection).all();
    save.db.insert(inboxMessage).values({ id: 'pick-rights-2026', date: '2027-05-09', category: 'LEAGUE', from: 'Test', subject: 'Conflict', body: '', actions: [], read: false, resolved: false }).run();
    expect(() => resolveFirstRoundRights(save)).toThrow();
    expect(save.db.select().from(draftPick).all()).toEqual(before);
    expect(save.db.select().from(pickProtection).all()).toEqual(protections);
    expect(savedPickRights(save, 2026)).toBeNull();
  });

  it('hydrates compatible older saves but refuses to attach source notes to changed ownership', () => {
    const save = fixture();
    const meta = save.db.select().from(saveMeta).get()!;
    save.db.update(saveMeta).set({ settings: { mode: meta.settings.mode, custom: 'keep' } }).run();
    expect(hydratePickSource(save, DEFAULT_LEAGUE)).toBe(true);
    expect(save.db.select().from(saveMeta).get()!.settings.custom).toBe('keep');
    save.db.update(saveMeta).set({ settings: { custom: 'keep' } }).run();
    save.db.update(draftPick).set({ currentOwnerId: 'BOS' }).where(eq(draftPick.id, '2027-R1-ATL')).run();
    expect(hydratePickSource(save, DEFAULT_LEAGUE)).toBe(false);
    expect(resolveFirstRoundRights(save)).toBe(false);
    expect(pick(save, '2027-R1-ATL').conveyed).toBeNull();
  });
  function addSwap(save: SaveHandle, id = 'bos-chi', pool = ['2027-R1-BOS', '2027-R1-CHI']) {
    save.db.insert(swapRight).values({ id, holderTeamId: 'CHI', counterpartyTeamId: 'BOS', draftYear: 2027, round: 1, kind: 'FAVORABLE', pool }).run();
  }
  it('atomically exchanges explicit assets, saves decisions and preserves every original position', () => {
    const save = fixture(); addSwap(save);
    const before = save.db.select().from(draftPick).all();
    expect(resolveFirstRoundRights(save)).toBe(true);
    expect(pick(save, '2027-R1-BOS').currentOwnerId).toBe('CHI');
    expect(pick(save, '2027-R1-CHI').currentOwnerId).toBe('BOS');
    expect(save.db.select().from(swapRight).get()?.exercised).toBe(true);
    expect(save.db.select().from(draftPick).all()).toHaveLength(before.length);
    const rows = save.db.select().from(draftPick).where(and(eq(draftPick.draftYear, 2027), eq(draftPick.round, 1))).all();
    expect(new Set(rows.map((r) => r.originalOwnerId)).size).toBe(30);
    expect(new Set(rows.map((r) => r.resolvedPickNumber)).size).toBe(30);
    const after = save.db.select().from(draftPick).all();
    expect(resolveFirstRoundRights(save)).toBe(false);
    expect(save.db.select().from(draftPick).all()).toEqual(after);
  });
  it.skip.each([['a real source condition', 'DEN'], ['a sourced distribution claiming the same pick', 'BKN']])('keeps a connected swap pending when %s touches one of its assets', (_label, team) => {
    const save = fixture(); addSwap(save, 'ambiguous', ['2027-R1-BOS', '2027-R1-CHI', `2027-R1-${team}`]);
    const before = pick(save, '2027-R1-BOS');
    resolveFirstRoundRights(save);
    expect(pick(save, before.id)).toEqual(before);
    expect(savedPickRights(save, 2026)!.entries.find((e) => e.pickId === before.id)?.status).toBe('PENDING');
    expect(save.db.select().from(swapRight).get()?.exercised).toBeNull();
    if (team === 'BKN') for (const id of ['BKN', 'HOU']) expect(pick(save, `2027-R1-${id}`)).toMatchObject({ currentOwnerId: id, conveyed: null });
  });
  it('does not guess missing pool assets or precedence for overlapping stored swaps', () => {
    for (const missing of [true, false]) {
      const save = fixture(); addSwap(save, 'one', missing ? ['2027-R1-BOS', 'absent'] : undefined);
      if (!missing) addSwap(save, 'two', ['2027-R1-CHI', '2027-R1-DET']);
      resolveFirstRoundRights(save);
      expect(savedPickRights(save, 2026)!.entries.find((e) => e.pickId === '2027-R1-BOS')?.status).toBe('PENDING');
      expect(pick(save, '2027-R1-BOS').currentOwnerId).toBe('BOS');
      expect(save.db.select().from(swapRight).all().every((r) => r.exercised === null)).toBe(true);
    }
  });
  it.skip('moves a penalized original to the end while retaining its traded owner', () => {
    const save = fixture();
    save.db.update(draftPick).set({ penaltyMoveToEnd: true }).where(eq(draftPick.id, '2027-R1-ATL')).run();
    const draw = save.db.select().from(lotteryResult).all();
    resolveFirstRoundRights(save);
    expect(pick(save, '2027-R1-ATL')).toMatchObject({ resolvedPickNumber: 30, currentOwnerId: 'SAS' });
    expect(save.db.select().from(lotteryResult).all()).toEqual(draw);
  });

  /** Drive the real B8 lifecycle so BOS's 2027 first drops to #30: frozen at the 2019 close (2019 + 8), above in 2020 and 2021. */
  function lifecycleDropToEnd(save: SaveHandle, teamId = 'BOS') {
    const lf = deriveLeagueFinancials(2026, 170_000_000);
    for (const s of [2019, 2020, 2021]) {
      save.db.insert(teamApronHistory).values({ teamId, season: s, status: 'SECOND_APRON', teamSalary: lf.apron2 + 1, taxLine: lf.tax, apron1: lf.apron1, apron2: lf.apron2, measuredDate: `${s + 1}-04-12` }).run();
      save.sqlite.transaction(() => evaluateSeasonFrozenPicks(save, s, `${s + 1}-04-12`, lf)).immediate();
    }
  }
  it('after a lifecycle drop to #30, a legacy save still hydrates, rights put the pick last and the draft order opens it', () => {
    const save = fixture();
    lifecycleDropToEnd(save);
    expect(pick(save, '2027-R1-BOS')).toMatchObject({ frozenTriggerSeason: 2019, frozenPermanent: true, penaltyMoveToEnd: true });
    // Legacy save without pick-source evidence: lifecycle-produced flags are supported state.
    const { pickSource: _old, ...settings } = save.db.select().from(saveMeta).get()!.settings;
    save.db.update(saveMeta).set({ settings }).run();
    expect(hydratePickSource(save, DEFAULT_LEAGUE)).toBe(true);
    expect(resolveFirstRoundRights(save)).toBe(true);
    expect(pick(save, '2027-R1-BOS').resolvedPickNumber).toBe(30);
    const entry = savedPickRights(save, 2026)!.entries.find((e) => e.pickId === '2027-R1-BOS')!;
    expect(entry.status).toBe('OWNED');
    const slot = draftOrder(save, 2027).find((p) => p.pickId === '2027-R1-BOS')!;
    expect(slot).toMatchObject({ round: 1, number: 30, overall: 30, status: 'OPEN', blockedReason: null });
    // Pick reports list it last and locked; the draft lottery view stays consistent.
    expect(draftLotteryView(save).firstRound.at(-1)).toMatchObject({ pickNumber: 30, originalOwnerId: 'BOS', rightsStatus: 'OWNED' });
    expect(new SaveReader(save).picks('BOS')!.owned.find((p) => p.id === '2027-R1-BOS')).toMatchObject({ frozen: true, lockedToEnd: true });
    // Trades still validate: the penalized pick is refused, an unrelated pick is not blocked by it.
    const refused = validateTradeProposal(save, { teams: ['BOS', 'CHI'], assets: [{ kind: 'PICK', pickId: '2029-R1-BOS', from: 'BOS', to: 'CHI' }] });
    expect(refused.validation.violations.map((v) => v.code)).toContain('FROZEN_PICK');
    const other = validateTradeProposal(save, { teams: ['CHI', 'DET'], assets: [{ kind: 'PICK', pickId: '2030-R2-CHI', from: 'CHI', to: 'DET' }] });
    expect(other.validation.violations.map((v) => v.code)).not.toContain('FROZEN_PICK');
  });
  it('still refuses to hydrate a penalty flag that disagrees with its lifecycle record', () => {
    const save = fixture();
    lifecycleDropToEnd(save);
    const { pickSource: _old, ...settings } = save.db.select().from(saveMeta).get()!.settings;
    save.db.update(saveMeta).set({ settings }).run();
    save.db.update(draftPick).set({ frozenTriggerSeason: 2018 }).where(eq(draftPick.id, '2027-R1-BOS')).run();
    expect(hydratePickSource(save, DEFAULT_LEAGUE)).toBe(false);
  });
  /** One final regular-season game between two teams that both carry a penalty. */
  function finalGame(save: SaveHandle, id: string, home: string, away: string) {
    save.db.insert(game).values({ id, season: 2026, seasonType: 'REGULAR_SEASON', date: '2027-04-01', homeTeamId: home, awayTeamId: away, status: 'FINAL',
      homeScore: 100, awayScore: 90, neutralSite: false, isPlayoffs: false, isCupGame: false, userInvolved: false }).run();
  }
  it.each([
    ['inverse winning percentage (best record at #30)', 'worse-chi', { BOS: 30, CHI: 29 }],
    ['the lottery-resolved order when records are equal (GAME convention)', 'equal', { BOS: 29, CHI: 30 }],
  ] as const)('orders multiple penalized picks by %s', (_label, records, expected) => {
    const save = fixture();
    for (const id of ['2027-R1-BOS', '2027-R1-CHI']) save.db.update(draftPick).set({ penaltyMoveToEnd: true }).where(eq(draftPick.id, id)).run();
    finalGame(save, 'pen-bos', 'BOS', 'DET');
    if (records === 'equal') finalGame(save, 'pen-chi', 'CHI', 'DET');
    else finalGame(save, 'pen-chi', 'DET', 'CHI');
    expect(resolveFirstRoundRights(save)).toBe(true);
    expect(savedPickRights(save, 2026)!.blocked).toBeUndefined();
    for (const [team, slot] of Object.entries(expected)) expect(pick(save, `2027-R1-${team}`).resolvedPickNumber).toBe(slot);
  });
  it.each(['inbox_message', 'save_meta'])('rolls back swaps, positions, protections and report on injected %s failure', (table) => {
    const save = fixture(); addSwap(save);
    save.db.update(draftPick).set({ penaltyMoveToEnd: true }).where(eq(draftPick.id, '2027-R1-ATL')).run();
    const before = save.db.select().from(draftPick).all();
    const protections = save.db.select().from(pickProtection).all();
    const swaps = save.db.select().from(swapRight).all();
    const meta = save.db.select().from(saveMeta).all();
    save.sqlite.exec('CREATE TRIGGER fail_rights BEFORE ' + (table === 'inbox_message' ? 'INSERT' : 'UPDATE') + ' ON ' + table + " BEGIN SELECT RAISE(ABORT, 'injected rights failure'); END");
    expect(() => resolveFirstRoundRights(save)).toThrow(/injected rights failure/);
    expect(save.db.select().from(draftPick).all()).toEqual(before);
    expect(save.db.select().from(pickProtection).all()).toEqual(protections);
    expect(save.db.select().from(swapRight).all()).toEqual(swaps);
    expect(save.db.select().from(saveMeta).all()).toEqual(meta);
  });

  it.skip('refuses to hydrate old saves with changed structured swaps or imposed penalties', () => {
    for (const change of ['swap', 'penalty', 'protection'] as const) {
      const save = fixture();
      const meta = save.db.select().from(saveMeta).get()!;
      const { pickSource: _old, ...settings } = meta.settings;
      save.db.update(saveMeta).set({ settings }).run();
      if (change === 'swap') addSwap(save);
      if (change === 'penalty') save.db.update(draftPick).set({ penaltyMoveToEnd: true }).where(eq(draftPick.id, '2027-R1-ATL')).run();
      if (change === 'protection') save.db.update(pickProtection).set({ rangeMax: 1 }).where(eq(pickProtection.pickId, '2027-R1-PHI')).run();
      expect(hydratePickSource(save, DEFAULT_LEAGUE)).toBe(false);
      expect(resolveFirstRoundRights(save)).toBe(false);
    }
  });
  it('replays deterministically from compatible old-save evidence and survives reopening', async () => {
    const a = fixture(); const b = fixture();
    for (const save of [a, b]) {
      const meta = save.db.select().from(saveMeta).get()!;
      const { pickSource: _old, ...settings } = meta.settings;
      save.db.update(saveMeta).set({ settings: { ...settings, customRightsTest: { keep: true } } }).run();
      expect(hydratePickSource(save, DEFAULT_LEAGUE)).toBe(true);
      addSwap(save);
      resolveFirstRoundRights(save, '2027-06-10');
    }
    expect(savedPickRights(a, 2026)).toEqual(savedPickRights(b, 2026));
    expect(a.db.select().from(draftPick).all()).toEqual(b.db.select().from(draftPick).all());
    const dir = mkdtempSync(join(tmpdir(), 'nba-b1-rights-')); const path = join(dir, 'rights.sqlite');
    await a.sqlite.backup(path);
    let reopened = openSaveDb(path);
    try {
      const rows = reopened.db.select().from(draftPick).all();
      const report = savedPickRights(reopened, 2026);
      expect(resolveFirstRoundRights(reopened)).toBe(false);
      expect(reopened.db.select().from(draftPick).all()).toEqual(rows);
      expect(savedPickRights(reopened, 2026)).toEqual(report);
      expect(reopened.db.select().from(swapRight).get()?.exercised).toBe(true);
      expect(reopened.db.select().from(saveMeta).get()!.settings.customRightsTest).toEqual({ keep: true });
      expect(reopened.db.select().from(inboxMessage).where(eq(inboxMessage.id, 'pick-rights-2026')).all()).toHaveLength(1);
      reopened.close(); reopened = openSaveDb(path);
      expect(savedPickRights(reopened, 2026)).toEqual(report);
      expect(resolveFirstRoundRights(reopened)).toBe(false);
    } finally { reopened.close(); unlinkSync(path); rmdirSync(dir); }
  });

  it('requires the draft-resolution phase and unconsumed expected state', () => {
    const save = fixture();
    save.db.update(season).set({ phase: 'REGULAR_SEASON_PRE_DEADLINE' }).run();
    expect(resolveFirstRoundRights(save)).toBe(false);
    expect(savedPickRights(save, 2026)).toBeNull();
    save.db.update(season).set({ phase: 'POST_FINALS_PRE_DRAFT' }).run();
    save.db.update(draftPick).set({ conveyed: true }).where(eq(draftPick.id, '2027-R1-BOS')).run();
    expect(resolveFirstRoundRights(save)).toBe(false);
  });
  it('persists ordered multi-team exchange decisions from explicit source priorities', () => {
    const save = fixture(); addSwap(save, 'first');
    save.db.insert(swapRight).values({ id: 'second', holderTeamId: 'DET', counterpartyTeamId: 'CHI', draftYear: 2027, round: 1, kind: 'FAVORABLE', pool: ['2027-R1-BOS', '2027-R1-CHI', '2027-R1-DET'] }).run();
    const meta = save.db.select().from(saveMeta).get()!;
    save.db.update(saveMeta).set({ settings: { ...meta.settings, pickSource: { ...(meta.settings.pickSource as object), swapPriorities: { first: 1, second: 2 } } } }).run();
    resolveFirstRoundRights(save);
    expect(pick(save, '2027-R1-BOS').currentOwnerId).toBe('DET');
    expect(pick(save, '2027-R1-CHI').currentOwnerId).toBe('BOS');
    expect(pick(save, '2027-R1-DET').currentOwnerId).toBe('CHI');
    expect(savedPickRights(save, 2026)!.swaps?.map((r) => r.ruleId)).toEqual(['first', 'second']);
    expect(save.db.select().from(swapRight).all().every((r) => r.exercised)).toBe(true);
  });

  // Ruling U15 (2F3). FICTIONAL EVIDENCE: the sourceRef is a labelled fixture, not an imported clause.
  const FICTIONAL_U15 = 'FICTIONAL-TEST-EVIDENCE: CHI may swap with BOS unless BOS lands in the protected range';
  const withSwapProtection = (save: SaveHandle, protection: unknown) => {
    const meta = save.db.select().from(saveMeta).get()!;
    save.db.update(saveMeta).set({ settings: { ...meta.settings, pickSource: { ...(meta.settings.pickSource as object), swapProtections: { 'bos-chi': protection } } } }).run();
  };
  it('U15: a sourced protected exchange inside its protection keeps both picks with their holders and persists a receipt', () => {
    const save = fixture(); addSwap(save);
    withSwapProtection(save, { pickId: '2027-R1-BOS', protection: { kind: 'RANGE', min: 1, max: 30 }, outcome: 'NO_EXCHANGE', sourceRef: FICTIONAL_U15 });
    expect(resolveFirstRoundRights(save)).toBe(true);
    expect(pick(save, '2027-R1-BOS').currentOwnerId).toBe('BOS');
    expect(pick(save, '2027-R1-CHI').currentOwnerId).toBe('CHI');
    expect(savedPickRights(save, 2026)!.swaps).toEqual([{ ruleId: 'bos-chi', exercised: false, receivedPickId: '2027-R1-CHI', returnedPickId: '2027-R1-CHI',
      outcome: 'PROTECTED_NO_EXCHANGE', protectedPickId: '2027-R1-BOS', sourceRef: FICTIONAL_U15 }]);
    expect(save.db.select().from(swapRight).get()!.exercised).toBe(false);
    // Replay is a no-op: the receipt is the decision.
    expect(resolveFirstRoundRights(save)).toBe(false);
  });
  it('U15: any other protected-exchange form or unsourced terms make the saved source unready (no rights written)', () => {
    for (const bad of [
      { pickId: '2027-R1-BOS', protection: { kind: 'TOP_N', n: 4 }, outcome: 'RETURN_ASSET', sourceRef: FICTIONAL_U15 },
      { pickId: '2027-R1-BOS', protection: { kind: 'TOP_N', n: 4 }, outcome: 'NO_EXCHANGE', sourceRef: '' },
      { pickId: '2027-R1-BOS', protection: { kind: 'TOP_N', n: 4, extra: 1 }, outcome: 'NO_EXCHANGE', sourceRef: FICTIONAL_U15 },
    ]) {
      const save = fixture(); addSwap(save);
      withSwapProtection(save, bad);
      expect(pickSourceReadiness(save).ready).toBe(false);
      const before = save.db.select().from(draftPick).all();
      resolveFirstRoundRights(save);
      expect(save.db.select().from(draftPick).all().map((p) => [p.id, p.currentOwnerId])).toEqual(before.map((p) => [p.id, p.currentOwnerId]));
      expect(save.db.select().from(swapRight).get()!.exercised).toBeNull();
    }
  });

  /** Two owed records for one original: rights must block readably instead of throwing out of progression. */
  function multiOwed(save: SaveHandle) {
    save.db.update(draftPick).set({ currentOwnerId: 'CHI' }).where(eq(draftPick.id, '2027-R1-BOS')).run();
    save.db.insert(draftPick).values({ ...pick(save, '2027-R1-BOS'), id: '2027-R1-BOS-dup', currentOwnerId: 'DET', resolvedPickNumber: null }).run();
  }
  /** Two imposed penalties without valid records (no final games) cannot be ordered. */
  function unorderablePenalties(save: SaveHandle) {
    save.db.delete(game).run();
    save.db.update(draftPick).set({ penaltyMoveToEnd: true }).where(eq(draftPick.id, '2027-R1-ATL')).run();
    save.db.update(draftPick).set({ penaltyMoveToEnd: true }).where(eq(draftPick.id, '2027-R1-BOS')).run();
  }
  const snapshot = (s: SaveHandle) => ({ picks: s.db.select().from(draftPick).all(), protections: s.db.select().from(pickProtection).all(), swaps: s.db.select().from(swapRight).all(), lottery: s.db.select().from(lotteryResult).all() });
  it.each([
    ['multiple owed records', multiOwed, /BOS/, 31],
    ['unorderable penalties', unorderablePenalties, /penalt/i, 30],
  ] as const)('blocks %s with a readable PENDING report, no partial writes and one announcement', (_label, arrange, reason, count) => {
    const save = fixture(); addSwap(save); arrange(save);
    const before = snapshot(save);
    expect(() => resolveFirstRoundRights(save)).not.toThrow();
    const report = savedPickRights(save, 2026)!;
    expect(report.blocked).toMatch(reason);
    expect(report.entries).toHaveLength(count);
    expect(report.entries.every((e) => e.status === 'PENDING' && reason.test(e.reason))).toBe(true);
    expect(snapshot(save)).toEqual(before);
    expect(resolveFirstRoundRights(save)).toBe(false);
    const notices = save.db.select().from(inboxMessage).where(eq(inboxMessage.id, 'pick-rights-2026')).all();
    expect(notices).toHaveLength(1);
    expect(notices[0]!.subject).toMatch(/blocked/i);
    expect(notices[0]!.body).toMatch(reason);
  });
  it.each([['multiple owed records', multiOwed], ['unorderable penalties', unorderablePenalties]] as const)(
    'opens a %s save from disk, stays blocked and announces once across reopening', async (_label, arrange) => {
      const save = fixture(); arrange(save);
      // One final game between uninvolved teams keeps startup from generating and simulating a season.
      save.db.insert(game).values({ id: 'regular-final', season: 2026, seasonType: 'REGULAR_SEASON', date: '2027-04-01', homeTeamId: 'NYK', awayTeamId: 'MIA', homeScore: 100, awayScore: 90, periods: 4, neutralSite: false, status: 'FINAL', isPlayoffs: false, isCupGame: false, userInvolved: false }).run();
      const before = snapshot(save).picks;
      const dir = mkdtempSync(join(tmpdir(), 'nba-b11-rights-')); const path = join(dir, 'blocked.sqlite');
      await save.sqlite.backup(path);
      try {
        for (let i = 0; i < 2; i++) {
          const reopened = openSaveDb(path);
          const app = buildApp(reopened);
          try {
            const response = await app.inject({ method: 'GET', url: '/api/draft-lottery' });
            expect(response.statusCode).toBe(200);
            expect(response.json().rights.blockedReason).toEqual(expect.any(String));
            expect(response.json().rights.status).not.toBe('COMPLETE');
            expect(reopened.db.select().from(draftPick).all()).toEqual(before);
            expect(reopened.db.select().from(inboxMessage).where(eq(inboxMessage.id, 'pick-rights-2026')).all()).toHaveLength(1);
          } finally { await app.close(); reopened.close(); }
        }
      } finally { unlinkSync(path); rmdirSync(dir); }
    });

  it.skip('re-evaluates a blocked report once the records are corrected: one resolution, one unblock notice, stable across reopening', async () => {
    const save = fixture(); multiOwed(save);
    save.db.insert(game).values({ id: 'regular-final', season: 2026, seasonType: 'REGULAR_SEASON', date: '2027-04-01', homeTeamId: 'NYK', awayTeamId: 'MIA', homeScore: 100, awayScore: 90, periods: 4, neutralSite: false, status: 'FINAL', isPlayoffs: false, isCupGame: false, userInvolved: false }).run();
    expect(resolveFirstRoundRights(save)).toBe(false);
    const blocked = savedPickRights(save, 2026)!;
    expect(blocked.blocked).toMatch(/BOS/);
    // Still-bad data is re-evaluated without any write.
    const changes = save.sqlite.prepare('SELECT total_changes() AS n').get();
    expect(resolveFirstRoundRights(save, '2027-06-11')).toBe(false);
    expect(save.sqlite.prepare('SELECT total_changes() AS n').get()).toEqual(changes);
    // Correct the records, then open from disk as a player would.
    save.db.delete(draftPick).where(eq(draftPick.id, '2027-R1-BOS-dup')).run();
    save.db.update(draftPick).set({ currentOwnerId: 'BOS' }).where(eq(draftPick.id, '2027-R1-BOS')).run();
    const dir = mkdtempSync(join(tmpdir(), 'nba-b12-unblock-')); const path = join(dir, 'unblock.sqlite');
    await save.sqlite.backup(path);
    let first: unknown;
    try {
      for (let i = 0; i < 2; i++) {
        const reopened = openSaveDb(path);
        const app = buildApp(reopened);
        try {
          const response = await app.inject({ method: 'GET', url: '/api/draft-lottery' });
          expect(response.statusCode).toBe(200);
          expect(response.json().rights.blockedReason).toBeUndefined();
          const report = savedPickRights(reopened, 2026)!;
          expect(report.blocked).toBeUndefined();
          expect(report.previousBlock).toEqual({ reason: blocked.blocked, date: blocked.date, resolvedAt: '2027-06-10' });
          expect(pick(reopened, '2027-R1-ATL')).toMatchObject({ currentOwnerId: 'SAS', conveyed: true });
          expect(reopened.db.select().from(inboxMessage).where(eq(inboxMessage.id, 'pick-rights-unblocked-2026')).all()).toHaveLength(1);
          expect(reopened.db.select().from(inboxMessage).where(eq(inboxMessage.id, 'pick-rights-2026')).all()).toHaveLength(1);
          const state = { picks: reopened.db.select().from(draftPick).all(), report };
          if (i === 0) first = state; else expect(state).toEqual(first);
        } finally { await app.close(); reopened.close(); }
      }
    } finally { unlinkSync(path); rmdirSync(dir); }
  });

  /** A complete regular season: every pair plays once and the alphabetically later team wins (ATL 0-29 … WAS 29-0). */
  function completeSeason(save: SaveHandle) {
    const ids = save.db.select().from(draftPick).where(and(eq(draftPick.draftYear, 2027), eq(draftPick.round, 1))).all().map((p) => p.originalOwnerId).sort();
    let n = 0;
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
      save.db.insert(game).values({ id: `rs-${n++}`, season: 2026, seasonType: 'REGULAR_SEASON', date: '2027-04-01', homeTeamId: ids[j]!, awayTeamId: ids[i]!, homeScore: 110, awayScore: 100, periods: 4, neutralSite: false, status: 'FINAL', isPlayoffs: false, isCupGame: false, userInvolved: false }).run();
    }
    return ids;
  }
  const r2 = (s: SaveHandle, id: string) => pick(s, `2027-R2-${id}`);

  it.skip('publishes the second-round order by inverse record and applies sourced second-round pools', () => {
    const save = fixture(); const ids = completeSeason(save);
    expect(resolveFirstRoundRights(save)).toBe(true);
    // Records are strictly ordered alphabetically, so the second round is ATL 1 … WAS 30 regardless of the lottery.
    for (const [i, id] of ids.entries()) expect(r2(save, id).resolvedPickNumber, id).toBe(i + 1);
    const report = savedPickRights(save, 2026)!;
    expect(report.secondRound?.status).toBe('PUBLISHED');
    const owners = Object.fromEntries(ids.map((id) => [id, r2(save, id).currentOwnerId]));
    expect(owners).toMatchObject({
      // HOU 11, IND 12, MIA 16, OKC 21 held by OKC: most to PHI, second to NYK, third OKC keeps, worst to SAS;
      // SAS then keeps the better of OKC (21) and its own (27); MIA gets SAS's own.
      IND: 'NYK', MIA: 'OKC', OKC: 'SAS', SAS: 'MIA',
      // GSW 10 / PHX 24 held by WAS: more favorable to PHI. PHI's three (GSW 10, HOU 11, PHI 23): second (HOU) to WAS.
      GSW: 'PHI', PHX: 'WAS', HOU: 'WAS', PHI: 'PHI',
      BOS: 'UTA', ORL: 'PHX', NOP: 'CHA', POR: 'POR', BKN: 'WAS', DAL: 'MIL',
      // Plain recorded conveyances and untraded picks.
      CHI: 'OKC', CHA: 'SAC', NYK: 'NOP', WAS: 'NYK', ATL: 'ATL',
      // Pending: the Stars' first is No. 2 here, so the recorded holder keeps the claim unresolved.
      LAL: 'BKN',
    });
    expect(report.secondRound!.entries.filter((e) => e.status === 'PENDING').map((e) => e.pickId).sort()).toEqual(['2027-R2-LAL', '2027-R2-POR']);
    for (const id of ids) {
      const status = report.secondRound!.entries.find((e) => e.pickId === `2027-R2-${id}`)!.status;
      expect(r2(save, id).conveyed, id).toBe(status === 'PENDING' ? null : status === 'CONVEYED');
    }
    expect(report.distributions?.filter((d) => d.round === 2).map((d) => d.ruleId).sort()).toEqual([
      '2027-R2-pool-BKN-DAL', '2027-R2-pool-BOS-ORL', '2027-R2-pool-GSW-PHX', '2027-R2-pool-HOU-IND-MIA-OKC', '2027-R2-pool-NOP-POR', '2027-R2-pool-PHI-three', '2027-R2-pool-SAS']);
    expect(save.db.select().from(draftPick).where(and(eq(draftPick.draftYear, 2027), eq(draftPick.round, 2))).all()).toHaveLength(30);
  });

  it.skip('conveys the Stars second only when their first-round slot is outside 1-4, as the source states', () => {
    const save = fixture(['MIA', 'PHI']); completeSeason(save);
    place(save, 'LAL', 29);
    resolveFirstRoundRights(save);
    expect(r2(save, 'LAL')).toMatchObject({ currentOwnerId: 'BKN', conveyed: true });
  });

  it.skip('leaves the second round unpublished, with first-round rights unaffected, when records are incomplete', () => {
    const save = fixture(); completeSeason(save);
    save.db.update(game).set({ status: 'SCHEDULED', homeScore: null, awayScore: null }).where(eq(game.id, 'rs-0')).run();
    expect(resolveFirstRoundRights(save)).toBe(true);
    const report = savedPickRights(save, 2026)!;
    expect(report.secondRound).toMatchObject({ status: 'UNAVAILABLE', reason: expect.stringMatching(/not complete/) });
    expect(report.secondRound!.entries).toHaveLength(30);
    expect(save.db.select().from(draftPick).where(and(eq(draftPick.draftYear, 2027), eq(draftPick.round, 2))).all().every((p) => p.resolvedPickNumber === null && p.conveyed === null)).toBe(true);
    expect(pick(save, '2027-R1-ATL')).toMatchObject({ currentOwnerId: 'SAS', conveyed: true });
  });

  it('rolls back second-round positions and pools with everything else if the announcement fails', () => {
    const save = fixture(); completeSeason(save);
    save.db.insert(inboxMessage).values({ id: 'pick-rights-2026', date: '2027-06-10', category: 'LEAGUE', from: 'Test', subject: 'Conflict', body: '', actions: [], read: false, resolved: false }).run();
    const before = save.db.select().from(draftPick).all();
    expect(() => resolveFirstRoundRights(save)).toThrow();
    expect(save.db.select().from(draftPick).all()).toEqual(before);
    expect(savedPickRights(save, 2026)).toBeNull();
  });
});
