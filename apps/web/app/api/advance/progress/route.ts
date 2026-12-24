export async function POST(req: Request) {
  if (req.headers.get('content-type')?.split(';')[0] !== 'application/json') {
    return Response.json({ message: 'Expected a JSON advance request.' }, { status: 415 });
  }
  const base = (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
  const upstream = await fetch(`${base}/api/advance/progress`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: await req.text(),
    cache: 'no-store',
  });
  return new Response(upstream.body, { status: upstream.status, headers: {
    'content-type': upstream.headers.get('content-type') ?? 'application/json',
    'cache-control': 'no-store',
  } });
}
