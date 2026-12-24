import { describe, expect, it } from 'vitest';
import type { BbrefContractRow } from './parse/contracts.js';
import { parseDraftPage } from './parse/draft.js';
import { classifyRookieScaleExtensions, draftTeamId, type ClassifiableContract, type DraftEvidence } from './rookieExtensions.js';

const pickRow = (n: number, team: string, id: string) =>
  `<tr><td data-stat="pick_overall" csk="${n}">${n}</td><td data-stat="team_id"><a href="/teams/${team}/2021.html">${team}</a></td><td data-stat="player" csk="x"><a href='/players/${id[0]}/${id}.html'>X</a></td></tr>`;

describe('parseDraftPage', () => {
  it('reads round headers, picks, teams and BBRef ids', () => {
    const r1 = Array.from({ length: 30 }, (_, i) => pickRow(i + 1, i === 0 ? 'DET' : 'TOR', `p${i + 1}aa01`)).join('');
    const html = `<table id="stats"><tr class="over_header"><th data-stat="header_draft" colspan="5">Round 1</th></tr>${r1}`
      + `<tr class="over_header"><th data-stat="header_draft">Round 2</th></tr>${pickRow(31, 'NJN', 'secondaa01')}</table>`;
    const out = parseDraftPage(html, 2021);
    expect(out).toHaveLength(31);
    expect(out[0]).toEqual({ year: 2021, round: 1, pick: 1, bbrefTeam: 'DET', playerId: 'p1aa01' });
    expect(out[30]).toMatchObject({ round: 2, pick: 31, bbrefTeam: 'NJN' });
  });
  it('rejects a page without the draft table', () => expect(() => parseDraftPage('<html/>', 2021)).toThrow(/stats table/));
  it('maps historical franchise codes', () => expect(draftTeamId('NJN')).toBe(draftTeamId('BRK')));
});

const drafted = (year: number, round = 1, team = 'TOR'): DraftEvidence => ({ status: 'DRAFTED', year, round, pick: 4, bbrefTeam: team, teamId: draftTeamId(team), source: 'fixture' });
const contract = (id: string, type: string, mechanism: string, signedDate: string, seasons: number[], teamId = draftTeamId('TOR')!): ClassifiableContract => ({
  contract: { playerId: id, teamId, type, mechanism, years: seasons.map(season => ({ season })) }, signedDate, quality: { mechanism: 'SOURCED' },
});
const row = (id: string, seasons: number[], signed: BbrefContractRow['signed'], notes: string[]): BbrefContractRow =>
  ({ bbrefId: id, name: id, kind: 'GUARANTEED', years: seasons.map(season => ({ season, amount: 1 })), notes, signed, trades: [] } as unknown as BbrefContractRow);
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

describe('classifyRookieScaleExtensions', () => {
  const team = draftTeamId('TOR')!;
  it('reclassifies a proven in-effect extension even when the note omits the word "extension"', () => {
    const c = contract('a', 'STANDARD', 'CAP_ROOM', '2024-07-08', range(2026, 2029));
    const [o] = classifyRookieScaleExtensions(2026, [c], new Map([['a', drafted(2021)]]),
      new Map([[`${team}:a`, row('a', range(2026, 2029), { date: '2024-07-08', years: 5, extension: false }, ['Signed 5-yr/$224M contract July 8, 2024.'])]]));
    expect(o).toMatchObject({ result: 'RECLASSIFIED', after: 'VETERAN_EXTENSION/ROOKIE_EXCEPTION' });
    expect(c.contract).toMatchObject({ type: 'VETERAN_EXTENSION', mechanism: 'ROOKIE_EXCEPTION' });
    expect(c.quality.mechanism).toBe('DERIVED');
    expect(c.rookieScaleExtension).toMatchObject({ status: 'IN_EFFECT', extensionFirstSeason: 2025, tenure: 'DRAFT_TEAM' });
  });
  it('records a termless offseason extension as pending only with a sourced rookie deal ending this season', () => {
    const c = contract('w', 'VETERAN_EXTENSION', 'FULL_BIRD', '2026-07-10', range(2026, 2031));
    const notes = ['Signed extension July 10, 2026.', 'Signed 4-yr/$55M rookie scale contract July 1, 2023.'];
    const [o] = classifyRookieScaleExtensions(2026, [c], new Map([['w', drafted(2023)]]), new Map([[`${team}:w`, row('w', range(2026, 2031), { date: '2026-07-10', extension: true }, notes)]]));
    expect(o).toMatchObject({ result: 'PENDING_START_UNSPLIT', evidence: { extensionFirstSeason: 2027, extensionYears: 5 } });
    expect(c.contract.mechanism).toBe('FULL_BIRD');
    const noRookie = contract('w', 'VETERAN_EXTENSION', 'FULL_BIRD', '2026-07-10', range(2026, 2031));
    const [u] = classifyRookieScaleExtensions(2026, [noRookie], new Map([['w', drafted(2023)]]), new Map([[`${team}:w`, row('w', range(2026, 2031), { date: '2026-07-10', extension: true }, notes.slice(0, 1))]]));
    expect(u!.result).toBe('UNKNOWN');
  });
  it('keeps new contracts, stale notes, second-rounders and traded players honest', () => {
    const newDeal = contract('n', 'STANDARD', 'CAP_ROOM', '2025-07-06', [2026]);
    const stale = contract('s', 'VETERAN_EXTENSION', 'FULL_BIRD', '2021-08-06', range(2026, 2030));
    const second = contract('r', 'STANDARD', 'CAP_ROOM', '2024-07-08', range(2026, 2029));
    const traded = contract('t', 'STANDARD', 'CAP_ROOM', '2024-07-08', range(2026, 2029));
    const draft = new Map([['n', drafted(2022)], ['s', drafted(2018)], ['r', drafted(2021, 2)], ['t', drafted(2021, 1, 'HOU')]]);
    const rows = new Map([
      [`${team}:n`, row('n', [2026], { date: '2025-07-06', years: 2, extension: false }, [])],
      [`${team}:s`, row('s', range(2026, 2030), { date: '2021-08-06', years: 5, extension: true }, [])],
      [`${team}:t`, row('t', range(2026, 2029), { date: '2024-07-08', years: 5, extension: true }, [])],
    ]);
    const out = classifyRookieScaleExtensions(2026, [newDeal, stale, second, traded], draft, rows);
    expect(out.map(o => [o.playerId, o.result])).toEqual([['n', 'UNKNOWN'], ['s', 'UNKNOWN'], ['t', 'RECLASSIFIED']]);
    expect(newDeal.contract.mechanism).toBe('CAP_ROOM');
    expect(stale.contract.mechanism).toBe('FULL_BIRD');
    expect(traded.rookieScaleExtension?.tenure).toBe('DIFFERENT_TEAM_UNSOURCED');
  });
});
