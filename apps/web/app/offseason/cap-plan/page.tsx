import type { Metadata } from 'next';
import type { CapPlanDto } from '@nba/server/api';
import Link from 'next/link';
import { CapPlan } from '../../../components/offseason/cap-plan';
import { tryApi } from '../../../lib/api';

export const metadata: Metadata = { title: 'Cap-space worksheet' };
export default async function CapPlanPage() {
  const plan = await tryApi<CapPlanDto>('/offseason/cap-plan');
  return <><div className="page-heading"><div><p className="eyebrow">Front office planning</p><h1>Cap-space worksheet</h1><p className="subheading">Compare scenarios before making real commitments.</p></div><Link href="/offseason#decision-center">Decision Center</Link></div>
    {plan ? <CapPlan key={`${plan.date}:${plan.books.salary}:${plan.options.map(o => o.contractYearId).join(',')}`} initial={plan} /> : <section className="panel"><div className="lottery-copy"><p role="status">Cap planning is unavailable until next-season financials and your franchise’s cap books can be established.</p><Link href="/offseason">Review offseason readiness</Link></div></section>}
  </>;
}
