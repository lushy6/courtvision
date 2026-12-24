import type { FreeAgentMarketDto } from '@nba/server/api';
import type { Metadata } from 'next';
import { FreeAgentMarket } from '../../components/free-agency/market';
import { tryApi } from '../../lib/api';

export const metadata: Metadata = { title: 'Free agency' };

export default async function FreeAgencyPage() {
  const market = await tryApi<FreeAgentMarketDto>('/free-agent-market');
  return <>
    <div className="page-heading"><div>
      <p className="eyebrow">Front office</p><h1>Free agency</h1>
      <p className="subheading">Players still unsigned after the offseason. Offers are checked against your cap, roster and owner budget.</p>
    </div></div>
    {market ? <FreeAgentMarket market={market} /> : <section className="panel"><div className="lottery-copy"><p role="status">The free-agent market is unavailable right now.</p></div></section>}
  </>;
}
