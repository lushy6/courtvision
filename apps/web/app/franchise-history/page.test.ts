import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { FranchiseMuseumDto, TeamSummaryDto } from '@nba/server/api';
import { api } from '../../lib/api';
import MuseumPage from './page';

vi.mock('../../lib/api', () => ({ api: vi.fn(), playerPath: (id: string) => `/players/${encodeURIComponent(id)}` }));
const team: TeamSummaryDto = { id: 'BOS', city: 'Boston', name: 'Harbors', conference: 'EAST', division: 'ATLANTIC', payroll: 0, capStatus: 'CAP', rosterCount: 0, twoWayCount: 0 };
const empty = (): FranchiseMuseumDto => ({ baseline: null, baselineContext: null, history: { version: 1, seasons: {}, records: {}, milestones: {} }, rafters: [], people: {}, cupTitles: [] });
function setup(data = empty()) {
  vi.mocked(api).mockReset();
  vi.mocked(api).mockImplementation(async path => path === '/teams' ? [team] : path === '/league' ? { userTeamId: 'BOS' } : data);
}
describe('franchise history museum', () => {
  it('defaults to the user franchise and shows missing evidence without fictional zero titles', async () => {
    setup();
    const html = renderToStaticMarkup(await MuseumPage({ searchParams: Promise.resolve({}) }));
    expect(api).toHaveBeenCalledWith('/history/franchises/BOS');
    expect(html).toContain('Franchise History Museum'); expect(html).toContain('Boston Harbors');
    expect(html).toContain('Historical championship and conference-title counts unavailable.'); expect(html).toContain('Back to roster');
    expect(html).not.toContain('0 League championships'); expect(html).toContain('for="museum-team"');
    expect(html).toContain('Record Books'); expect(html).toContain('The Rafters'); expect(html).not.toContain('Decade Timeline');
  });
  it.skip('keeps simulated ties scoped and links record holders to player accolades', async () => {
    const data = empty();
    data.people = { p1: { name: 'First Player', isPlayer: true }, p2: { name: 'Second Player', isPlayer: true } };
    data.history.records['BOS:CAREER:points'] = { scope: 'SIMULATED_ONLY', holders: [{ playerId: 'p1', value: 1000, seasons: [2027] }, { playerId: 'p2', value: 1000, seasons: [2028] }] };
    data.cupTitles = [2028]; setup(data);
    const html = renderToStaticMarkup(await MuseumPage({ searchParams: Promise.resolve({ team: 'BOS' }) }));
    expect(html).toContain('First Player'); expect(html).toContain('Second Player'); expect(html).toContain('Tied');
    expect(html).toContain('Simulated-only'); expect(html).toContain('href="/players/p1"');
    expect(html).toContain('League Cup'); expect(html).toContain('Recorded in save');
    expect(html).not.toContain('All-time combined');
  });
  it('rejects unknown franchises before fetching their history', async () => {
    setup();
    const html = renderToStaticMarkup(await MuseumPage({ searchParams: Promise.resolve({ team: '../../saves' }) }));
    expect(html).toContain('Choose a franchise'); expect(api).toHaveBeenCalledTimes(2);
    expect(api).not.toHaveBeenCalledWith('/history/franchises/..%2F..%2Fsaves');
  });
  it('renders sourced banners and jersey evidence without merging unavailable historical totals', async () => {
    const data = empty();
    const verified = { status: 'VERIFIED' as const, throughSeason: 2025, sourceRefs: ['nba'] };
    const unavailable = { status: 'UNAVAILABLE' as const, throughSeason: 2025, sourceRefs: [], reason: 'Historical totals not retained.' };
    data.baselineContext = { baselineVersion: 'fixture-v1', throughSeason: 2025, cutoffDate: '2026-06-30', conferenceTitlePolicy: 'Conference-era policy', sources: { nba: { url: 'https://www.nba.com/history', title: 'League history fixture', retrievedOn: '2026-06-30', kind: 'OFFICIAL' } }, leagueRestrictions: [] };
    data.baseline = { teamId: 'BOS', name: 'Boston Harbors', lineage: { ...verified, names: ['Boston Harbors'], excluded: [], policy: 'Franchise lineage retained.' },
      championships: { ...verified, value: 2, seasons: [2020, 2021] }, finalsAppearances: { ...verified, value: 2, seasons: [2020, 2021] }, conferenceTitles: { ...verified, value: 2, seasons: [2020, 2021] },
      allTimeTotals: { points: unavailable, rebounds: unavailable, assists: unavailable, steals: unavailable, blocks: unavailable }, rateRecords: unavailable, bestRecord: unavailable, worstRecord: unavailable,
      retiredJerseys: { ...verified, entries: [{ number: '34', honorees: ['First Player'], scope: 'FRANCHISE', protected: true, sourceRefs: ['nba'] }] },
      announcedJerseys: [{ number: '9', honoree: 'Future Honoree', sourceRefs: ['nba'], status: 'ANNOUNCED' }] };
    data.people = { p1: { name: 'First Player', isPlayer: true } }; setup(data);
    const html = renderToStaticMarkup(await MuseumPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain('2 League championships'); expect(html).toContain('>League championship</span>'); expect(html).toContain('>Conference title</span>');
    expect(html).not.toContain('>League championships</span>'); expect(html).not.toContain('>Conference titles</span>');expect(html).not.toContain('Sourced baseline'); expect(html).not.toContain('fixture-v1');
    expect(html).not.toContain('Museum sources'); expect(html).not.toContain('League history fixture');
        expect(html).not.toContain('Number protected'); expect(html).toContain('href="/players/p1"');
    expect(html).toContain('retirement ceremony not yet held'); expect(html).not.toContain('href="/history?season=2020"');
  });
  it('keeps tied record evidence while omitting removed timeline and milestone sections', async () => {
    const data = empty();
    const row = (year: number) => ({ key: `${year}:BOS`, season: year, teamId: 'BOS', capturedOn: `${year + 1}-07-01`, record: { wins: 60, losses: 22 }, playoffFinish: 'CHAMPION', championshipContributors: ['p1'], playoffEvidence: [], awards: [], financials: { closeBooks: null, taxAssessment: null, apron: null }, roster: [{ playerId: 'p1', number: '7', observedOn: `${year + 1}-07-01`, since: `${year}-10-01` }], coaches: [], production: [], baseline: null });
    data.history.seasons = { '2027:BOS': row(2027), '2034:BOS': row(2034) };
    data.people = { p1: { name: 'Archived Player', isPlayer: true } };
    data.history.milestones['2027:BOS:CAREER:points'] = { key: '2027:BOS:CAREER:points', season: 2027, teamId: 'BOS', stat: 'points', kind: 'CAREER', result: 'BROKEN', previous: [{ playerId: 'p1', value: 90, seasons: [2026] }], holders: [{ playerId: 'p1', value: 100, seasons: [2027] }], evidence: [] };
    setup(data);
    const html = renderToStaticMarkup(await MuseumPage({ searchParams: Promise.resolve({ decade: '2030' }) }));
    expect(html).toContain('Save archive / by win percentage / Tied');
    expect(html).not.toContain('Record-breaking milestones'); expect(html).not.toContain('Decade Timeline');
    expect(html).not.toContain('Museum sections');
  });

});
