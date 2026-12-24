import { describe, expect, it } from 'vitest';
import { composite, contrastRatio, parseColor } from './contrast';
import { GLASS } from './glass-tokens';

describe('contrast maths', () => {
  it('parses hex and rgba', () => {
    expect(parseColor('#0b0b0c')).toEqual({ rgb: [11, 11, 12], alpha: 1 });
    expect(parseColor('rgba(28, 28, 31, .55)')).toEqual({ rgb: [28, 28, 31], alpha: 0.55 });
  });
  it('matches known WCAG ratios', () => {
    expect(contrastRatio([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 5);
    expect(contrastRatio([255, 255, 255], [255, 255, 255])).toBeCloseTo(1, 5);
  });
  it('composites alpha over a base', () => {
    expect(composite('rgba(255,255,255,0.5)', [0, 0, 0])).toEqual([127.5, 127.5, 127.5]);
  });
});

describe('text tokens on glass (brightest backdrop point)', () => {
  const brightest = composite(GLASS.backdropLight, parseColor(GLASS.backdropBase).rgb);
  const surfaces = { glass: GLASS.glass, glassStrong: GLASS.glassStrong, glassOverlay: GLASS.glassOverlay };
  for (const [surface, color] of Object.entries(surfaces)) {
    const bg = composite(color, brightest);
    for (const [name, text] of Object.entries(GLASS.TEXT)) {
      it(`${name} on ${surface} meets AA 4.5:1`, () => {
        expect(contrastRatio(parseColor(text).rgb, bg)).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
});
