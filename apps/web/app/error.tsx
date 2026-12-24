'use client';

export default function ErrorPage({ reset }: { reset: () => void }) {
  return <div className="empty-state" role="alert"><h1>League data unavailable</h1><p>Check that your save is open in the League API server, then try again.</p><button onClick={reset}>Try again</button></div>;
}
