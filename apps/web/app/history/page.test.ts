import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { HistoryArchiveDto } from '@nba/server/api';
import { api } from '../../lib/api';
import HistoryPage from './page';
import { seasonStandingsRows } from '../../components/history/season-standings';

vi.mock('../../lib/api', () => ({ api: vi.fn() }));
const empty: HistoryArchiveDto = { asOf: '2026-12-01', seasons: [2026, 2022], selectedSeason: 2022, champion: null,
  awards: [{ type: 'MVP', label: 'Most Valuable Player', winners: [{ playerId: 'p1', name: 'Recorded Winner', provenance: 'IMPORTED', source: 'Saved source' }] }, { type: 'FINALS_MVP', label: 'Finals MVP', winners: [] }],
  standings: [], bracket: [], voting: [], leaders: [], notes: ['Coverage remains explicit.'] };
describe('league history page', () => {
  it('marks Conference Finals MVPs as not introduced in the 2020-21 League archive', async () => {
    vi.mocked(api).mockResolvedValue({ ...empty, selectedSeason: 2020,
      standingsProvider: { provider: 'League Stats', url: 'https://www.nba.com/stats', license: 'https://www.nba.com/termsofuse', retrievedOn: '2026-11-21' },
      awards: ['ECF_MVP', 'WCF_MVP'].map(type => ({ type, label: type, winners: [] })) });
    const html = renderToStaticMarkup(await HistoryPage({ searchParams: Promise.resolve({ season: '2020', tab: 'awards' }) }));
    expect(html.match(/First awarded in 2021/g)).toHaveLength(2);
    expect(html).not.toContain('TBD');
  });
  it('identifies the Clutch award as not introduced in the 2021-22 League archive', async () => {
    vi.mocked(api).mockResolvedValue({ ...empty, selectedSeason: 2021,
      standingsProvider: { provider: 'League Stats', url: 'https://www.nba.com/stats', license: 'https://www.nba.com/termsofuse', retrievedOn: '2026-11-21' },
      awards: [{ type: 'CLUTCH', label: 'Clutch Player of the Year', winners: [] }] });
    const html = renderToStaticMarkup(await HistoryPage({ searchParams: Promise.resolve({ season: '2021', tab: 'awards' }) }));
    expect(html).toContain('First awarded in 2022');
    expect(html).not.toContain('TBD');
  });
  it.skip('marks pre-2023 Cup seasons as not held instead of pending', async () => {
    vi.mocked(api).mockResolvedValue({ ...empty, selectedSeason: 2022,
      standingsProvider: { provider: 'League Stats', url: 'https://www.nba.com/stats', license: 'https://www.nba.com/termsofuse', retrievedOn: '2026-11-21' },
      awards: [{ type: 'CUP_MVP', label: 'League Cup MVP', winners: [] }] });
    const html = renderToStaticMarkup(await HistoryPage({ searchParams: Promise.resolve({ season: '2022', tab: 'cup' }) }));
    expect(html).toContain('The League Cup began in 2023');
    expect(html).not.toContain('TBD');
    expect(html).not.toContain('No Cup winner recorded');
  });
  it('renders historical All-Star selections with official media identities in their own category', async () => {
    vi.mocked(api).mockResolvedValue({ ...empty, selectedSeason: 2024, awards: [
      { type: 'ALL_STAR', label: 'All-Star selections', winners: [{ playerId: 'nba-history:202681', name: 'Soren Ashvale', photoId: 'nba-202681', provenance: 'IMPORTED', source: 'https://www.nba.com/news/nba-all-star-faq-2025' }] },
    ] } satisfies HistoryArchiveDto);
    const html = renderToStaticMarkup(await HistoryPage({ searchParams: Promise.resolve({ tab: 'all-star', season: '2024' }) }));
    expect(html).toContain('Soren Ashvale');
    expect(html).toContain('/media/players/nba-202681.png');
    expect(html).toContain('href="/history?tab=all-star&amp;season=2024"');
  });
  it('shows sourced champions and the shared standings controls, ranking each selected group by record', async () => {
    const standings = [
      { teamId: 'NYK', name: 'New York Sentinels', conference: 'EAST', division: 'ATLANTIC', wins: 53, losses: 29, winPct: 53 / 82, seed: null, netRating: null },
      { teamId: 'DET', name: 'Detroit Motors', conference: 'EAST', division: 'CENTRAL', wins: 60, losses: 22, winPct: 60 / 82, seed: null, netRating: null },
      { teamId: 'SAS', name: 'San Antonio Missions', conference: 'WEST', division: 'SOUTHWEST', wins: 62, losses: 20, winPct: 62 / 82, seed: null, netRating: null },
    ];
    const champion = { teamId: 'NYK', name: 'New York Sentinels', source: 'https://www.nba.com/news/history-nba-champions' };
    vi.mocked(api).mockResolvedValue({ ...empty, selectedSeason: 2025, champion, standings });
    const html = renderToStaticMarkup(await HistoryPage({ searchParams: Promise.resolve({ tab: 'results', season: '2025' }) }));
    expect(html).toContain(`href="${champion.source}"`);
    expect(html).toContain('East division filters');
    for (const tab of ['East', 'West', 'League', 'Atlantic', 'Central']) expect(html).toContain(`>${tab}</button>`);
    expect(html).not.toContain('San Antonio Missions');
    expect(seasonStandingsRows(standings, 'EAST', 'ATLANTIC').map(t => t.teamId)).toEqual(['NYK']);
    expect(seasonStandingsRows(standings, 'WEST', null).map(t => t.teamId)).toEqual(['SAS']);
    expect(seasonStandingsRows(standings, 'LEAGUE', null).map(t => t.teamId)).toEqual(['SAS', 'DET', 'NYK']);
  });
  it('labels historical award totals as voting points and links the League sources', async () => {
    vi.mocked(api).mockResolvedValue({ ...empty, selectedSeason: 2025,
      bracketSource: 'https://www.nba.com/news/2026-nba-playoffs-schedule',
      voting: [{ award: 'MVP', model: 'NBA_PUBLISHED_TOTALS', label: 'League voting results', source: 'https://pr.nba.com/voting-results-2025-26-nba-regular-season-awards/', finishers: [{ playerId: 'gilgesh01', name: 'Hollis Belcroft', rank: 1, score: 939 }] }],
    } satisfies HistoryArchiveDto);
    const html = renderToStaticMarkup(await HistoryPage({ searchParams: Promise.resolve({ tab: 'results', season: '2025' }) }));
    expect(html).toContain('League playoff results');
    expect(html).toContain('League voting results');
    expect(html).toContain('939 voting points');
    expect(html).not.toContain('mean ballot score');
  });
  it('shows the Cup champion and MVP without an empty duplicate champion card', async () => {
    vi.mocked(api).mockResolvedValue({ ...empty, selectedSeason: 2023, cupChampion: { teamId: 'LAL', name: 'Los Angeles Stars' }, awards: [
      { type: 'CUP', label: 'League Cup champion', winners: [] },
      { type: 'CUP_MVP', label: 'League Cup MVP', winners: [{ playerId: 'jamesle01', name: 'Tavi Ashvale', provenance: 'IMPORTED', source: null }] },
    ] } satisfies HistoryArchiveDto);
    const html = renderToStaticMarkup(await HistoryPage({ searchParams: Promise.resolve({ season: '2023', tab: 'cup' }) }));
    expect(html).toContain('Los Angeles Stars');
    expect(html).toContain('Tavi Ashvale');
    expect(html).not.toContain('No Cup winner recorded');
    expect(html).not.toContain('TBD');
  });
  it.skip('uses dedicated team award marks and coach/executive photographs even before winners are known', async () => {
    vi.mocked(api).mockResolvedValue({ ...empty, awards: [
      ['ALL_ROOKIE_1', 'All-Rookie First Team'], ['ALL_ROOKIE_2', 'All-Rookie Second Team'],
      ['ALL_DEF_1', 'All-Defensive First Team'], ['ALL_DEF_2', 'All-Defensive Second Team'], ['COY', 'Coach of the Year'], ['EOY', 'Executive of the Year'],
    ].map(([type, label]) => ({ type, label, winners: [] })) });
    for (const [tab, files] of [['all-rookie', ['all-rookie-first-team', 'all-rookie-second-team']], ['all-defense', ['all-defensive-first-team', 'all-defensive-second-team']], ['awards', ['coach', 'executive']]] as const) {
      const html = renderToStaticMarkup(await HistoryPage({ searchParams: Promise.resolve({ tab }) }));
      for (const file of files) expect(html).toContain(`/awards/${file}.png`);
    }
  });
  it.skip('separates award categories and preserves the season in category links and the selector', async () => {
    vi.mocked(api).mockResolvedValue({ ...empty, awards: [...empty.awards, { type: 'ALL_NBA_1', label: 'All-League First Team', winners: [{ playerId: 'all-nba', name: 'All-League Winner', provenance: 'STORED', source: null }] }] } satisfies HistoryArchiveDto);
    const html = renderToStaticMarkup(await HistoryPage({ searchParams: Promise.resolve({ season: '2022', tab: 'all-nba' }) }));
    expect(html).toContain('All-League Winner');
    expect(html).not.toContain('Recorded Winner');
    expect(html).toContain('/awards/all-nba-first-team.png');
    expect(html).toContain('/awards/performance-awards.png');
    expect(html).toContain('href="/history?tab=all-rookie&amp;season=2022"');
    expect(html).toContain('name="tab" value="all-nba"');
    expect(html).toContain('aria-current="page"');
  });
  it('selects the requested season and distinguishes sourced awards from missing evidence', async () => {
    vi.mocked(api).mockResolvedValue(empty);
    const html = renderToStaticMarkup(await HistoryPage({ searchParams: Promise.resolve({ season: '2022' }) }));
    expect(api).toHaveBeenCalledWith('/history?season=2022');
    expect(html).toContain('Recorded Winner'); expect(html).not.toContain('Real result'); expect(html).toContain('title="Saved source"');
    expect(html).toContain('TBD'); expect(html).not.toContain('Unavailable'); expect(html).toContain('value="2022" selected=""');
    expect(html).not.toContain('undefined'); expect(html).toContain('for="history-season"');
  });
  it('renders retained standings, Finals and final ballot results accessibly', async () => {
    vi.mocked(api).mockResolvedValue({ ...empty, selectedSeason: 2026, champion: { teamId: 'BOS', name: 'Boston Harbors' },
      standings: [{ teamId: 'BOS', name: 'Boston Harbors', conference: 'EAST', wins: 60, losses: 22, winPct: 60 / 82, seed: 1, netRating: 8.5, ppg: 117.4, oppg: 108.9, ortg: 120, drtg: 111.5, pace: 99.2 }],
      playerStats: { season: 2026, seasonType: 'REGULAR_SEASON', qualifiedMinGames: 1, rows: [] },
      bracket: [{ id: 'final', round: 'League Finals', conference: null, highTeam: 'Boston Harbors', lowTeam: 'Los Angeles Stars', highSeed: 1, lowSeed: 2, highWins: 4, lowWins: 2, winner: 'Boston Harbors' }],
      voting: [{ award: 'MVP', model: 'model', label: 'Saved model', finishers: [{ rank: 1, playerId: 'p1', name: 'Recorded Winner', score: 100 }] }],
    } satisfies HistoryArchiveDto);
    const html = renderToStaticMarkup(await HistoryPage({ searchParams: Promise.resolve({ tab: 'results' }) }));
    expect(html).toContain('Recorded simulated Finals winner'); expect(html).toContain('4–2');
    expect(html).toContain('73.2%'); expect(html).toContain('scope="col"');
    expect(html).toContain('/team-logos/BOS.svg'); expect(html).toContain('117.4'); expect(html).toContain('ORTG');
    expect(html).toContain('Per game'); expect(html).toContain('Per 36'); expect(html).toContain('Find a player');
    expect(html).not.toContain('Statistical leaders');
    expect(html).toContain('Saved voting method'); expect(html).toContain('Saved model');
  });
});
