import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';

const root = fileURLToPath(new URL('../..', import.meta.url));
const config: NextConfig = {
  output: 'standalone',
  turbopack: { root },
  outputFileTracingRoot: root,
  poweredByHeader: false,
  // Dev only: let the app hydrate (and run server actions) when opened via 127.0.0.1 as well as localhost.
  allowedDevOrigins: ['127.0.0.1'],
};

export default config;
