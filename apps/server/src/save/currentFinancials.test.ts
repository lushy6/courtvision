import { existsSync, readFileSync } from 'node:fs';
import { inboxMessage, leagueFinancials, saveMeta } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fixture, insertFinancialsRow } from '../draft/testFixture.js';
import { ensureCapProjection } from '../offseason/financials.js';
import { buildMarketModel } from '../offseason/market.js';
import { offseasonContext } from '../offseason/options.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from './newSave.js';
import { seasonFinancials } from './financials.js';
import { SaveReader } from './readModel.js';

afterEach(cleanup);

describe('current financial lookup', () => {
  it('reads the canonical persisted projection without writes when a league row is absent', () => {
    const save = fixture({ financials: 'scale' });
    const reader = new SaveReader(save);
    const before = save.sqlite.prepare('SELECT total_changes() AS n').get();
    const fin = seasonFinancials(save, 2027);
    expect(fin.ok).toBe(true);
    if (!fin.ok) throw new Error(fin.reason);
    expect(reader.financials(2027)).toEqual(fin.lf);
    expect(save.sqlite.prepare('SELECT total_changes() AS n').get()).toEqual(before);
  });

  it('fails closed for missing, malformed and conflicting saved financial context', () => {
    const save = fixture({ financials: 'none' });
    const reader = new SaveReader(save);
    expect(() => reader.financials(2026)).toThrow(/MISSING/);
    insertFinancialsRow(save, 2026, []);
    save.db.update(leagueFinancials).set({ cap: -1 }).where(eq(leagueFinancials.season, 2026)).run();
    expect(() => reader.financials(2026)).toThrow(/MALFORMED/);
    const meta = save.db.select().from(saveMeta).get()!;
    save.db.update(saveMeta).set({ settings: { ...meta.settings, offseason: { financials: { 2027: { cap: 170_000_000 } } } } }).run();
    expect(() => reader.financials(2027)).toThrow(/MALFORMED/);
  });

  it('never projects next-season figures from a malformed current league row', () => {
    const save = fixture({ financials: 'none' });
    insertFinancialsRow(save, 2026, []);
    save.db.update(leagueFinancials).set({ cap: -1 }).where(eq(leagueFinancials.season, 2026)).run();
    const before = save.db.select().from(saveMeta).get()!.settings, inbox = save.db.select().from(inboxMessage).all();
    expect(() => save.sqlite.transaction(() => ensureCapProjection(save, offseasonContext(save))).immediate()).toThrow(/2026/);
    expect(save.db.select().from(saveMeta).get()!.settings).toEqual(before);
    expect(save.db.select().from(inboxMessage).all()).toEqual(inbox);
  });

  it.skipIf(!existsSync(DEFAULT_LEAGUE))('prices the market only from the canonical current-season figures', () => {
    const save = createSaveFromLeague(':memory:', JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')), { name: 'Market', saveSeed: 5, userTeamId: 'BOS' });
    try {
      expect(buildMarketModel(save, 2026).shareFor(80)).toBeGreaterThan(0);
      save.db.update(leagueFinancials).set({ cap: -1 }).where(eq(leagueFinancials.season, 2026)).run();
      expect(buildMarketModel(save, 2026).shareFor(80)).toBe(0);
    } finally { save.close(); }
  });
});
