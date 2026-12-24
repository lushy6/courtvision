import { deriveLeagueFinancials, projectedRookieScaleFor, projectedRookieScaleFromSecondary2026For } from '@nba/cba';
import { inboxMessage, openSaveDb, saveMeta } from '@nba/schema';
import { afterEach, expect, it } from 'vitest';
import { cleanup, fixture, tempPath, track } from '../draft/testFixture.js';
import { resolveFinancials } from '../draft/financials.js';
import { draftReadiness } from '../draft/service.js';
import { ensureProjectedRookieScale, seasonFinancials } from '../save/financials.js';
import { advanceOffseason } from './calendar.js';
import { offseasonSettings, writeOffseasonSettings } from './store.js';

afterEach(cleanup);
// Published historical anchors followed by the exact persisted fictional 2027 cap.
const chain = [{ season: 2024, cap: 140_588_000 }, { season: 2025, cap: 154_647_000 }, { season: 2026, cap: 164_961_000 }, { season: 2027, cap: 170_000_000 }];
// New saves: the GAME projection re-anchored on the secondary-sourced, user-approved 2026 table.
const chain26 = chain.slice(2);
function setup(path = ':memory:') {
  const s = fixture({ path, financials: 'none' });
  writeOffseasonSettings(s, o => ({ ...o, financials: { 2027: { version: 1, season: 2027, growth: 170_000_000 / 164_961_000 - 1, priorCap: 164_961_000, date: '2027-06-20', lf: deriveLeagueFinancials(2027, 170_000_000, { isProjection: true }) } } }));
  return s;
}
const advance = (s: ReturnType<typeof setup>) => advanceOffseason(s, draftReadiness, 'day');
/** A legacy NBA2024_ANNUAL_CENTS_V1 envelope (saves created before the re-anchor). */
function legacyScale(s: ReturnType<typeof setup>, capChain = chain) {
  return projectedRookieScaleFor(2027, offseasonSettings(s).financials![2027]!.lf, { franchiseStartSeason: 2026, capChain })!;
}
/** A legacy envelope equivalent to what a new save persists. */
function legacyV2(s: ReturnType<typeof setup>) {
  return projectedRookieScaleFromSecondary2026For(2027, offseasonSettings(s).financials![2027]!.lf, { franchiseStartSeason: 2026, capChain: chain26 })!;
}
function embed(s: ReturnType<typeof setup>, gameScale: ReturnType<typeof legacyScale>) {
  writeOffseasonSettings(s, o => ({ ...o, financials: { ...o.financials, 2027: { ...o.financials![2027]!, gameScale } } }));
}
it('creates only at the calendar write after cap persistence and reuses canonical provenance across reopen with a changed seed', () => {
  const path = tempPath(); let s = setup(path);
  const before = s.db.select().from(saveMeta).get();
  expect(seasonFinancials(s, 2027)).toMatchObject({ ok: true, rookieScale: [] });
  expect(() => ensureProjectedRookieScale(s, 2027)).toThrow(/transaction/i);
  expect(s.db.select().from(saveMeta).get()).toEqual(before);
  advance(s);
  const saved = offseasonSettings(s).rookieScaleProjections![2027]!;
  expect(saved).toMatchObject({ kind: 'PROJECTED_GAME_SCALE', season: 2027, provenance: { algorithm: 'SECONDARY2026_ANNUAL_CENTS_V1', franchiseStartSeason: 2026, capChain: chain26 } });
  expect(offseasonSettings(s).financials![2027]!.gameScale).toBeUndefined();
  expect(resolveFinancials(s, 2027)).toMatchObject({ ok: true, rookieScale: saved.scale, projected: true });
  s.close(); s = track(openSaveDb(path)); s.db.update(saveMeta).set({ saveSeed: 999 }).run();
  advance(s);
  expect(offseasonSettings(s).rookieScaleProjections![2027]).toEqual(saved);
  expect(s.db.select().from(inboxMessage).all().filter(m => m.id === 'rookie-scale-projection-2027')).toHaveLength(1);
});
it('rolls the calendar, scale and event back if its inbox cannot be written', () => {
  const s = setup(); const before = s.db.select().from(saveMeta).get();
  s.sqlite.exec("CREATE TRIGGER fail_scale BEFORE INSERT ON inbox_message BEGIN SELECT RAISE(ABORT, 'scale rollback'); END");
  expect(() => advance(s)).toThrow('scale rollback');
  expect(s.db.select().from(saveMeta).get()).toEqual(before);
});
it('rejects malformed persisted scale provenance without writes or fallback', () => {
  const s = setup(); advance(s);
  writeOffseasonSettings(s, o => ({ ...o, rookieScaleProjections: { 2027: { ...o.rookieScaleProjections![2027]!, provenance: { ...o.rookieScaleProjections![2027]!.provenance, capChain: [] } } } }));
  const before = s.db.select().from(saveMeta).get();
  expect(seasonFinancials(s, 2027)).toEqual({ ok: false, reason: 'MALFORMED' });
  expect(() => advance(s)).toThrow(/malformed/i);
  expect(s.db.select().from(saveMeta).get()).toEqual(before);
});
it('reads a legacy envelope without writes and promotes it only on a calendar write, preserving its bytes', () => {
  const s = setup(), scale = legacyScale(s); embed(s, scale);
  const bytes = JSON.stringify(offseasonSettings(s).financials![2027]!.gameScale);
  const before = s.db.select().from(saveMeta).get();
  expect(seasonFinancials(s, 2027)).toMatchObject({ ok: true, rookieScale: scale.scale });
  expect(s.db.select().from(saveMeta).get()).toEqual(before);
  expect(offseasonSettings(s).rookieScaleProjections).toBeUndefined();
  advance(s);
  expect(offseasonSettings(s).rookieScaleProjections![2027]).toMatchObject({ ...scale, provenance: { ...scale.provenance, franchiseStartSeason: 2026 } });
  expect(JSON.stringify(offseasonSettings(s).financials![2027]!.gameScale)).toBe(bytes);
  advance(s);
  expect(s.db.select().from(inboxMessage).all().filter(m => m.id === 'rookie-scale-projection-2027')).toHaveLength(1);
});
it('rejects corrupted canonical amounts instead of falling back to an equivalent legacy envelope', () => {
  const s = setup(); advance(s); embed(s, legacyV2(s));
  const scale = structuredClone(offseasonSettings(s).rookieScaleProjections![2027]!);
  scale.scale[0]![0]! += 1;
  writeOffseasonSettings(s, o => ({ ...o, rookieScaleProjections: { 2027: scale } }));
  expect(seasonFinancials(s, 2027)).toEqual({ ok: false, reason: 'MALFORMED' });
});
it('retains full canonical cap-source provenance alongside equivalent legacy data and rejects conflicting envelopes', () => {
  const s = setup(); advance(s);
  const canonical = offseasonSettings(s).rookieScaleProjections![2027]!, scale = legacyV2(s);
  expect(canonical.provenance).toMatchObject({ franchiseStartSeason: 2026, capSources: [
    { ...chain[2], projected: false, source: 'https://pr.nba.com/2026-27-salary-cap/' },
    { ...chain[3], projected: true, source: 'save:settings.offseason.financials/2027' },
  ] });
  embed(s, scale);
  expect(seasonFinancials(s, 2027)).toMatchObject({ ok: true, rookieScale: scale.scale });
  advance(s);
  expect(offseasonSettings(s).rookieScaleProjections![2027]).toEqual(canonical);
  const conflict = structuredClone(scale); conflict.scale[0]![0]! += 1; embed(s, conflict);
  expect(seasonFinancials(s, 2027)).toEqual({ ok: false, reason: 'MALFORMED' });
  // A self-consistent envelope under the other algorithm still conflicts with the canonical scale.
  embed(s, legacyScale(s));
  expect(seasonFinancials(s, 2027)).toEqual({ ok: false, reason: 'MALFORMED' });
});
it('blocks a self-consistent legacy scale with alternate historical caps without promoting or changing it', () => {
  const s = setup();
  const scale = legacyScale(s, [{ season: 2024, cap: 140_588_000 }, { season: 2025, cap: 150_000_000 }, { season: 2026, cap: 160_000_000 }, { season: 2027, cap: 170_000_000 }]);
  embed(s, scale);
  const before = s.db.select().from(saveMeta).get();
  expect(seasonFinancials(s, 2027)).toEqual({ ok: false, reason: 'MALFORMED' });
  expect(() => advance(s)).toThrow(/malformed/i);
  expect(s.db.select().from(saveMeta).get()).toEqual(before);
});
