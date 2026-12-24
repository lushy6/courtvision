/**
 * Save import: the browser posts the package bytes here and they go to the game service unchanged.
 * A route handler rather than a server action, because actions cap request bodies at 1MB.
 */
export const dynamic = 'force-dynamic';

const NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export async function POST(req: Request) {
  const name = new URL(req.url).searchParams.get('name') ?? '';
  if (!NAME.test(name)) {
    return Response.json({ message: 'Use lowercase letters, numbers, - or _ for the new save name.' }, { status: 400 });
  }
  const bytes = await req.arrayBuffer();
  if (bytes.byteLength === 0) return Response.json({ message: 'Choose a save package to import.' }, { status: 400 });
  const base = (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
  try {
    const res = await fetch(`${base}/api/saves/import?name=${encodeURIComponent(name)}`, {
      method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/octet-stream' }, body: bytes,
    });
    const json = await res.json().catch(() => null) as unknown;
    return Response.json(json ?? { message: `The game service answered ${res.status}.` }, { status: res.status });
  } catch {
    return Response.json({ message: 'The local game service is not reachable.' }, { status: 502 });
  }
}
