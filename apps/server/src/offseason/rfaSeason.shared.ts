import { hardCapLine, teamSalary } from '@nba/cba';
import { offerSheet, owner, player, saveMeta, team, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { advanceOffseason } from './calendar.js';
import { rosterCounts } from './cpuFreeAgency.js';
import { nextSeasonFinancials } from './financials.js';
import { teamSigningState } from './freeAgency.js';
import { offerSheetProposals } from './offerSheets.js';
import { qoLedger } from './qualifyingOffers.js';
import { rfaSeasonFixture } from './rfaFixture.js';
import { offseasonSettings } from './store.js';
import { savedMetaColumns } from '../save/settingsMemo.js';

// Require the real dataset: a skipped season probe proves nothing about restricted free agency.
// The fixture (rfaFixture.ts) gives every CPU team's QO-eligible expiring contract supported saved
// STANDARD evidence, so CPU front offices tender on their seeded policy and the season exercises QO
// acceptance, CPU offer sheets (cap room or NT-MLE) and CPU matching on the real imported books. The
// user's (CHI) undecided players lapse at the deadline, so no user decision stops the calendar.
const draftDone = (_s: SaveHandle, year: number) => ({ year, complete: true, unresolvedPickIds: [] });
const saves: SaveHandle[] = [];
const date = (s: SaveHandle) => savedMetaColumns(s).currentDate;

function resolvesCpuRestrictedFreeAgency(seed: number) {
  const s = rfaSeasonFixture(seed);
  saves.push(s);
  // This fixture tests restricted-rights execution and complete rosters. Explicitly fund its
  // imported future commitments, which may exceed the newly generated default owner policy.
  for (const t of s.db.select().from(team).all().filter(t => t.id !== 'CHI')) {
    s.db.update(owner).set({ spendingAuthority: 'NO_LIMIT', budgetTolerance: 1_000_000_000_000 }).where(eq(owner.teamId, t.id)).run();
  }
  const run = (to: string) => { while (date(s) < to) expect(advanceOffseason(s, draftDone, 'day').stoppedReason).toBe('COMPLETED'); };
  run('2027-10-04');
  const off = offseasonSettings(s);
  const ledger = Object.values(qoLedger(s)).filter(e => e.season === 2027 && e.teamId !== 'CHI');
  const tendered = ledger.filter(e => e.tendered);
  const sheets = offerSheetProposals(s).filter(p => p.season === 2027);
  const rows = s.db.select().from(offerSheet).all();
  const held = off.qoHeld?.[2027] ?? [];
  const accepted = Object.entries(off.qoPlayerResponses ?? {}).filter(([, r]) => r.status === 'ACCEPTED').map(([k]) => k.split(':')[1]!);
  const summary = { seed, tendered: tendered.length, proposals: sheets.length, signed: rows.length,
    matched: rows.filter(r => r.status === 'MATCHED').length, notMatched: rows.filter(r => r.status === 'NOT_MATCHED').length,
    qoAccepted: accepted.length, byConvention: Object.values(off.qoPlayerResponses ?? {}).filter(r => r.convention).length,
    ntMleSheets: rows.filter(r => r.terms.mechanism === 'NT_MLE').length, stillHeld: held.map(pid => ({ pid, reason: off.qoPlayerResponses?.[`2027:${pid}`]?.reason })),
    // QO_TRADE_VETO (user-ruled 2026-11-07): end-of-season Bird level of every acceptor; a NON_BIRD one is reported, not skipped.
    vetoBirdLevels: Object.values(off.qoPlayerResponses ?? {}).filter(r => r.status === 'ACCEPTED').map(r => r.vetoBirdLevel ?? 'MISSING'),
    decisions: Object.values(off.events ?? {}).filter(e => e.kind === 'OFFER_SHEET_MATCHED' || e.kind === 'OFFER_SHEET_NOT_MATCHED').map(e => e.summary) };
  console.log(JSON.stringify(summary));
  expect(tendered.length).toBeGreaterThan(0);
  for (const pid of accepted) expect(s.db.select().from(player).where(eq(player.personId, pid)).get()?.implicitVetoUntil, pid).toBe('2028-06-30');
  // Every signed sheet was decided by its CPU prior team; none is left binding the player.
  expect(rows.filter(r => r.status === 'PENDING')).toEqual([]);
  expect(sheets.filter(p => p.status === 'PENDING')).toEqual([]);
  for (const r of rows) expect(qoLedger(s)[`2027:${r.playerId}`]).toMatchObject({ offerSheetOutcome: r.status, resolvedContractId: `sheet-2027-${r.playerId}` });
  // Each tendered player either signed (QO acceptance or a sheet) or is reported as still held.
  for (const e of tendered) {
    const resolved = accepted.includes(e.playerId) || rows.some(r => r.playerId === e.playerId);
    expect(resolved || held.includes(e.playerId), e.playerId).toBe(true);
    expect(resolved && held.includes(e.playerId), e.playerId).toBe(false);
  }
  const counts = rosterCounts(s, 2027);
  const lf = nextSeasonFinancials(s, 2027)!.lf;
  const cpus = s.db.select().from(team).all().filter(t => t.id !== 'CHI');
  expect(cpus).toHaveLength(29);
  for (const t of cpus) {
    const st = teamSigningState(s, t.id, 2026);
    const c = counts.get(t.id)!;
    expect(c.standard, t.id).toBeGreaterThanOrEqual(14);
    expect(c.standard, t.id).toBeLessThanOrEqual(15);
    expect(c.twoWay, t.id).toBeLessThanOrEqual(3);
    expect(teamSalary(st.books, 2027, lf, { offseason: true }), t.id).toBeLessThanOrEqual(hardCapLine(st.hardCap, lf));
  }
}

/**
 * Registers one seed's describe block (Item 10: one test file per seed, `rfaSeason.seed{41,7,42}.test.ts`,
 * so vitest runs the seeds in parallel and each finishes in well under a minute).
 */
export function describeRfaSeason(seed: number): void {
  describe(`restricted free agency across a CPU offseason: seed ${seed}`, { timeout: 600_000 }, () => {
    afterEach(() => { for (const s of saves.splice(0)) if (s.sqlite.open) s.close(); });
    it(`resolves CPU restricted free agents and keeps CPU rosters season-ready for seed ${seed}`, () => resolvesCpuRestrictedFreeAgency(seed));
  });
}
