/**
 * Server access to the optional Rust core. Relative import: packages/native is not linked into node_modules/@nba.
 * Returns the addon only when NBA_RUST=1 and it loaded; otherwise null (TypeScript path). Never throws.
 */
export { nativeIfEnabled, type NativeCore } from '../../../packages/native/src/index.js';
