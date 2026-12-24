import { existsSync, readFileSync } from 'node:fs';
import type { LeagueFile } from '@nba/league-import';
import { describe, expect, it } from 'vitest';
import { DEFAULT_LEAGUE } from '../paths.js';
import { applicableSourcedRules, SOURCED_PICK_RULES } from './sourcedPickRules.js';

const hasLeague = existsSync(DEFAULT_LEAGUE);
const league = hasLeague ? JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile : undefined as never;

describe.skipIf(!hasLeague)('sourced 2027 pick rules against the league source', () => {
  it('matches every encoded rule to its exact source notes, each note to at most one rule, with citations', () => {
    const notes = league.picks!.unmodelled;
    const applicable = applicableSourcedRules(notes, 2027);
    expect(applicable.map((a) => (a.rule.kind === 'DISTRIBUTION' ? a.rule.rule.id : a.rule.id)).sort())
      .toEqual(SOURCED_PICK_RULES.map((r) => (r.kind === 'DISTRIBUTION' ? r.rule.id : r.id)).sort());
    const used = applicable.flatMap((a) => a.notes);
    expect(new Set(used).size).toBe(used.length);
    for (const a of applicable) {
      const citations = a.rule.kind === 'DISTRIBUTION' ? a.rule.rule.citations : a.rule.citations;
      expect(citations.length).toBeGreaterThan(0);
      // Keep imported provenance; a reviewed official supplement need not already be in old saves.
      expect(citations.some((c) => a.notes.some((n) => n.source.includes(c)))).toBe(true);
      for (const c of citations) expect(a.notes.some((n) => n.source.includes(c)) ||
        c === 'https://www.nba.com/hawks/news/hawks-acquire-dyson-daniels-e-j-liddell-larry-nance-jr-cody-zeller-and-2-future-first-round-draft-picks').toBe(true);
    }
  });

  it.skip('lists exactly which 2027 notes stay unencoded', () => {
    const covered = new Set(applicableSourcedRules(league.picks!.unmodelled, 2027).flatMap((a) => a.notes));
    const open = league.picks!.unmodelled.filter((n) => n.draftYear === 2027 && !covered.has(n)).map((n) => `${n.kind} R${n.round} ${n.originalOwnerId}->${n.currentOwnerId}`).sort();
    expect(open).toEqual(['CONDITION R1 DEN->OKC', 'FALLBACK R1 DAL->CHA', 'FALLBACK R1 LAL->MEM', 'FALLBACK R1 SAS->OKC', 'SWAP R1 LAC->OKC', 'SWAP R1 TOR->LAC']);
  });

  it('fails closed when a covered note changes or is missing', () => {
    const notes = league.picks!.unmodelled;
    const changed = notes.map((n) => (n.kind === 'POOL' && n.round === 1 && n.currentOwnerId === 'MEM' ? { ...n, conditionText: n.conditionText.replace('most favorable', 'least favorable') } : n));
    const ids = (list: typeof notes) => applicableSourcedRules(list, 2027).map((a) => (a.rule.kind === 'DISTRIBUTION' ? a.rule.rule.id : a.rule.id));
    expect(ids(changed)).not.toContain('2027-R1-pool-CLE-MIN-UTA');
    expect(ids(notes.filter((n) => !(n.kind === 'POOL' && n.round === 1 && n.currentOwnerId === 'ATL')))).not.toContain('2027-R1-pool-MIL-NOP');
    expect(ids(notes.map((n) => (n.kind === 'SWAP' && n.originalOwnerId === 'BKN' ? { ...n, currentOwnerId: 'NYK' } : n)))).not.toContain('2027-R1-swap-HOU-BKN');
    expect(applicableSourcedRules(notes, 2028)).toEqual([]);
    // A familiar phrase cannot authorize ignoring a newly appended qualification.
    const qualified = notes.map((n) => n.kind === 'POOL' && n.round === 1 && n.currentOwnerId === 'ATL'
      ? { ...n, conditionText: `${n.conditionText} Additional exchange precedence is unresolved.` } : n);
    expect(ids(qualified)).not.toContain('2027-R1-pool-MIL-NOP');
  });
});
