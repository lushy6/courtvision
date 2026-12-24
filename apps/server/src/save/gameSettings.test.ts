import { expect, it } from 'vitest';
import { DEFAULT_GAME_SETTINGS, gameSettings } from './gameSettings.js';
it('hydrates old saves with neutral gameplay settings', () => {
  expect(gameSettings(undefined)).toEqual(DEFAULT_GAME_SETTINGS);
  expect(gameSettings({ game: { progressionRate: 1.2 } })).toEqual({ ...DEFAULT_GAME_SETTINGS, progressionRate: 1.2 });
});
it('clamps, quantizes and rejects non-finite or nonnumeric slider inputs', () => {
  expect(gameSettings({ game: { injuryFrequency: -1, cpuTradeFrequency: 8, tradeDifficulty: .1, fatigueRate: 1.23 } })).toMatchObject({ injuryFrequency: 0, cpuTradeFrequency: 2, tradeDifficulty: .5, fatigueRate: 1.25 });
  for (const bad of [null, '0', NaN, Infinity]) expect(gameSettings({ game: { injuryFrequency: bad, fatigueRate: bad } })).toMatchObject({ injuryFrequency: 1, fatigueRate: 1 });
});
