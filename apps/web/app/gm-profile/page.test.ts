import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { GmProfileDto } from '@nba/server/api';
import { api } from '../../lib/api';
import GmProfilePage from './page';

vi.mock('../../lib/api', () => ({ api: vi.fn(), tryApi: vi.fn().mockResolvedValue(null) }));
describe('GM profile page', () => {
  it('renders an explicit legacy empty state and unavailable trophies', async () => {
    vi.mocked(api).mockResolvedValue({ name: 'Your GM', asOf: '2026-12-01', tenureStart: null, attribution: 'UNAVAILABLE', career: null, ledger: [], notes: ['Tenure evidence is unavailable.'] } satisfies GmProfileDto);
    const html = renderToStaticMarkup(await GmProfilePage());
    expect(api).toHaveBeenCalledWith('/gm-profile');
    expect(html).toContain('New management tenure');
    expect(html).toContain('these are not credited to your GM career');
    expect(html).toContain('Season summaries will appear here as your franchise progresses.');
    expect(html).toContain('Executive of the Year');
    expect(html).not.toContain('undefined');
  });
  it('renders verified records, assessed zero tax, and missing financial evidence distinctly', async () => {
    const rec = { wins: 2, losses: 1, winPct: 2 / 3 };
    vi.mocked(api).mockResolvedValue({ name: 'Your GM', asOf: '2027-06-30', tenureStart: '2026-12-01', attribution: 'VERIFIED',
      career: { regularSeason: rec, playoffs: null, seasonsManaged: 1, teamsLed: 1, championships: null, finalsAppearances: null, executiveOfYear: null }, notes: [],
      ledger: [{ season: 2026, teamId: 'BOS', teamName: 'Boston Harbors', attributed: true, regularSeason: rec, playoffs: null, careerRegularSeason: rec, careerPlayoffs: null, seed: null, playoffResult: null, payroll: null, apronTier: null, luxuryTaxPaid: 0, netRating: null, championship: null, finalsAppearance: null }],
    } satisfies GmProfileDto);
    const html = renderToStaticMarkup(await GmProfilePage());
    expect(html).toContain('2–1 (66.7%)'); expect(html).toContain('$0');
    expect(html).toContain('—'); expect(html).toContain('scope="col"'); expect(html).toContain('overflow-x-auto');
  });
});
