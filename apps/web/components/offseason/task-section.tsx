import type { ReactNode } from 'react';

export function OffseasonTaskSection({ id, title, complete, aside, children }: {
  id: string;
  title: string;
  complete: boolean;
  aside?: ReactNode;
  children: ReactNode;
}) {
  if (!complete) return <section className="panel" aria-labelledby={id}>
    <div className="panel-heading"><h2 id={id}>{title}</h2>{aside}</div>
    {children}
  </section>;

  return <details className="panel offseason-task-complete" aria-labelledby={id}>
    <summary className="panel-heading">
      <h2 id={id}><span>{title}</span>
        <span className="badge positive">Complete</span>
        <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5">
          <path d="m6 4 4 4-4 4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </h2>
    </summary>
    {children}
  </details>;
}
