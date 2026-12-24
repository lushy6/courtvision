import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Functions exported by crates/courtvision-core. Add each ported function here with its exact signature. */
export interface NativeRng {
  nextU32(): number; nextFloat(): number; nextInt(lo: number, hi: number): number; chance(p: number): boolean;
  weightedIndex(weights: number[]): number; nextNormal(mean: number, sd: number): number;
}
export interface NativeCore {
  rustCoreVersion(): string;
  mix32(x: number): number;
  deriveSeed(root: number, parts: Array<number | string>): number;
  RustRng: new (seed: number) => NativeRng;
  rngFloats(seed: number, n: number): number[];
}

let cached: NativeCore | null | undefined;
let attempts = 0;
let warned = false;

/** Directory of this module; empty when import.meta.url is unavailable (esbuild CJS bundles). */
function moduleDir(): string {
  try { return dirname(fileURLToPath(import.meta.url)); } catch { return ''; }
}

/** Path of the built addon: NBA_RUST_ADDON overrides (the desktop build sets it); else the release build next to the workspace root. */
export function nativeAddonPath(): string {
  return process.env.NBA_RUST_ADDON ?? join(moduleDir(), '..', '..', '..', 'target', 'release', 'courtvision-core.node');
}

function warnOnce(reason: string): void {
  if (warned) return;
  warned = true;
  console.warn(`[native] NBA_RUST=1 but the Rust core is unavailable (${reason}); using the TypeScript path.`);
}

/** The addon, or null when it is not built or fails to load (callers then use the TypeScript path). Never throws. */
export function loadNative(): NativeCore | null {
  if (cached !== undefined) return cached;
  attempts++;
  try {
    const path = nativeAddonPath();
    if (!existsSync(path)) { cached = null; if (process.env.NBA_RUST === '1') warnOnce('addon not found at ' + path); return cached; }
    const base = moduleDir() ? import.meta.url : pathToFileURL(join(process.cwd(), 'noop.js')).href;
    cached = createRequire(base)(path) as NativeCore;
  } catch (error) {
    cached = null;
    if (process.env.NBA_RUST === '1') warnOnce(error instanceof Error ? error.message : String(error));
  }
  return cached;
}

/** Rust is used only when explicitly enabled (NBA_RUST=1) AND the addon loaded; otherwise TypeScript runs and the addon is never touched. */
export function nativeIfEnabled(): NativeCore | null {
  return process.env.NBA_RUST === '1' ? loadNative() : null;
}

/** Test hooks: number of addon load attempts, and a cache reset. */
export function nativeLoadAttempts(): number { return attempts; }
export function resetNativeForTests(): void { cached = undefined; attempts = 0; warned = false; }
