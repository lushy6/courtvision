import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { api } from '../../lib/api';
import AllStarPage from './page';

vi.mock('../../lib/api', () => ({ api: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const officialEvent = {
  season: 2026,
  host: 'Phoenix',
  weekendStart: '2027-02-19',
  weekendEnd: '2027-02-21',
  game: '2027-02-21',
  format: { label: 'CourtVision format', starters: 5, reserves: 7 },
  dateSource: { kind: 'OFFICIAL', url: 'https://www.nba.com/allstar/2027/schedule' },
};

const upcoming = {
  available: true,
  status: 'UPCOMING',
  event: officialEvent,
  simTo: { date: '2027-02-18' },
  selections: null,
  rules: { selectionDaysBeforeGame: 21 },
  showcase: null,
  history: [],
};

describe('All-Star page', () => {
  it('renders weekend controls, the Rising Stars box and current and past contest winners', async () => {
    const rising = { playerId: 'rookie', name: 'Rookie Guard', teamId: 'SAS', minutes: 26, pts: 21, reb: 7, ast: 4 };
    const shooter = { playerId: 'shooter', name: 'Current Shooter' };
    vi.mocked(api).mockResolvedValue({ ...upcoming, status: 'WEEKEND', weekend: {
      canSim: true, risingStarsTeams: { EAST: 'Team 1', WEST: 'Team 2' }, results: {
        'rising-stars': { game: { score: { EAST: 109, WEST: 105 }, mvp: rising }, rosters: { EAST: [rising], WEST: [] }, participation: { players: [rising] } },
        'three-point-contest': { winner: shooter, qualifying: [{ ...shooter, score: 25 }], final: [{ ...shooter, score: 28 }] },
      },
    }, history: [{ season: 2025, game: '2026-02-15', host: null, result: null, weekendWinners: {
      risingStars: 'Team 2', threePoint: { name: 'Past Shooter' }, dunk: { name: 'Past Dunker' },
    } }] });
    const html = renderToStaticMarkup(await AllStarPage({ searchParams: Promise.resolve({}) }));
    for (const text of ['Team 1 109 – 105 Team 2', 'Rookie Guard', 'Current Shooter', '>28</td>', 'Sim Dunk Contest',
      'Past Shooter', 'Past Dunker', 'href="/all-star?season=2025"']) expect(html).toContain(text);
  });

  it.skip('shows the Phoenix banner and game date without the date advance button', async () => {
    vi.mocked(api).mockResolvedValue(upcoming);
    const html = renderToStaticMarkup(await AllStarPage({ searchParams: Promise.resolve({}) }));

    expect(html).toContain('src="/league/all-star-2027-phoenix.png"');
    expect(html).toContain('alt="League All-Star 2027 Phoenix"');
    expect(html).toContain('<time dateTime="2027-02-21"');
    expect(html).not.toContain('Sim to All-Star');
    expect(html).not.toContain('the day before the weekend');
    expect(html).not.toContain('CourtVision format');
    expect(html).not.toContain('Official League schedule');
    expect(html).toContain('Rosters are announced 21 days before the game.');
    expect(html).not.toContain('all-star-mvp.jpg');
  });

  it('shows the MVP portrait and player link, with game stats in the box score', async () => {
    const mvp = { playerId: 'wembavi01', name: 'Kellan Belcroft', conference: 'WEST', pts: 30, reb: 11, ast: 5 };
    vi.mocked(api).mockResolvedValue({
      ...upcoming,
      status: 'COMPLETE',
      showcase: {
        game: { via: 'SIM', winner: 'WEST', score: { EAST: 119, WEST: 128 }, periods: 4,
          mvp },
        rosters: { EAST: [], WEST: [{ ...mvp, teamId: 'SAS', starter: true }] },
        participation: { players: [{ ...mvp, status: 'PLAYED', minutes: 26 }] },
        canSim: false,
      },
    });
    const html = renderToStaticMarkup(await AllStarPage({ searchParams: Promise.resolve({}) }));

    const award = html.match(/<section aria-labelledby="all-star-mvp-title".*?<\/section>/)?.[0];
    expect(award).toContain('/media/players/wembavi01.png');
    expect(award).toContain('href="/players/wembavi01"');
    expect(award).not.toContain('all-star-mvp.jpg');
    expect(html).toContain('aria-label="West game roster"');
    expect(html).toContain('scope="col" class="numeric">PTS');
    expect(html).toContain('class="numeric tabular-nums">30');
  });

  it('shows player headshots for selections and replacements with separate injury notes', async () => {
    const starter = { playerId: 'tatumja01', name: 'Pax Ashvale', teamId: 'BOS', conference: 'EAST', role: 'STARTER', slot: 'FC',
      available: false, unavailableReason: 'Injured (Knee tendinitis).', ppg: 32.7, rpg: 8.4, apg: 4 };
    vi.mocked(api).mockResolvedValue({
      ...upcoming,
      selections: { status: 'SELECTED', date: '2027-01-31', lockedOn: '2027-02-17', players: [starter],
        replacements: [{ playerId: 'jamesle01', name: 'Tavi Ashvale', teamId: 'PHI', conference: 'EAST', replaces: starter.playerId }] },
    });
    const html = renderToStaticMarkup(await AllStarPage({ searchParams: Promise.resolve({}) }));

    for (const text of ['Eastern Conference', 'Western Conference', 'Starters</h4>', 'Reserves</h4>', 'Replacements</h4>',
      '/media/players/tatumja01.png', '/media/players/jamesle01.png', 'Unavailable · Injured', 'Replaces Pax Ashvale', 'PPG']) {
      expect(html).toContain(text);
    }
  });

  it('keeps generated editions free of the Phoenix branding', async () => {
    vi.mocked(api).mockResolvedValue({
      ...upcoming,
      event: {
        ...officialEvent,
        season: 2027,
        host: null,
        weekendStart: '2028-02-18',
        weekendEnd: '2028-02-20',
        game: '2028-02-20',
        dateSource: { kind: 'COURTVISION_CONVENTION' },
      },
      simTo: null,
    });
    const html = renderToStaticMarkup(await AllStarPage({ searchParams: Promise.resolve({ season: '2027' }) }));

    expect(api).toHaveBeenLastCalledWith('/all-star?season=2027');
    expect(html).not.toContain('CourtVision schedule');
    expect(html).toContain('<time dateTime="2028-02-20"');
    expect(html).not.toContain('Phoenix');
  });
});
