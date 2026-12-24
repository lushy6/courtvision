import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import baseline from '../../../server/src/history/league-history-baseline.json';
import { westernJerseyArt } from './retired-jersey-west';

const publicRoot = resolve(__dirname, '../../public');
const franchise = (teamId: string) => baseline.franchises.find(team => team.teamId === teamId)!;

describe('Western supplied retired jersey artwork', () => {
  it('registers only exact baseline franchise number and honoree combinations', () => {
    const keys = new Set<string>();
    for (const art of westernJerseyArt) {
      const honor = franchise(art.teamId).retiredJerseys.entries.find(entry =>
        entry.number === art.number && (entry.scope === 'FRANCHISE' || (art.teamId === 'OKC' && entry.scope === 'LEGACY')));
      expect(honor, `${art.teamId} #${art.number}`).toBeDefined();
      expect(art.honorees.length).toBeGreaterThan(0);
      for (const name of art.honorees) {
        expect(honor!.honorees).toContain(name);
        const key = `${art.teamId}:${art.number}:${name}`;
        expect(keys.has(key), key).toBe(false);
        keys.add(key);
      }
    }
  });

  it.skip('covers every supplied usable honoree, including both distinct Portland 30s', () => {
    for (const teamId of ['DAL', 'DEN', 'GSW', 'HOU', 'MEM', 'NOP', 'PHX']) {
      for (const entry of franchise(teamId).retiredJerseys.entries) {
        for (const name of entry.honorees) {
          expect(westernJerseyArt.some(art => art.teamId === teamId &&
            art.number === entry.number && art.honorees.includes(name)), `${teamId}:${name}`).toBe(true);
        }
      }
    }
    const portland = westernJerseyArt.filter(art => art.teamId === 'POR' && art.number === '30');
    expect(portland.flatMap(art => [...art.honorees]).sort()).toEqual(['Bob Gross', 'Terry Porter']);
    expect(new Set(portland.map(art => art.crop.join(','))).size).toBe(2);
  });

  it.skip('keeps absent, unsupported, and league art out of the franchise registry', () => {
    expect(westernJerseyArt.filter(art => ['LAC', 'LAL'].includes(art.teamId))).toEqual([]);
    expect(westernJerseyArt.filter(art => art.teamId === 'MIN').map(art => art.number)).toEqual(['2', '21']);
    expect(westernJerseyArt.filter(art => art.teamId === 'OKC').map(art => art.number)).toEqual(['4', '1', '10', '19', '24', '32', '43']);
    expect(westernJerseyArt.some(art => art.honorees.includes('Bill Russell'))).toBe(false);
    expect(westernJerseyArt.filter(art => art.teamId === 'SAS').map(art => art.number)).toEqual(['00', '6', '9', '12', '13', '20', '21', '32', '44', '50']);
  });

  it('uses existing PNG assets with matching IHDR canvas and bounded distinct crops', () => {
    const crops = new Set<string>();
    for (const art of westernJerseyArt) {
      expect(art.src).toMatch(/^\/retired-jerseys\/west\/[a-z]+\/[a-z-]+-sheet\.png$/);
      const path = resolve(publicRoot, art.src.slice(1));
      expect(existsSync(path), path).toBe(true);
      const png = readFileSync(path);
      expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual(art.canvas);
      expect(png[25]).toBe(6); // RGBA; actual pixel alpha also checked during visual validation.
      const [x, y, width, height] = art.crop;
      expect([x, y, width, height].every(Number.isInteger)).toBe(true);
      expect(x).toBeGreaterThanOrEqual(0);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(width).toBeGreaterThan(0);
      expect(height).toBeGreaterThan(0);
      expect(x + width).toBeLessThanOrEqual(art.canvas[0]);
      expect(y + height).toBeLessThanOrEqual(art.canvas[1]);
      const key = `${art.src}:${art.crop.join(',')}`;
      expect(crops.has(key)).toBe(false);
      crops.add(key);
    }
  });
});
