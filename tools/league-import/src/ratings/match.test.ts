// tools/league-import/src/ratings/match.test.ts
import { describe, expect, it } from 'vitest';
import { MIN_MATCH_RATE, csvPositionBuckets, matchPlayers, normalizeName, resolveTeam, type MatchablePlayer, type ReviewEntry } from './match.js';

const row = (player_name: string, team: string): ReadonlyMap<string, string> =>
  new Map([['player_name', player_name], ['team', team]]);

const player = (id: string, name: string, teamId: string, qualifiedMinutes = 1500): MatchablePlayer =>
  ({ id, name, teamId, qualifiedMinutes });

const posRow = (player_name: string, team: string, position: string): ReadonlyMap<string, string> =>
  new Map([['player_name', player_name], ['team', team], ['position', position]]);

const posPlayer = (id: string, name: string, teamId: string, positions: readonly string[]): MatchablePlayer =>
  ({ id, name, teamId, qualifiedMinutes: 1500, positions });

describe('normalizeName', () => {
  it('strips diacritics, punctuation, case and generational suffixes', () => {
    expect(normalizeName('Elió Belčroft')).toBe('elio belcroft');
    expect(normalizeName("Fe'nn Ashvale")).toBe('fenn ashvale');
    expect(normalizeName('Jaren Vale Jr.')).toBe('jaren vale');
    expect(normalizeName('Ivo Ashvale II')).toBe('ivo ashvale');
    expect(normalizeName('  Luka   Elmgate  ')).toBe('luka elmgate');
  });
});

describe('resolveTeam', () => {
  it('resolves the canonical id and known source aliases', () => {
    expect(resolveTeam('BKN')).toBe('BKN');
    expect(resolveTeam('BRK')).toBe('BKN');
    expect(resolveTeam('bkn')).toBe('BKN');
  });

  it('throws on an unknown code rather than guessing', () => {
    expect(() => resolveTeam('ZZZ')).toThrow(/unknown team code/i);
  });
});

describe('matchPlayers', () => {
  it('matches a unique normalised name and team as NAME_TEAM', () => {
    const out = matchPlayers({ rows: [row('Elio Belcroft', 'DEN')], players: [player('jokicni01', 'Elio Belcroft', 'DEN')], reviewMap: [] });
    expect(out.byPlayerId.get('jokicni01')).toEqual({ rowIndex: 0, match: 'NAME_TEAM' });
    expect(out.matchRate).toBe(1);
  });

  it('never guesses an ambiguous name and leaves both players unmatched', () => {
    const rows = [row('Jaren Jackson', 'MEM')];
    const players = [player('a', 'Jaren Jackson', 'MEM'), player('b', 'Jaren Jackson Jr.', 'MEM')];
    const out = matchPlayers({ rows, players, reviewMap: [] });
    expect(out.byPlayerId.size).toBe(0);
    expect(out.unmatchedPlayerIds.sort()).toEqual(['a', 'b']);
  });

  it('resolves an ambiguous name through the review map as REVIEW_MAP', () => {
    const rows = [row('Jaren Jackson', 'MEM')];
    const players = [player('a', 'Jaren Jackson', 'MEM'), player('b', 'Jaren Jackson Jr.', 'MEM')];
    const reviewMap: ReviewEntry[] = [{ csvName: 'Jaren Jackson', csvTeam: 'MEM', playerId: 'b', reason: 'test' }];
    const out = matchPlayers({ rows, players, reviewMap });
    expect(out.byPlayerId.get('b')).toEqual({ rowIndex: 0, match: 'REVIEW_MAP' });
    expect(out.unmatchedPlayerIds).toEqual(['a']);
  });

  it('matches a unique name across teams, which is how offseason movers are picked up', () => {
    // The CSV's team is the player's team in the BASELINE season; the roster's is their team NOW.
    // Requiring the two to agree drops every player who moved over the offseason — measured against
    // the real 2025-26 export that is 76 of the 314 qualified players, putting the match rate at
    // 75.5%, under the 90% floor, so the import could never run. Name is the identifier here; team is
    // only a tie-breaker.
    const out = matchPlayers({ rows: [row('Elio Belcroft', 'DEN')], players: [player('x', 'Elio Belcroft', 'BOS')], reviewMap: [] });
    expect(out.byPlayerId.get('x')).toEqual({ rowIndex: 0, match: 'NAME_TEAM' });
    expect(out.unmatchedPlayerIds).toEqual([]);
  });

  it('uses team to break a tie when two league players share a name', () => {
    const rows = [row('Jaren Jackson', 'MEM')];
    const players = [player('a', 'Jaren Jackson', 'UTA'), player('b', 'Jaren Jackson Jr.', 'MEM')];
    const out = matchPlayers({ rows, players, reviewMap: [] });
    expect(out.byPlayerId.get('b')).toEqual({ rowIndex: 0, match: 'NAME_TEAM' });
    expect(out.unmatchedPlayerIds).toEqual(['a']);
  });

  it('never guesses a shared name that team cannot single out', () => {
    // Keying on name must not slide into matching names LOOSELY. Two league players share this name
    // and neither is on the row's team, so there is no evidence to choose between them and neither is
    // touched. This is the fail-closed guarantee that paying attention to team alone used to provide.
    const rows = [row('Jaren Jackson', 'DEN')];
    const players = [player('a', 'Jaren Jackson', 'UTA'), player('b', 'Jaren Jackson Jr.', 'MEM')];
    const out = matchPlayers({ rows, players, reviewMap: [] });
    expect(out.byPlayerId.size).toBe(0);
    expect(out.ambiguousRows).toEqual([0]);
    expect(out.unmatchedPlayerIds.sort()).toEqual(['a', 'b']);
  });

  it('reports CSV rows with no league player without failing', () => {
    const out = matchPlayers({ rows: [row('Retired Guy', 'BOS')], players: [], reviewMap: [] });
    expect(out.csvRowsWithoutPlayer).toEqual([0]);
  });

  it('measures matchRate over qualified players only', () => {
    const rows = [row('Star Player', 'BOS')];
    const players = [player('s', 'Star Player', 'BOS', 1500), player('deep', 'Bench Guy', 'BOS', 10)];
    const out = matchPlayers({ rows, players, reviewMap: [] });
    expect(out.matchRate).toBe(1);
    expect(MIN_MATCH_RATE).toBe(0.9);
  });

  it('rejects a review entry pointing at an unknown player id', () => {
    const reviewMap: ReviewEntry[] = [{ csvName: 'Ghost', csvTeam: 'BOS', playerId: 'nope', reason: 'test' }];
    expect(() => matchPlayers({ rows: [row('Ghost', 'BOS')], players: [], reviewMap })).toThrow(/unknown player id/i);
  });

  it('treats two rows resolving to one player as a conflict and uses neither', () => {
    const rows = [row('Traded Guy', 'BOS'), row('Traded Guy', 'BOS')];
    const out = matchPlayers({ rows, players: [player('t', 'Traded Guy', 'BOS')], reviewMap: [] });
    expect(out.byPlayerId.has('t')).toBe(false);
    expect(out.unmatchedPlayerIds).toEqual(['t']);
    expect(out.conflictedPlayerIds).toEqual(['t']);
  });

  it('does not treat review-map precedence over a name+team hit as a conflict', () => {
    const rows = [row('Alias Name', 'BOS'), row('Real Name', 'BOS')];
    const reviewMap: ReviewEntry[] = [{ csvName: 'Alias Name', csvTeam: 'BOS', playerId: 'r', reason: 'test' }];
    const out = matchPlayers({ rows, players: [player('r', 'Real Name', 'BOS')], reviewMap });
    expect(out.byPlayerId.get('r')).toEqual({ rowIndex: 0, match: 'REVIEW_MAP' });
    expect(out.conflictedPlayerIds).toEqual([]);
  });

  it('treats two rows hitting the same review entry as a conflict', () => {
    const rows = [row('Alias Name', 'BOS'), row('Alias Name', 'BOS')];
    const reviewMap: ReviewEntry[] = [{ csvName: 'Alias Name', csvTeam: 'BOS', playerId: 'r', reason: 'test' }];
    const out = matchPlayers({ rows, players: [player('r', 'Real Name', 'BOS')], reviewMap });
    expect(out.byPlayerId.has('r')).toBe(false);
    expect(out.conflictedPlayerIds).toEqual(['r']);
  });

  it('counts a conflicted qualified player as unmatched in matchRate', () => {
    const rows = [row('Traded Guy', 'BOS'), row('Traded Guy', 'BOS'), row('Steady Guy', 'BOS')];
    const players = [player('t', 'Traded Guy', 'BOS', 1500), player('s', 'Steady Guy', 'BOS', 1500)];
    const out = matchPlayers({ rows, players, reviewMap: [] });
    expect(out.conflictedPlayerIds).toEqual(['t']);
    expect(out.matchRate).toBe(0.5);
  });

  it('reports no conflicts for clean input', () => {
    const out = matchPlayers({ rows: [row('Elio Belcroft', 'DEN')], players: [player('j', 'Elio Belcroft', 'DEN')], reviewMap: [] });
    expect(out.conflictedPlayerIds).toEqual([]);
  });

  it('throws on duplicate review-map keys, naming both player ids', () => {
    const players = [player('a', 'Jaren Jackson', 'MEM'), player('b', 'Jaren Jackson Jr.', 'MEM')];
    const reviewMap: ReviewEntry[] = [
      { csvName: 'Jaren Jackson', csvTeam: 'MEM', playerId: 'a', reason: 'one' },
      { csvName: 'jaren jackson jr.', csvTeam: 'MEM', playerId: 'b', reason: 'two' },
    ];
    expect(() => matchPlayers({ rows: [], players, reviewMap })).toThrow(/duplicate entry.*MEM.*a.*b/i);
  });

  it('records an ambiguous row in ambiguousRows and leaves both candidates unmatched', () => {
    const players = [player('a', 'Jaren Jackson', 'MEM'), player('b', 'Jaren Jackson Jr.', 'MEM')];
    const out = matchPlayers({ rows: [row('Jaren Jackson', 'MEM')], players, reviewMap: [] });
    expect(out.ambiguousRows).toEqual([0]);
    expect(out.csvRowsWithoutPlayer).toEqual([]);
    expect(out.byPlayerId.size).toBe(0);
    expect(out.unmatchedPlayerIds.sort()).toEqual(['a', 'b']);
  });

  it('throws when a CSV row carries an unknown team code', () => {
    expect(() => matchPlayers({ rows: [row('Some Guy', 'ZZZ')], players: [], reviewMap: [] })).toThrow(/unknown team code/i);
  });
});

describe('csvPositionBuckets', () => {
  it('reads the publisher own bucket-level vocabulary, which is what the file actually uses', () => {
    // Observed in the 2025-26 export: G, F, C, G-F, F-C and blank. The five-value enum never appears,
    // so a reader built only for PG/SG/SF/PF/C resolves NOTHING and reports every row unresolved.
    expect(csvPositionBuckets('G')).toEqual({ token: 'G', buckets: ['G'] });
    expect(csvPositionBuckets('F')).toEqual({ token: 'F', buckets: ['F'] });
    expect(csvPositionBuckets('C')).toEqual({ token: 'C', buckets: ['C'] });
    expect(csvPositionBuckets('G-F')).toEqual({ token: 'G-F', buckets: ['G', 'F'] });
    expect(csvPositionBuckets('F-C')).toEqual({ token: 'F-C', buckets: ['F', 'C'] });
  });

  it('still reads the five-value enum, which the roster source uses', () => {
    expect(csvPositionBuckets('PG')).toEqual({ token: 'PG', buckets: ['G'] });
    expect(csvPositionBuckets('c')).toEqual({ token: 'C', buckets: ['C'] });
    expect(csvPositionBuckets(' SF ')).toEqual({ token: 'SF', buckets: ['F'] });
    // Both members land in one bucket, which is reported once rather than twice.
    expect(csvPositionBuckets('SG-PG')).toEqual({ token: 'SG-PG', buckets: ['G'] });
  });

  it('resolves nothing rather than guessing', () => {
    expect(csvPositionBuckets('Guard')).toBeUndefined();
    expect(csvPositionBuckets('')).toBeUndefined();
    expect(csvPositionBuckets('   ')).toBeUndefined();
    expect(csvPositionBuckets(undefined)).toBeUndefined();
    // A partially readable cell keeps the part it understands; the unknown token is simply not there.
    expect(csvPositionBuckets('G-WING')).toEqual({ token: 'G-WING', buckets: ['G'] });
  });
});

describe('matchPlayers position cross-check', () => {
  it('flags a bucket-level disagreement and leaves the match itself intact', () => {
    const out = matchPlayers({
      rows: [posRow('Elio Belcroft', 'DEN', 'PG')],
      players: [posPlayer('jokicni01', 'Elio Belcroft', 'DEN', ['C'])],
      reviewMap: [],
    });
    expect(out.positionMismatches).toEqual([
      { playerId: 'jokicni01', csvPosition: 'PG', csvBuckets: ['G'], rosterPosition: 'C', rosterBucket: 'C' },
    ]);
    // §6.2: raises a review flag, does not auto-reject. The match and the rate must be untouched.
    expect(out.byPlayerId.get('jokicni01')).toEqual({ rowIndex: 0, match: 'NAME_TEAM' });
    expect(out.unmatchedPlayerIds).toEqual([]);
    expect(out.matchRate).toBe(1);
    expect(out.positionUnresolved).toBe(0);
  });

  it('does not flag a compound position that admits the roster bucket', () => {
    // "G-F" is the file saying "guard or forward". A roster SF agrees with it, and flagging every
    // tweener would bury the reviewer in rows where nothing is wrong. 49 rows of the 2025-26 export
    // are G-F and another 45 are F-C, so this is the common case, not an edge case.
    const out = matchPlayers({
      rows: [posRow('Bram Ashvale', 'HOU', 'G-F'), posRow('Elio Belcroft', 'DEN', 'G-F')],
      players: [posPlayer('thompam01', 'Bram Ashvale', 'HOU', ['SF']), posPlayer('jokicni01', 'Elio Belcroft', 'DEN', ['C'])],
      reviewMap: [],
    });
    // SF is in {G, F}: agrees. C is in neither: earns the flag.
    expect(out.positionMismatches).toEqual([
      { playerId: 'jokicni01', csvPosition: 'G-F', csvBuckets: ['G', 'F'], rosterPosition: 'C', rosterBucket: 'C' },
    ]);
    expect(out.positionUnresolved).toBe(0);
  });

  it('does not flag a within-bucket difference', () => {
    // PG against SG changes no rating: both rank in G. Flagging it would bury the real signal under
    // dozens of rows a reviewer can do nothing with.
    const out = matchPlayers({
      rows: [posRow('Milo Ashvale', 'HOU', 'SG')],
      players: [posPlayer('greenja01', 'Milo Ashvale', 'HOU', ['PG'])],
      reviewMap: [],
    });
    expect(out.positionMismatches).toEqual([]);
    expect(out.positionUnresolved).toBe(0);
  });

  it('counts an unresolvable CSV position rather than flagging or guessing it', () => {
    const out = matchPlayers({
      rows: [posRow('Milo Ashvale', 'HOU', 'Guard')],
      players: [posPlayer('greenja01', 'Milo Ashvale', 'HOU', ['PG'])],
      reviewMap: [],
    });
    expect(out.positionMismatches).toEqual([]);
    expect(out.positionUnresolved).toBe(1);
  });

  it('counts a roster position outside the five-value vocabulary as unresolved', () => {
    const out = matchPlayers({
      rows: [posRow('Milo Ashvale', 'HOU', 'PG')],
      players: [posPlayer('greenja01', 'Milo Ashvale', 'HOU', ['UTIL'])],
      reviewMap: [],
    });
    expect(out.positionMismatches).toEqual([]);
    expect(out.positionUnresolved).toBe(1);
  });

  it('skips a player with no roster position without counting it unresolved', () => {
    // §6.2: the one player with no position routes to league-wide ranking by design. That is an
    // intended condition, not a data defect, so it must not inflate the unresolved count.
    const out = matchPlayers({
      rows: [posRow('Elio Belcroft', 'DEN', 'PG')],
      players: [player('jokicni01', 'Elio Belcroft', 'DEN')],
      reviewMap: [],
    });
    expect(out.positionMismatches).toEqual([]);
    expect(out.positionUnresolved).toBe(0);
  });

  it('cross-checks a review-map match, which is still a match', () => {
    const rows = [posRow('Jaren Jackson', 'MEM', 'PG')];
    const players = [posPlayer('a', 'Jaren Jackson', 'MEM', ['C']), posPlayer('b', 'Jaren Jackson Jr.', 'MEM', ['C'])];
    const reviewMap: ReviewEntry[] = [{ csvName: 'Jaren Jackson', csvTeam: 'MEM', playerId: 'b', reason: 'test' }];
    const out = matchPlayers({ rows, players, reviewMap });
    expect(out.positionMismatches.map((m) => m.playerId)).toEqual(['b']);
  });

  it('never cross-checks an unmatched player', () => {
    // No match means no CSV row to compare against; reaching for one would read another player's row.
    // A shared name no team singles out, which is what being unmatched now takes.
    const out = matchPlayers({
      rows: [posRow('Jaren Jackson', 'DEN', 'PG')],
      players: [posPlayer('x', 'Jaren Jackson', 'BOS', ['C']), posPlayer('y', 'Jaren Jackson Jr.', 'MIA', ['C'])],
      reviewMap: [],
    });
    expect(out.unmatchedPlayerIds.sort()).toEqual(['x', 'y']);
    expect(out.positionMismatches).toEqual([]);
    expect(out.positionUnresolved).toBe(0);
  });

  it('orders mismatches by player id and leaves every match class alone', () => {
    const out = matchPlayers({
      rows: [posRow('Carl Cole', 'DEN', 'PG'), posRow('Anna Ames', 'DEN', 'PG'), posRow('Bob Brown', 'DEN', 'PG')],
      players: [
        posPlayer('c', 'Carl Cole', 'DEN', ['C']),
        posPlayer('a', 'Anna Ames', 'DEN', ['C']),
        posPlayer('b', 'Bob Brown', 'DEN', ['C']),
      ],
      reviewMap: [],
    });
    expect(out.positionMismatches.map((m) => m.playerId)).toEqual(['a', 'b', 'c']);
    // Every player mismatched and every player is still matched at full rate: not a gate.
    expect(out.matchRate).toBe(1);
    expect([...out.byPlayerId.values()].map((v) => v.match)).toEqual(['NAME_TEAM', 'NAME_TEAM', 'NAME_TEAM']);
  });
});
