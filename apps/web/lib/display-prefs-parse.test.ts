import { describe, expect, it } from 'vitest';
import { DEFAULT_DISPLAY, parseDisplayPrefs } from './display-prefs-parse';

describe('parseDisplayPrefs', () => {
  it('defaults when empty or corrupt', () => {
    expect(parseDisplayPrefs(null)).toEqual(DEFAULT_DISPLAY);
    expect(parseDisplayPrefs('{not json')).toEqual(DEFAULT_DISPLAY);
    expect(DEFAULT_DISPLAY.textSize).toBe('default');
  });
  it('reads a valid text size and keeps older fields', () => {
    expect(parseDisplayPrefs('{"density":"compact","textSize":"large"}')).toEqual({ ...DEFAULT_DISPLAY, density: 'compact', textSize: 'large' });
  });
  it('rejects unknown text sizes', () => {
    expect(parseDisplayPrefs('{"textSize":"huge"}').textSize).toBe('default');
  });
});
