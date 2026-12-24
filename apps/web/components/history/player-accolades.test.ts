import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PlayerAccoladesDto } from '@nba/server/api';
import { tryApi } from '../../lib/api';
import { PlayerAccolades } from './player-accolades';
vi.mock('../../lib/api', () => ({ tryApi: vi.fn() }));
describe('player accolades component', () => {
  it.skip('shows distinct conference trophies with career counts and season tags', async () => {
    const history: PlayerAccoladesDto = { playerId: 'p', trophies: [{ label: 'Eastern Conference Finals MVP', count: 2 }, { label: 'Western Conference Finals MVP', count: null }], seasons: [{ season: 2023, games: null, ppg: null, rpg: null, apg: null, awards: [{ type: 'ECF_MVP', label: 'Eastern Conference Finals MVP', provenance: 'IMPORTED' }] }], coverage: 'Sourced awards only.' };
    const html = renderToStaticMarkup(await PlayerAccolades({ playerId: 'p', history }));
    for (const text of ['/awards/ecf-mvp.png', '/awards/wcf-mvp.png', '2×', 'Eastern Conference Finals MVP', 'Western Conference Finals MVP', 'Imported', '/history?season=2023']) expect(html).toContain(text);
  });
  it('labels missing evidence and links season award tags to the archive', async () => {
    vi.mocked(tryApi).mockResolvedValue({ playerId: 'p1', trophies: [{ label: 'MVP', count: 1 }, { label: 'All-Star', count: null }],
      seasons: [{ season: 2022, games: null, ppg: null, rpg: null, apg: null, awards: [{ type: 'MVP', label: 'Most Valuable Player', provenance: 'IMPORTED' }] }],
      coverage: 'Recorded awards only.',
    } satisfies PlayerAccoladesDto);
    const html = renderToStaticMarkup(await PlayerAccolades({ playerId: 'p1' }));
    expect(html).toContain('1×'); expect(html).toContain('Unavailable'); expect(html).toContain('Imported');
    expect(html).toContain('/history?season=2022'); expect(html).toContain('scope="row"'); expect(html).toContain('Recorded awards only.');
  });
  it('keeps endpoint failure explicit without hiding the player page', async () => {
    vi.mocked(tryApi).mockResolvedValue(null);
    const html = renderToStaticMarkup(await PlayerAccolades({ playerId: 'p1' }));
    expect(html).toContain('Award history is currently unavailable.');
  });
});
