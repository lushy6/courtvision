import { describe, expect, it } from 'vitest';
import { courtFloor, floorPlacement } from './court-floors';

describe('court floors', () => {
  it.skip('uses the Cup court for home Cup games and the plain court otherwise', () => {
    expect(courtFloor('LAL', true)?.src).toBe('/courts/LAL.jpg');
    expect(courtFloor('ATL', false)?.src).toBe('/courts/ATL-home.jpg');
    expect(courtFloor('LAL', false)?.src).toBe('/courts/LAL-home.png');
    expect(courtFloor('MIA', false, '2026-11-18')?.src).toBe('/courts/MIA-vice-city.png');
    expect(courtFloor('MIA', false, '2027-01-17')?.src).toBe('/courts/MIA-city.jpg');
    expect(courtFloor('DEN', false, '2027-01-21')?.src).toBe('/courts/DEN-classic.jpg');
    expect(courtFloor('CLE', false, '2027-01-27')?.src).toBe('/courts/CLE-city.jpg');
    expect(courtFloor('CLE', false, '2027-01-28')?.src).toBe('/courts/CLE-home.jpg');
    expect(courtFloor('CLE', true, '2027-01-27')?.src).toBe('/courts/CLE.jpg');
  });

  it('maps each image so its playing surface fills the 94x50 ft court', () => {
    for (const f of [courtFloor('BOS', true)!, courtFloor('ATL', false)!]) {
      const p = floorPlacement(f), [x0, y0, x1, y1] = f.box;
      expect(p.x + x0 / f.width * p.width).toBeCloseTo(0, 6);
      expect(p.y + y0 / f.height * p.height).toBeCloseTo(0, 6);
      expect(p.x + x1 / f.width * p.width).toBeCloseTo(94, 6);
      expect(p.y + y1 / f.height * p.height).toBeCloseTo(50, 6);
    }
  });
});
