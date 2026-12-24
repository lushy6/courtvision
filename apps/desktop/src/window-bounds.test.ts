import { describe, expect, it } from 'vitest';
import { initialWindowBounds } from './window-bounds';

describe('windowed launch bounds', () => {
  it.each([
    { x: 0, y: 0, width: 1366, height: 728 },
    { x: 0, y: 30, width: 1280, height: 650 },
    { x: -1920, y: 0, width: 1920, height: 1040 },
  ])('keeps every edge within the work area: %o', area => {
    const bounds = initialWindowBounds(area);
    expect(bounds.x).toBeGreaterThan(area.x);
    expect(bounds.y).toBeGreaterThan(area.y);
    expect(bounds.x + bounds.width).toBeLessThan(area.x + area.width);
    expect(bounds.y + bounds.height).toBeLessThan(area.y + area.height);
    expect(bounds.minWidth).toBeLessThanOrEqual(bounds.width);
    expect(bounds.minHeight).toBeLessThanOrEqual(bounds.height);
  });
});
