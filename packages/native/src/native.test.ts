import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadNative, nativeIfEnabled, nativeLoadAttempts, resetNativeForTests } from './index';
import { assertParity, seededCases } from './parity';

const native = loadNative();
afterEach(() => vi.unstubAllEnvs());

describe('native bridge', () => {
  it('stays off unless NBA_RUST=1 (TypeScript is the default path)', () => {
    vi.stubEnv('NBA_RUST', undefined);
    expect(nativeIfEnabled()).toBeNull();
    vi.stubEnv('NBA_RUST', '0');
    expect(nativeIfEnabled()).toBeNull();
    vi.stubEnv('NBA_RUST', '1');
    expect(nativeIfEnabled()).toBe(native);
  });
  it('NBA_RUST unset never even attempts to load the addon', () => {
    resetNativeForTests();
    vi.stubEnv('NBA_RUST', undefined);
    vi.stubEnv('NBA_RUST_ADDON', 'Z:/definitely/missing.node');
    expect(nativeIfEnabled()).toBeNull();
    expect(nativeLoadAttempts()).toBe(0);
    resetNativeForTests();
  });
  it('NBA_RUST=1 with a missing or unloadable addon falls back to null and warns once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      resetNativeForTests();
      vi.stubEnv('NBA_RUST', '1');
      vi.stubEnv('NBA_RUST_ADDON', 'Z:/definitely/missing.node');
      expect(nativeIfEnabled()).toBeNull();
      expect(nativeIfEnabled()).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      resetNativeForTests();
      const bogus = join(mkdtempSync(join(tmpdir(), 'native-bogus-')), 'bad.node');
      writeFileSync(bogus, 'not a real addon');
      vi.stubEnv('NBA_RUST_ADDON', bogus);
      expect(nativeIfEnabled()).toBeNull();
      expect(warn).toHaveBeenCalledTimes(2);
    } finally { warn.mockRestore(); resetNativeForTests(); }
  });
  it.skipIf(!native)('loads the addon and round-trips a value', () => {
    expect(native!.rustCoreVersion()).toMatch(/^\d+\.\d+\.\d+$/);
  });
  it('seeded cases are reproducible and the parity helper reports mismatches', () => {
    const a = seededCases(41, 5, rng => rng.nextInt(0, 1000)), b = seededCases(41, 5, rng => rng.nextInt(0, 1000));
    expect(a).toEqual(b);
    expect(assertParity('identity', a, x => x * 2, x => x * 2).cases).toBe(5);
    expect(() => assertParity('bad', a, x => x, x => x + 1)).toThrow(/parity mismatch/);
  });
});
