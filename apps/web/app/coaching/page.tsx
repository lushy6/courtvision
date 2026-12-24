import Link from 'next/link';
import type { CoachingMarketDto, CoachPerkViewDto } from '@nba/server/api';
import { CoachingMarket } from '../../components/coaching-market';
import { CoachSkills } from '../../components/coach-skills';
import { api } from '../../lib/api';

export default async function CoachingPage() {
  const [market, skills] = await Promise.all([api<CoachingMarketDto>('/coaching/market'), api<CoachPerkViewDto>('/coaching/perks')]);
  return <>
    <div className="mb-6 flex flex-wrap items-end justify-between gap-3"><div><p className="text-xs uppercase tracking-widest text-muted">Front office</p><h1 className="mt-2 font-display text-4xl font-semibold">Coaching staff</h1><p className="mt-2 text-sm text-soft">Your head coach, philosophy and the next appointment.</p></div><Link href={`/teams/${market.teamId}/tactics`} className="text-sm text-soft">Open game plan</Link></div>
    <CoachingMarket initial={market} />
    <CoachSkills skills={skills} />
  </>;
}
