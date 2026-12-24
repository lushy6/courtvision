import { deriveSeed, Rng } from '@nba/core';
import { bigBoard, draftPick, person, player, prospect, rosterSlot, saveMeta, type SaveHandle } from '@nba/schema';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { chooseCandidate, groupDepth, POSITIONAL_NEED, positionalNeedModifier, selectProspect, simulateDraft } from './select.js';
import { draftRoomView } from './room.js';
import { cleanup, fixture, teamId } from './testFixture.js';

afterEach(cleanup);

describe('positional need modifier (work-queue Item 6)', () => {
  const depth = (guards: number, wings: number, bigs: number) => ({ GUARD: guards, WING: wings, BIG: bigs });

  it('keeps picks 1-5 and unnumbered picks pure best-player-available', () => {
    expect(POSITIONAL_NEED).toEqual({ bpaThroughPick: 5, modifier: 2, surplus: 3, deficit: 1 });
    for (const pick of [1, 2, 3, 4, 5, null]) {
      expect(positionalNeedModifier(depth(0, 0, 5), 'C', pick)).toBe(0);
      expect(positionalNeedModifier(depth(0, 0, 0), 'SF', pick)).toBe(0);
    }
  });

  it('penalises a surplus group, rewards a deficit group and is neutral in between, from pick 6 to 60', () => {
    for (const pick of [6, 8, 30, 31, 60]) {
      // Centre group (one position): surplus at 3+, deficit at 1 or fewer.
      expect(positionalNeedModifier(depth(5, 5, 3), 'C', pick)).toBe(-2);
      expect(positionalNeedModifier(depth(5, 5, 2), 'C', pick)).toBe(0);
      expect(positionalNeedModifier(depth(5, 5, 1), 'C', pick)).toBe(2);
      // Combined groups use the same 1/2/3 boundaries, regardless of their number of positions.
      for (const pos of ['PG', 'SG']) {
        expect(positionalNeedModifier(depth(6, 5, 2), pos, pick)).toBe(-2);
        expect(positionalNeedModifier(depth(5, 5, 2), pos, pick)).toBe(-2);
        expect(positionalNeedModifier(depth(3, 5, 2), pos, pick)).toBe(-2);
        expect(positionalNeedModifier(depth(2, 5, 2), pos, pick)).toBe(0);
        expect(positionalNeedModifier(depth(1, 5, 2), pos, pick)).toBe(2);
        expect(positionalNeedModifier(depth(0, 5, 2), pos, pick)).toBe(2);
      }
      for (const pos of ['SF', 'PF']) {
        expect(positionalNeedModifier(depth(5, 7, 2), pos, pick)).toBe(-2);
        expect(positionalNeedModifier(depth(5, 4, 2), pos, pick)).toBe(-2);
        expect(positionalNeedModifier(depth(5, 3, 2), pos, pick)).toBe(-2);
        expect(positionalNeedModifier(depth(5, 2, 2), pos, pick)).toBe(0);
        expect(positionalNeedModifier(depth(5, 1, 2), pos, pick)).toBe(2);
        expect(positionalNeedModifier(depth(5, 0, 2), pos, pick)).toBe(2);
      }
      expect(positionalNeedModifier(depth(0, 0, 0), 'G-F', pick)).toBe(0); // unknown position: no term
    }
  });

  it('counts depth by primary position group', () => {
    expect(groupDepth(['PG', 'SG', 'SG', 'SF', 'PF', 'C', 'C', null, 'XX'])).toEqual({ GUARD: 3, WING: 2, BIG: 2 });
  });

  it('leaves the seeded choice unchanged when the need term is zero or uniform (same draw order)', () => {
    for (let seed = 0; seed < 200; seed++) {
      const ranks = [1, 2, 3, 4, 5, 6];
      // The pre-Item-6 loop, verbatim.
      const old = new Rng(deriveSeed(seed, 'draft-ai-test'));
      let best = 'p1', bestScore = -Infinity;
      for (const r of ranks) { const s = -r + old.nextNormal(0, 2); if (s > bestScore) { bestScore = s; best = `p${r}`; } }
      for (const need of [0, 2, -2]) {
        expect(chooseCandidate(ranks.map(r => ({ id: `p${r}`, rank: r, need })), new Rng(deriveSeed(seed, 'draft-ai-test')))).toBe(best);
      }
    }
  });

  it('moves a centre-stacked team at pick 8 from the top-ranked centre to the adjacent-ranked wing', () => {
    // Two wings are neutral under the literal combined-group threshold, isolating the centre surplus.
    const stacked = depth(5, 2, 3), bpaTeam = depth(5, 2, 2);
    let wingStacked = 0, wingNeutral = 0;
    const N = 1000;
    for (let seed = 0; seed < N; seed++) {
      const board = (d: ReturnType<typeof depth>) => [
        { id: 'C1', rank: 8, need: positionalNeedModifier(d, 'C', 8) },
        { id: 'W1', rank: 9, need: positionalNeedModifier(d, 'SF', 8) },
        { id: 'C2', rank: 10, need: positionalNeedModifier(d, 'C', 8) },
      ];
      if (chooseCandidate(board(stacked), new Rng(deriveSeed(seed, 'need'))) === 'W1') wingStacked++;
      if (chooseCandidate(board(bpaTeam), new Rng(deriveSeed(seed, 'need'))) === 'W1') wingNeutral++;
    }
    expect(wingStacked / N).toBeGreaterThan(0.55); // the wing is now the usual choice (603 / 1000 at merge)
    expect(wingNeutral / N).toBeLessThan(0.4);   // without the surplus, the higher-ranked centre usually goes first
  });
});

describe('positional need in the CPU draft (work-queue Item 6)', () => {
  /** Adds `count` standard-contract centres to `team`'s roster. */
  function stackCentres(save: SaveHandle, team: string, count: number) {
    for (let i = 0; i < count; i++) {
      const id = `${team}-big-${i}`;
      save.db.insert(person).values({ id, firstName: 'Big', lastName: `${i}`, nationality: ['USA'], kind: 'PLAYER' }).run();
      save.db.insert(player).values({
        personId: id, positions: ['C'], archetypePrimary: 'RIM_PROTECTOR', archetypeSecondary: null, jerseyNumber: null, yos: 3, draftYear: null,
        draftRound: null, draftPick: null, draftTeamId: null, birdClock: null, noTradeClause: false, implicitVetoUntil: null, tradeEligibleDate: null,
        aggregationEligibleDate: null, reacquireBlocks: null, injuryStatus: 'HEALTHY', agentId: null, retiredSeason: null, dataQuality: {},
      } as typeof player.$inferInsert).run();
      save.db.insert(rosterSlot).values({ id: `slot-${id}`, teamId: team, playerId: id, slotType: 'STANDARD', since: '2026-10-01',
        twoWayActiveGames: 0, isInactive: false }).run();
    }
  }
  /** The top six available prospects on the media board, in rank order. */
  function topAvailable(save: SaveHandle): string[] {
    const taken = new Set(save.db.select().from(draftPick).all().map(p => p.resolvedPlayerId).filter(Boolean));
    const board = save.db.select().from(bigBoard).where(and(eq(bigBoard.draftYear, 2027), isNull(bigBoard.teamId))).orderBy(desc(bigBoard.date)).get()!;
    return [...board.entries].sort((a, b) => a.rank - b.rank).map(e => e.prospectId).filter(id => !taken.has(id)).slice(0, 6);
  }
  /** Runs picks up to (not including) overall `pick`, then rewrites the six candidates' positions. */
  function onClockAt(save: SaveHandle, pick: number, seed: number) {
    save.db.update(saveMeta).set({ saveSeed: seed }).run();
    // The user (T05) holds picks 3 and 6 in the fixture: it takes the top available prospect.
    for (let room = draftRoomView(save); room.onClock!.overall! < pick; room = draftRoomView(save)) {
      if (room.onClock!.isUser) selectProspect(save, { pickId: room.onClock!.pickId, prospectId: room.available[0]!.id });
      else simulateDraft(save, 'round', 1);
    }
    const top = topAvailable(save);
    top.forEach((id, i) => save.db.update(prospect).set({ position: i === 1 ? 'SF' : 'C' }).where(eq(prospect.personId, id)).run());
    return top;
  }
  const chosen = (save: SaveHandle, pickId: string) => save.db.select().from(draftPick).where(eq(draftPick.id, pickId)).get()!.resolvedPlayerId;

  it('a team stacked at centre takes the adjacent-ranked wing at pick 8 more often than an unstacked team', () => {
    let wingStacked = 0, wingControl = 0;
    const seeds = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    for (const seed of seeds) {
      for (const stacked of [true, false]) {
        const save = fixture();
        const top = onClockAt(save, 8, seed);
        expect(draftRoomView(save).onClock).toMatchObject({ overall: 8, teamId: teamId(7) });
        if (stacked) stackCentres(save, teamId(7), 3);
        simulateDraft(save, 'round', 1);
        if (chosen(save, 'r1-T07') === top[1]) { if (stacked) wingStacked++; else wingControl++; }
      }
    }
    expect(wingStacked).toBeGreaterThan(wingControl);
    expect(wingStacked).toBeGreaterThanOrEqual(seeds.length / 2);
  });

  it('keeps picks 1-5 pure BPA: a centre stack does not change pick 1', () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const picks = [true, false].map(stacked => {
        const save = fixture();
        onClockAt(save, 1, seed);
        if (stacked) stackCentres(save, teamId(0), 4);
        simulateDraft(save, 'round', 1);
        return chosen(save, 'r1-T00');
      });
      expect(picks[0]).toBe(picks[1]);
    }
  });

  it('ignores two-way roster slots when measuring a combined group at the neutral/surplus boundary', () => {
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      const picks = [false, true].map(withTwoWay => {
        const save = fixture();
        onClockAt(save, 8, seed);
        stackCentres(save, teamId(7), withTwoWay ? 3 : 2);
        if (withTwoWay) save.db.update(rosterSlot).set({ slotType: 'TWO_WAY' }).where(eq(rosterSlot.playerId, `${teamId(7)}-big-2`)).run();
        expect(save.db.select().from(rosterSlot).where(and(eq(rosterSlot.teamId, teamId(7)), eq(rosterSlot.slotType, 'STANDARD'))).all()).toHaveLength(2);
        simulateDraft(save, 'round', 1);
        return chosen(save, 'r1-T07');
      });
      expect(picks[1], `seed ${seed}: two-way depth must not turn two standard centres into a surplus`).toBe(picks[0]);
    }
  });
});
