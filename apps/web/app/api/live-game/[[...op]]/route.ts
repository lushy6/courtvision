const operations = new Set(['start', 'step', 'command', 'commit', 'abandon']);
type Context = { params: Promise<{ op?: string[] }> };

async function forward(path: string, init: RequestInit) {
  const base = (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
  try {
    const response = await fetch(`${base}/api/live-game${path}`, { ...init, cache: 'no-store' });
    return Response.json(await response.json(), { status: response.status });
  } catch {
    return Response.json({ message: 'The live game service is unavailable. Try again shortly.' }, { status: 502 });
  }
}

export async function GET(_request: Request, { params }: Context) {
  if ((await params).op?.length) return Response.json({ message: 'Unknown live game action.' }, { status: 404 });
  return forward('', { method: 'GET' });
}

export async function POST(request: Request, { params }: Context) {
  const [op, ...extra] = (await params).op ?? [];
  if (!op || extra.length || !operations.has(op)) return Response.json({ message: 'Unknown live game action.' }, { status: 404 });
  return forward(`/${op}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: await request.text() || '{}' });
}
