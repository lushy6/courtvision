/** Single-file save export, streamed from the local game service as a download. */
export const dynamic = 'force-dynamic';

const NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export async function GET(_req: Request, ctx: { params: Promise<{ name: string }> }) {
  const { name } = await ctx.params;
  if (!NAME.test(name)) return Response.json({ message: 'Invalid save name.' }, { status: 400 });
  const base = (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
  try {
    const res = await fetch(`${base}/api/saves/${name}/export`, { cache: 'no-store' });
    if (!res.ok) return new Response(res.body, { status: res.status, headers: { 'content-type': res.headers.get('content-type') ?? 'application/json' } });
    return new Response(res.body, {
      headers: {
        'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename="${name}.nbaexport"`,
        'cache-control': 'no-store',
      },
    });
  } catch {
    return Response.json({ message: 'The local game service is not reachable.' }, { status: 502 });
  }
}
