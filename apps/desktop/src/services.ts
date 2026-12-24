import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export interface DesktopServices {
  apiUrl: string;
  webUrl: string;
  pids: number[];
  close(): Promise<void>;
}

export async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => { child.kill(); resolve(); }, 5000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    if (child.connected) child.send('shutdown', () => {});
    else child.kill();
  });
}

async function unusedPort(): Promise<number> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') { server.close(); reject(new Error('No local port available')); return; }
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

function readyMessage(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); child.off('message', onMessage); child.off('exit', onExit); child.off('error', onError); };
    const onExit = (code: number | null) => { cleanup(); reject(new Error(`League service exited during startup (${code})`)); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    const onMessage = (value: unknown) => {
      if (typeof value !== 'object' || value === null || !('type' in value) || value.type !== 'ready' || !('url' in value) || typeof value.url !== 'string') return;
      if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(value.url)) { cleanup(); reject(new Error('Invalid local service address')); return; }
      cleanup(); resolve(value.url);
    };
    const timer = setTimeout(() => { cleanup(); reject(new Error('League service startup timed out')); }, 30_000);
    child.on('message', onMessage); child.once('exit', onExit); child.once('error', onError);
  });
}

async function waitForWeb(child: ChildProcess, url: string): Promise<void> {
  for (const deadline = Date.now() + 45_000; Date.now() < deadline;) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('Interface service exited during startup');
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (response.ok) { await response.body?.cancel(); return; }
      await response.body?.cancel();
    } catch { /* The server is still binding its port. */ }
    await delay(150);
  }
  throw new Error('Interface service startup timed out');
}

export async function startServices(root: string, savePath: string, logPath: string): Promise<DesktopServices> {
  const children: ChildProcess[] = [];
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1' };
  delete env.NODE_OPTIONS;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NBA_API_URL;
  delete env.NODE_PATH;
  const launch = (entry: string, args: string[], extraEnv: Record<string, string> = {}) => {
    const child = spawn(join(root, 'runtime/node.exe'), ['--require', join(root, 'lifecycle.cjs'), entry, ...args], {
      cwd: root, env: { ...env, ...extraEnv }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    children.push(child);
    child.stdout?.on('data', (data: Buffer) => { appendFileSync(logPath, data); });
    child.stderr?.on('data', (data: Buffer) => { appendFileSync(logPath, data); });
    child.on('error', (error) => { appendFileSync(logPath, `${error.message}\n`); });
    return child;
  };
  try {
    const backend = launch(join(root, 'backend/backend.cjs'), [savePath, join(root, 'data/league-2026-27.json')]);
    const apiUrl = await readyMessage(backend);
    // Next's generated standalone entry accepts a concrete PORT. Retry the short reservation race.
    let web: ChildProcess | undefined;
    let webUrl = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      const port = await unusedPort();
      webUrl = `http://127.0.0.1:${port}`;
      web = launch(join(root, 'web/apps/web/server.js'), [], { PORT: String(port), HOSTNAME: '127.0.0.1', NBA_API_URL: apiUrl });
      try { await waitForWeb(web, webUrl); break; }
      catch (error) { await stopChild(web); if (attempt === 2) throw error; }
    }
    if (!web) throw new Error('Interface service did not start');
    return { apiUrl, webUrl, pids: children.flatMap((c) => c.pid ? [c.pid] : []), close: async () => {
      // Stop HTTP consumers before closing SQLite.
      for (const child of [...children].reverse()) await stopChild(child);
    } };
  } catch (error) {
    await Promise.all(children.map(stopChild));
    throw error;
  }
}
