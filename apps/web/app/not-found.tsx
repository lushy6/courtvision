import Link from 'next/link';

export default function NotFound() {
  return <div className="empty-state"><h1>Record not found</h1><p>This team, player or page is not in the current save.</p><Link className="button-link" href="/">Return to league</Link></div>;
}
