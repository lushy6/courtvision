import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import baseline from '../../../server/src/history/league-history-baseline.json';
import { easternJerseyArt } from './retired-jersey-east';

describe('supplied Eastern retired jersey artwork', () => {
  it('registers only exact baseline number and honoree pairs with franchise scope', () => {
    for (const art of easternJerseyArt) {
      const team = baseline.franchises.find(team => team.teamId === art.teamId);
      const honor = team?.retiredJerseys.entries.find(entry => entry.number === art.number && entry.scope === 'FRANCHISE');
      expect(honor, `${art.teamId} #${art.number}`).toBeDefined();
      expect(art.honorees.length).toBeGreaterThan(0);
      for (const name of art.honorees) expect(honor!.honorees).toContain(name);
    }
  });

  it('uses self-contained SVG sprites with embedded alpha PNGs and exact canvas dimensions', () => {
    for (const src of new Set(easternJerseyArt.map(art => art.src))) {
      expect(src).toMatch(/^\/retired-jerseys\/east\/[a-z]{3}\/[a-z-]+-sheet\.svg$/);
      const svg = readFileSync(resolve('apps/web/public', `.${src}`), 'utf8');
      const embedded = svg.match(/href="data:image\/png;base64,([^"]+)"/);
      expect(embedded, `${src} must not rely on external SVG image requests`).not.toBeNull();
      const png = Buffer.from(embedded![1]!, 'base64');
      expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      expect(png[25], `${src} must retain RGBA alpha`).toBe(6);
      const dimensions = [png.readUInt32BE(16), png.readUInt32BE(20)];
      expect(svg).toContain(`viewBox="0 0 ${dimensions.join(' ')}"`);
      expect(svg).toContain('clip-path="url(#jerseys)"');
      expect(svg).not.toContain('<text');
      for (const art of easternJerseyArt.filter(art => art.src === src)) expect(art.canvas).toEqual(dimensions);
    }
  });

  it('keeps every registered viewport within its sprite and away from other jerseys', () => {
    for (const art of easternJerseyArt) {
      const [x, y, width, height] = art.crop;
      expect(art.crop.every(Number.isInteger)).toBe(true);
      expect(x).toBeGreaterThanOrEqual(0);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(width).toBeGreaterThan(0);
      expect(height).toBeGreaterThan(0);
      expect(x + width).toBeLessThanOrEqual(art.canvas[0]);
      expect(y + height).toBeLessThanOrEqual(art.canvas[1]);
      for (const other of easternJerseyArt.filter(other => other !== art && other.src === art.src && other.crop.join() !== art.crop.join())) {
        const [ox, oy, ow, oh] = other.crop;
        expect(x >= ox + ow || ox >= x + width || y >= oy + oh || oy >= y + height,
          `${art.teamId} ${art.honorees.join('/')} overlaps ${other.honorees.join('/')}`).toBe(true);
      }
    }
  });

  it.skip('keeps ambiguous and missing art out and distinguishes the two Sentinels number 15 honorees', () => {
    expect(easternJerseyArt.filter(art => art.teamId === 'IND').map(art => art.number)).toEqual(['30', '31', '34', '35']);
    expect(easternJerseyArt.some(art => art.teamId === 'TOR' && art.number === '7')).toBe(true);
    expect(easternJerseyArt.some(art => art.honorees.some(name => /loscy/i.test(name)))).toBe(false);
    const knicks = easternJerseyArt.filter(art => art.teamId === 'NYK' && art.number === '15');
    expect(knicks.map(art => art.honorees)).toEqual([['Dick McGuire'], ['Earl Monroe']]);
    expect(knicks[0]!.crop).not.toEqual(knicks[1]!.crop);
    const identities = easternJerseyArt.flatMap(art => art.honorees.map(name => `${art.teamId}:${art.number}:${name}`));
    expect(new Set(identities).size).toBe(identities.length);
  });
});
