import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RetiredJerseyArt } from './retired-jersey-art';
import { futureJerseyArt } from './retired-jersey-future';

describe('supplied future retirement artwork', () => {
  it.each(futureJerseyArt)('renders saved art for $teamId $number $honorees', art => {
    const html = renderToStaticMarkup(createElement(RetiredJerseyArt, { ...art, scope: 'SIMULATED' }));
    expect(html).toContain(art.src);
    const path = resolve('apps/web/public', art.src.slice(1));
    expect(existsSync(path)).toBe(true);
    if (art.src.endsWith('.svg')) expect(readFileSync(path, 'utf8')).toContain('clip-path="url(#jersey)"');
    else {
      const [x = 0, y = 0, w = 0, h = 0] = art.crop; const [cw = 0, ch = 0] = art.canvas;
      expect(w > 0 && h > 0 && x + w <= cw && y + h <= ch).toBe(true);
    }
  });
  it('requires the correct team, number, honoree and simulated scope', () => {
    for (const override of [{ teamId: 'TOR' }, { number: '12' }, { honorees: ['Other Player'] }, { scope: 'LEAGUE' }, { scope: 'FRANCHISE' }]) {
      const html = renderToStaticMarkup(createElement(RetiredJerseyArt, { teamId: 'ATL', number: '11', honorees: ['Joren Belcroft'], scope: 'SIMULATED', ...override }));
      expect(html).not.toContain('/future/');
    }
  });
});
