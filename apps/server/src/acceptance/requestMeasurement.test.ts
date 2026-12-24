import { afterEach, expect, it, vi } from 'vitest';
import { measuredRequest } from './requestMeasurement.js';

afterEach(() => vi.restoreAllMocks());

it('bounds retained ratings/inspection history per request while preserving results and aggregate telemetry', async () => {
  const service = { ratings: () => new Map([['player', { overall: 70, potential: 80 }]]) };
  let calls = 0, total = 0;
  const original = service.ratings;
  const spy = vi.spyOn(service, 'ratings').mockImplementation(() => {
    calls++;
    const result = original();
    total += result.get('player')!.overall;
    return result;
  });
  for (let request = 0; request < 20; request++) {
    const response = { request, status: 200 };
    expect(await measuredRequest(async () => {
      for (let i = 0; i < 50; i++) expect(service.ratings().get('player')?.potential).toBe(80);
      expect(spy.mock.results).toHaveLength(50);
      return response;
    }, () => spy.mockClear())).toBe(response);
    expect(spy.mock.calls).toHaveLength(0);
    expect(spy.mock.results).toHaveLength(0);
    expect(spy.mock.contexts).toHaveLength(0);
  }
  expect(calls).toBe(1000);
  expect(total).toBe(70000);
});

it('releases retained history on a rejected request without swallowing its error', async () => {
  const error = new Error('request failed');
  const spy = vi.fn(() => ({ snapshot: new Uint8Array(1024) }));
  await expect(measuredRequest(async () => { spy(); throw error; }, () => spy.mockClear())).rejects.toBe(error);
  expect(spy.mock.results).toHaveLength(0);
});
