import Link from 'next/link';
import type { ExtensionDeskDto } from '@nba/server/api';
import { api, type EntityPageProps } from '../../../lib/api';
import { ExtensionEditor } from '../../../components/extension-editor';
import { gameDate } from '../../../lib/game-format';
export default async function ExtensionPage({params}:EntityPageProps) {
  const {id}=await params,desk=await api<ExtensionDeskDto>('/extensions');
  const row=desk.contracts.find(c=>c.contractId===id);
  return <><div className="page-heading"><div><p className="eyebrow"><Link href={`/teams/${encodeURIComponent(desk.teamId)}/cap-sheet`}>Cap sheet</Link> / Extensions</p><h1>Negotiate Extension</h1><p className="subheading"><span className="whitespace-nowrap">{gameDate(desk.clock.executedOnET)}</span> · The player answers your offer as the calendar advances.</p></div></div>
    {row?<><p className="mb-3"><Link href={`/players/${encodeURIComponent(row.playerId)}`} className="font-display text-2xl uppercase">{row.name}</Link></p><ExtensionEditor key={row.contractId} desk={desk} row={row}/></>:<p role="alert">No current own-team contract found. Return to your cap sheet to select a player.</p>}
  </>;
}
