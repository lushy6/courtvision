/** Same-origin bridge for the All-Star live viewer: forwards /api/all-star/live[/op] to the game server. */
export const dynamic = 'force-dynamic';
const OPS = new Set(['start', 'step', 'command', 'commit', 'abandon']);
const base = () => (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
type Ctx = { params: Promise<{ op?: string[] }> };

export async function GET() {
  const r = await fetch(`${base()}/api/all-star/live`, { cache: 'no-store' });
  const text = r.ok ? await r.text() : '';
  const body = text && text !== 'null' ? JSON.parse(text) as { coach: string; state: unknown } : null;
  return Response.json(body ? { active: true, coach: body.coach, state: body.state } : { active: false });
}

export async function POST(req: Request, { params }: Ctx) {
  const op = (await params).op?.[0] ?? '';
  if (!OPS.has(op)) return Response.json({ message: 'Unknown live action.' }, { status: 404 });
  const r = await fetch(`${base()}/api/all-star/live/${op}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: await req.text() || '{}', cache: 'no-store' });
  return new Response(await r.text(), { status: r.status, headers: { 'content-type': 'application/json' } });
}
