import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { HistoryArchiveDto } from '@nba/server/api';
import { SeasonBracket } from './season-bracket';
describe('archived playoff bracket', () => {
  it('keeps semifinal and play-in records visible with team marks and saved wins', () => {
    const match: HistoryArchiveDto['bracket'][number] = { id: 'semi', round: 'Conference Semifinals', conference: 'EAST', highTeam: 'Harbors', highTeamId: 'BOS', lowTeam: 'Sentinels', lowTeamId: 'NYK', highSeed: 1, lowSeed: 4, highWins: 4, lowWins: 2, winner: 'Harbors' };
    const html = renderToStaticMarkup(createElement(SeasonBracket, { series: [match, { ...match, id: 'playin', round: 'Play-In: 7 vs 8' }] }));
    expect(html).toContain('East · Semifinals');
    expect(html).toContain('Play-In: 7 vs 8');
    expect(html.match(/src="\/team-logos\/BOS.svg"/g)).toHaveLength(2);
    expect(html).toContain('4–2');
  });
});
