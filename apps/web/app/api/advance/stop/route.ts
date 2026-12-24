/** O5: ask the backend to end the running day-step advance at the next day boundary. */
export async function POST() {
  const base = (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
  const upstream = await fetch(`${base}/api/advance/stop`, { method: 'POST', cache: 'no-store' });
  return new Response(upstream.body, { status: upstream.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}
