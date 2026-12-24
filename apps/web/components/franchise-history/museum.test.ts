import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { FranchiseMuseumDto } from '@nba/server/api';
import { Museum } from './museum';

const baseDto = (): FranchiseMuseumDto => ({
  baseline: null,
  baselineContext: null,
  history: { version: 1, seasons: {}, records: {}, milestones: {} },
  rafters: [],
  people: {},
  cupTitles: [],
  inProgressSeason: null,
});

describe('Franchise Museum Record Books', () => {
  it('renders Real League career baseline column with #1 holder, total, source date, and unavailable steals/blocks', () => {
    const data = baseDto();
    data.baseline = {
      teamId: 'BOS',
      name: 'Boston Harbors',
      lineage: { status: 'VERIFIED', throughSeason: 2025, sourceRefs: ['nba'], names: ['Boston Harbors'], excluded: [], policy: 'lineage' },
      championships: { status: 'VERIFIED', throughSeason: 2025, sourceRefs: ['nba'], value: 0, seasons: [] },
      finalsAppearances: { status: 'VERIFIED', throughSeason: 2025, sourceRefs: ['nba'], value: 0, seasons: [] },
      conferenceTitles: { status: 'VERIFIED', throughSeason: 2025, sourceRefs: ['nba'], value: 0, seasons: [] },
      allTimeTotals: {
        points: { status: 'VERIFIED', throughSeason: 2025, sourceRefs: [], holder: 'John Havlicek', total: 26395, retrievedOn: '2026-11-22', sourceUrl: 'https://www.basketball-reference.com/teams/BOS/leaders_career.html' },
        rebounds: { status: 'VERIFIED', throughSeason: 2025, sourceRefs: [], holder: 'Bill Russell', total: 21620, retrievedOn: '2026-11-22', sourceUrl: 'https://www.basketball-reference.com/teams/BOS/leaders_career.html' },
        assists: { status: 'VERIFIED', throughSeason: 2025, sourceRefs: [], holder: 'Bob Cousy', total: 6945, retrievedOn: '2026-11-22', sourceUrl: 'https://www.basketball-reference.com/teams/BOS/leaders_career.html' },
        steals: { status: 'UNAVAILABLE', throughSeason: 2025, sourceRefs: [], reason: 'Data not imported: career steals leaders are not included in the historical baseline asset.' },
        blocks: { status: 'UNAVAILABLE', throughSeason: 2025, sourceRefs: [], reason: 'Data not imported: career blocks leaders are not included in the historical baseline asset.' },
      },
      rateRecords: { status: 'UNAVAILABLE', throughSeason: 2025, sourceRefs: [], reason: 'unsupported' },
      bestRecord: { status: 'UNAVAILABLE', throughSeason: 2025, sourceRefs: [], reason: 'unsupported' },
      worstRecord: { status: 'UNAVAILABLE', throughSeason: 2025, sourceRefs: [], reason: 'unsupported' },
      retiredJerseys: { status: 'VERIFIED', throughSeason: 2025, sourceRefs: ['nba'], entries: [] },
      announcedJerseys: [],
    };
    const html = renderToStaticMarkup(createElement(Museum, { data, teamId: 'BOS' }));
    // Verified baseline leaders
    expect(html).toContain('John Havlicek');
    expect(html).toContain('26,395');
    expect(html).toContain('Bill Russell');
    expect(html).toContain('21,620');
    expect(html).toContain('Bob Cousy');
    expect(html).toContain('6,945');
    expect(html).toContain('Sourced 2026-11-22');
    expect(html).toContain('https://www.basketball-reference.com/teams/BOS/leaders_career.html');

    // Steals and blocks stay unavailable with honest reason
    expect(html).toContain('Unavailable: Data not imported: career steals leaders are not included in the historical baseline asset.');
    expect(html).toContain('Unavailable: Data not imported: career blocks leaders are not included in the historical baseline asset.');
  });

  it('clearly labels in-progress seasons in simulated career and single-season columns', () => {
    const data = baseDto();
    data.inProgressSeason = 2026;
    data.people = {
      p1: { name: 'Pax Ashvale', isPlayer: true },
      p2: { name: 'Orrin Ashvale', isPlayer: true },
    };
    data.history.records['BOS:SINGLE_SEASON:points'] = {
      scope: 'SIMULATED_ONLY',
      holders: [{ playerId: 'p1', value: 500, seasons: [2026] }],
    };
    data.history.records['BOS:CAREER:points'] = {
      scope: 'SIMULATED_ONLY',
      holders: [{ playerId: 'p2', value: 1200, seasons: [2025, 2026] }],
    };
    const html = renderToStaticMarkup(createElement(Museum, { data, teamId: 'BOS' }));
    // Single-season in progress label
    expect(html).toContain('Pax Ashvale');
    expect(html).toContain('500');
    expect(html).toContain('2026-27 (in progress)');

    // Career in progress label
    expect(html).toContain('Orrin Ashvale');
    expect(html).toContain('1,200');
    expect(html).toContain('2025-26, 2026-27 (in progress)');
  });

  it('clearly labels in-progress regular season record and gives archived seasons precedence on ties', () => {
    const data = baseDto();
    data.inProgressSeason = 2026;
    data.history.seasons = {
      '2025:BOS': {
        key: '2025:BOS',
        season: 2025,
        teamId: 'BOS',
        capturedOn: '2026-06-25',
        record: { wins: 60, losses: 20 },
        playoffFinish: 'UNAVAILABLE',
        championshipContributors: [],
        playoffEvidence: [],
        awards: [],
        financials: { closeBooks: null, taxAssessment: null, apron: null },
        roster: [],
        coaches: [],
        production: [],
        baseline: null,
      },
      '2026:BOS': {
        key: '2026:BOS',
        season: 2026,
        teamId: 'BOS',
        capturedOn: '2026-11-20',
        record: { wins: 30, losses: 10 },
        playoffFinish: 'IN_PROGRESS',
        championshipContributors: [],
        playoffEvidence: [],
        awards: [],
        financials: { closeBooks: null, taxAssessment: null, apron: null },
        roster: [],
        coaches: [],
        production: [],
        baseline: null,
        inProgress: true,
      },
    };
    const html = renderToStaticMarkup(createElement(Museum, { data, teamId: 'BOS' }));
    expect(html).toContain('Best regular-season record');
    expect(html).toContain('2025-26: 60-20 (75.0%)');
    expect(html).toContain('2026-27 (in progress): 30-10 (75.0%)');
    // Archived season appears before in-progress season on tied win percentage
    const idxArchived = html.indexOf('2025-26: 60-20');
    const idxInProgress = html.indexOf('2026-27 (in progress): 30-10');
    expect(idxArchived).toBeGreaterThan(-1);
    expect(idxInProgress).toBeGreaterThan(-1);
    expect(idxArchived).toBeLessThan(idxInProgress);
  });
});
