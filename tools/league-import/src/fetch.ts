import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Polite cached fetcher. Pages are cached under `data/raw/` (gitignored) so a re-run of the
 * import is offline and reproducible. Basketball-Reference allows ~20 requests/minute, so
 * uncached requests are spaced by `minIntervalMs`.
 */
export interface CachedFetcherOptions {
  cacheDir: string;
  minIntervalMs?: number;
  /** Only read the cache; never hit the network (for reproducible rebuilds). */
  offline?: boolean;
  log?: (msg: string) => void;
}

export class CachedFetcher {
  private last = 0;
  constructor(private readonly opts: CachedFetcherOptions) {}

  private pathFor(url: string): string {
    const u = new URL(url);
    const slug = `${u.hostname}${u.pathname}`.replace(/[^a-zA-Z0-9.-]+/g, '_').slice(0, 120);
    const hash = createHash('sha1').update(url).digest('hex').slice(0, 8);
    return join(this.opts.cacheDir, `${slug}.${hash}.html`);
  }

  async get(url: string, refresh = false): Promise<string> {
    const file = this.pathFor(url);
    if (!refresh || this.opts.offline) {
      try {
        return await readFile(file, 'utf8');
      } catch {
        if (this.opts.offline) throw new Error(`Offline and not cached: ${url}`);
      }
    }
    const wait = this.last + (this.opts.minIntervalMs ?? 3500) - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.last = Date.now();
    this.opts.log?.(`GET ${url}`);
    const res = await fetch(url, { headers: { 'User-Agent': 'nba-manager-personal-import/0.1' }, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    const body = await res.text();
    await mkdir(this.opts.cacheDir, { recursive: true });
    await writeFile(file, body, 'utf8');
    return body;
  }
}
